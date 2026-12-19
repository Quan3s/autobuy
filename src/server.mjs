import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { ProxyPool } from './proxy-pool.js';
import * as logbus from './logbus.mjs';

logbus.install();

const DEFAULT_DB = 'postgresql://1fwco54i3d1iphqi.postgres:LEWyO8nzhXYcirNhB_tPIICnbYB1NhWB@1fwco54i3d1iphqi.gateway01.us-east-1.prod.aws.pg.tidbcloud.com:5432/pASYNCTAS';
const DEFAULT_KEY = 'sk-asynctas';

const PORT = Number(process.env.AUTO_BUY_PORT || process.env.PORT || 40590);
const API_KEY = process.env.API_KEY || process.env.API_KEYS || DEFAULT_KEY;
const DATABASE_URL = process.env.DATABASE_URL || DEFAULT_DB;
const TABLE = process.env.AUTO_BUY_TABLE || 'auto_buy_pool';
const WORKERS = Math.max(1, Number(process.env.AUTO_BUY_WORKERS || 2));

// Timeout gọi provider (mặc định 10 phút vì claim có thể chạy browser bên provider).
// Có thể override chung bằng PROVIDER_TIMEOUT_MS hoặc riêng từng provider
// bằng PROVIDER_TIMEOUT_VM_MS / PROVIDER_TIMEOUT_VS_MS / PROVIDER_TIMEOUT_UMO_MS.
const PROVIDER_TIMEOUT_MS = Math.max(1000, Number(process.env.PROVIDER_TIMEOUT_MS || 600000));
// Mặc định KHÔNG retry khi timeout (claim timeout thường tốn kém); bật bằng CLAIM_RETRY_TIMEOUT=1.
const CLAIM_RETRY_TIMEOUT = process.env.CLAIM_RETRY_TIMEOUT === '1';

// Proxy pool dùng chung cho claim/reg (bật mặc định, PROXY_POOL=0 để tắt).
const proxyPool = process.env.PROXY_POOL === '0'
  ? null
  : new ProxyPool({ country: process.env.PROXY_COUNTRY || '' });
proxyPool?.start();
// Hạn claim trial theo từng provider (ngày). VM/VS: cửa sổ 15 ngày từ đăng ký.
// UMO: dùng hạn instance nếu biết, nếu không thì TTL mặc định.
// Tuổi tối thiểu trước khi account được phát ra (giây)
const MIN_AGE_SECONDS = {
  vm: Number(process.env.MIN_AGE_VM_SECONDS || 600), // 10 phút
  vs: Number(process.env.MIN_AGE_VS_SECONDS || 5),
  umo: Number(process.env.MIN_AGE_UMO_SECONDS || 5),
  bb: Number(process.env.MIN_AGE_BB_SECONDS || 5),
};
const MIN_REMAINING_SECONDS = Number(process.env.MIN_REMAINING_SECONDS || 300); // còn >5 phút

const TTL_DAYS = {
  vm: Number(process.env.POOL_TTL_VM_DAYS || 15),
  vs: Number(process.env.POOL_TTL_VS_DAYS || 15),
  umo: Number(process.env.POOL_TTL_UMO_DAYS || 7),
  bb: Number(process.env.POOL_TTL_BB_DAYS || 1),
};
const CLEANUP_MS = Number(process.env.POOL_CLEANUP_MS || 10 * 60_000);

const PROVIDERS = {
  vm: {
    name: 'VMOS Cloud',
    url: process.env.CT_VM_URL || 'http://127.0.0.1:3001',
    key: process.env.CT_VM_KEY || process.env.API_KEY || 'sk-asynctas',
    path: '/claim-trial',
    body: (account, opts) => ({ account, captchaOnly: true, claimProxies: opts.claimProxies || opts.proxy || undefined }),
  },
  vs: {
    name: 'VSPhone',
    url: process.env.CT_VS_URL || 'http://127.0.0.1:3002',
    key: process.env.CT_VS_KEY || process.env.API_KEY || 'sk-asynctas',
    path: '/claim-trial',
    body: (account, opts) => ({ account, proxy: opts.proxy || undefined }),
  },
  umo: {
    name: 'UMOCloud',
    url: process.env.CT_UMO_URL || 'http://127.0.0.1:3003',
    key: process.env.CT_UMO_KEY || process.env.API_KEY || 'sk-asynctas',
    path: '/claim',
    body: (account, opts) => ({ account, proxy: opts.proxy || undefined }),
  },
  bb: {
    name: 'BB Cloud',
    url: process.env.CT_BB_URL || 'http://127.0.0.1:3004',
    key: process.env.CT_BB_KEY || process.env.API_KEY || 'sk-asynctas',
    path: '/claim',
    body: (account, opts) => ({ account, proxy: opts.proxy || undefined }),
  },
};

// Share máy đã claim: chuyển tiếp sang service claim tương ứng.
const SHARE_PROVIDERS = {
  vm: {
    path: '/share',
    body: (src) => ({
      account: src.account,
      shareHours: src.shareHours ?? src.hours,
      equipmentId: src.equipmentId,
      padCode: src.padCode,
    }),
  },
  vs: {
    path: '/share',
    body: (src) => ({
      account: src.account,
      shareHours: src.shareHours ?? src.hours,
      equipmentId: src.equipmentId,
      padCode: src.padCode,
      proxy: src.proxy,
    }),
  },
  umo: {
    path: '/share',
    body: (src) => ({
      account: src.account,
      hours: src.hours ?? src.shareHours,
      instanceIds: src.instanceIds,
      receiverAccount: src.receiverAccount,
      proxy: src.proxy,
    }),
  },
  bb: {
    path: '/share',
    body: (src) => ({
      account: src.account,
      hours: src.hours ?? src.shareHours,
      instanceIds: src.instanceIds,
      receiverAccount: src.receiverAccount,
      proxy: src.proxy,
    }),
  },
};

// Tool đăng ký của từng provider (chạy nền, import account vào pool)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = process.env.AUTO_BUY_BASE || path.resolve(__dirname, '..', '..');
const PROJECTS = {
  vm: process.env.VM_DIR || path.join(BASE_DIR, 'vmos'),
  vs: process.env.VS_DIR || path.join(BASE_DIR, 'vsphone'),
  umo: process.env.UMO_DIR || path.join(BASE_DIR, 'umo'),
  bb: process.env.BB_DIR || path.join(BASE_DIR, 'bbcloud'),
};
const REG_JOBS = {
  vm: {
    cmd: process.env.REG_VM_CMD || `cd ${PROJECTS.vm} && MAIL_PROVIDER=cfmail CF_MAIL_DOMAIN=hquaml.de5.net node trial-buff.mjs --register-only --count {count} --out {out}`,
    out: () => process.env.REG_VM_OUT || '/tmp/autobuy-vm.txt',
    parse: 'email|password',
  },
  vs: {
    cmd: process.env.REG_VS_CMD || `cd ${PROJECTS.vs} && MAIL_PROVIDER=cfmail CF_MAIL_DOMAIN=hquaml.de5.net node src/index.js --service vsphone --count {count}`,
    out: () => process.env.REG_VS_OUT || `${PROJECTS.vs}/output/accounts.txt`,
    parse: 'email|password',
  },
  umo: {
    cmd: process.env.REG_UMO_CMD || `cd ${PROJECTS.umo} && node umo-claim.mjs --count {count} --pool --out {out}${process.env.UMO_PROXY ? ` --proxy ${process.env.UMO_PROXY}` : ''}`,
    out: () => process.env.REG_UMO_OUT || '/tmp/autobuy-umo.txt',
    parse: 'email|userId|token',
  },
  bb: {
    cmd: process.env.REG_BB_CMD || `cd ${PROJECTS.bb} && node bbcloud-claim.mjs --register-only --pool --out {out}`,
    out: () => process.env.REG_BB_OUT || '/tmp/autobuy-bb.txt',
    parse: 'email|userId|token',
  },
};

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
app.use((req, res, next) => {
  const t0 = Date.now();
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  res.on('finish', () => console.log(`[http] ${req.method} ${path} ${res.statusCode} ${Date.now() - t0}ms`));
  res.on('close', () => {
    if (!res.writableEnded) console.log(`[http] ${req.method} ${path} ABORTED ${Date.now() - t0}ms`);
  });
  next();
});

const pool = new pg.Pool({ connectionString: DATABASE_URL });
await pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  email TEXT NOT NULL,
  password TEXT,
  user_id TEXT,
  token TEXT,
  instance_code TEXT,
  spu_name TEXT,
  expires_at TIMESTAMPTZ,
  status TEXT DEFAULT 'ready',
  taken_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, email)
)`);
for (const ddl of [
  'ADD COLUMN IF NOT EXISTS password TEXT',
  'ADD COLUMN IF NOT EXISTS instance_code TEXT',
  'ADD COLUMN IF NOT EXISTS spu_name TEXT',
  'ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ',
  'ADD COLUMN IF NOT EXISTS taken_at TIMESTAMPTZ',
  "ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'ready'",
]) await pool.query(`ALTER TABLE ${TABLE} ${ddl}`);

// ---- hàng đợi đa luồng ----
const queue = [];
let active = 0;
function pump() {
  while (active < WORKERS && queue.length) {
    const job = queue.shift();
    active += 1;
    job.run().finally(() => { active -= 1; pump(); });
  }
}
function enqueue(task) {
  return new Promise((resolve, reject) => {
    queue.push({ run: async () => { try { resolve(await task()); } catch (e) { reject(e); } } });
    pump();
  });
}

function requireKey(req, res, next) {
  const key = String(req.headers['x-api-key'] || req.query.apikey || req.query.token || '');
  if (key !== API_KEY) return res.status(401).json({ ok: false, error: 'invalid api key' });
  next();
}

function parseAccount(body = {}) {
  if (body.account) return String(body.account);
  if (body.email && body.password) return `${body.email}|${body.password}`;
  return '';
}

function timeoutFor(provider) {
  const key = `PROVIDER_TIMEOUT_${String(provider || '').toUpperCase()}_MS`;
  const raw = process.env[key] || PROVIDER_TIMEOUT_MS;
  return Math.max(1000, Number(raw) || PROVIDER_TIMEOUT_MS);
}

class ProviderError extends Error {
  constructor(message, { provider, service, code, timeoutMs, elapsedMs, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ProviderError';
    this.provider = provider;
    this.service = service;
    this.code = code;
    this.timeoutMs = timeoutMs;
    this.elapsedMs = elapsedMs;
  }
}

// Biến lỗi fetch (timeout / mất kết nối) thành lỗi có provider, thời gian và mã lỗi rõ ràng.
function describeFetchError(e, { provider, service, url, timeoutMs, elapsedMs }) {
  const msg = String(e?.message || '');
  const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError' || /aborted|timeout/i.test(msg);
  if (timedOut) {
    const secs = Math.max(1, Math.round(elapsedMs / 1000));
    return new ProviderError(
      `${service || provider} không phản hồi sau ${secs}s (timeout ${Math.round(timeoutMs / 1000)}s) - provider có thể quá tải hoặc kẹt; thử lại sau hoặc tăng PROVIDER_TIMEOUT_MS`,
      { provider, service, code: 'PROVIDER_TIMEOUT', timeoutMs, elapsedMs, cause: e },
    );
  }
  const reason = e?.cause?.code || e?.code || msg || 'lỗi mạng';
  return new ProviderError(
    `không kết nối được ${service || provider} (${url}): ${reason}`,
    { provider, service, code: 'PROVIDER_UNREACHABLE', timeoutMs, elapsedMs, cause: e },
  );
}

// POST JSON tới service upstream, bọc timeout + lỗi thân thiện.
async function postJson(url, body, { headers = {}, timeoutMs = PROVIDER_TIMEOUT_MS, provider, service } = {}) {
  const t0 = Date.now();
  let res;
  let text;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    throw describeFetchError(e, { provider, service, url, timeoutMs, elapsedMs: Date.now() - t0 });
  }
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { res, data, elapsedMs: Date.now() - t0 };
}

async function claimVia(provider, account, opts = {}) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new ProviderError(`provider không hợp lệ: ${provider} (vm|vs|umo)`, { provider, code: 'BAD_PROVIDER' });
  const { res, data, elapsedMs } = await postJson(cfg.url + cfg.path, cfg.body(account, opts), {
    headers: { 'x-api-key': cfg.key },
    timeoutMs: timeoutFor(provider),
    provider,
    service: cfg.name,
  });
  return { provider, service: cfg.name, status: res.status, elapsedMs, ...data };
}

// Map ProviderError -> HTTP status. Lỗi do provider trả về giữ nguyên hành vi cũ (200 + payload).
function providerErrorStatus(e) {
  if (e?.code === 'PROVIDER_TIMEOUT') return 504;
  if (e?.code === 'PROVIDER_UNREACHABLE') return 502;
  return 500;
}

async function savePool(rec) {
  await pool.query(
    `INSERT INTO ${TABLE} (provider, email, password, user_id, token, instance_code, spu_name, expires_at, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ready')
     ON CONFLICT (provider, email) DO UPDATE SET
       password=COALESCE(EXCLUDED.password, ${TABLE}.password),
       user_id=COALESCE(EXCLUDED.user_id, ${TABLE}.user_id),
       token=COALESCE(EXCLUDED.token, ${TABLE}.token),
       instance_code=COALESCE(EXCLUDED.instance_code, ${TABLE}.instance_code),
       spu_name=COALESCE(EXCLUDED.spu_name, ${TABLE}.spu_name),
       expires_at=COALESCE(EXCLUDED.expires_at, ${TABLE}.expires_at),
       status='ready', taken_at=NULL`,
    [rec.provider, rec.email, rec.password || null, rec.userId || null, rec.token || null, rec.instanceCode || null, rec.spuName || null, rec.expiresAt || null],
  );
}

async function cleanupPool() {
  const { rowCount } = await pool.query(
    `DELETE FROM ${TABLE} WHERE expires_at IS NOT NULL AND expires_at < NOW()`,
  );
  if (rowCount) console.log(`[autobuy] cleanup: xoá ${rowCount} account hết hạn`);
  return rowCount;
}

// ---- auto-reg jobs (chạy nền, import vào pool) ----
const regJobs = new Map();
let regSeq = 0;

async function importLines(provider, lines) {
  const cfg = REG_JOBS[provider];
  let added = 0;
  for (const line of lines) {
    const v = line.trim();
    if (!v || v.startsWith('#')) continue;
    const parts = v.split('|');
    const email = (parts[0] || '').trim();
    if (!email.includes('@')) continue;
    const rec = { provider, email };
    if (cfg.parse === 'email|userId|token') {
      rec.userId = parts[1] || null;
      rec.token = parts[2] || null;
      rec.instanceCode = parts[3] || null;
      rec.spuName = parts[4] || null;
      if (parts[5]) rec.expiresAt = parts[5];
    } else {
      rec.password = parts[1] || null;
      rec.token = parts[2] || null;
    }
    if (!rec.expiresAt) {
      const days = TTL_DAYS[provider] || 7;
      rec.expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
    }
    try { await savePool(rec); added++; } catch { /* bỏ qua dòng lỗi */ }
  }
  return added;
}

async function startRegJob(provider, count = 1) {
  const cfg = REG_JOBS[provider];
  if (!cfg) throw new Error('provider không hợp lệ (vm|vs|umo)');
  // UMO bắt buộc proxy: nếu pool rỗng thì refresh trước khi chạy
  if (provider === 'umo' && !process.env.UMO_PROXY && proxyPool && !proxyPool.pick()) {
    await proxyPool.refresh().catch(() => {});
  }
  const out = cfg.out();
  const fromLine = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split(/\r?\n/).length - 1 : 0;
  let cmdTpl = cfg.cmd;
  // UMO chặn IP datacenter -> luôn ưu tiên proxy cho job reg umo
  if (provider === 'umo' && !cmdTpl.includes('--proxy')) {
    const px = process.env.UMO_PROXY || proxyPool?.pick();
    if (px) cmdTpl += ` --proxy ${px}`;
  }
  const cmd = cmdTpl.replace(/\{count\}/g, String(count)).replace(/\{out\}/g, out);
  const id = `${++regSeq}-${Date.now()}`;
  const logFile = `/tmp/autobuy-reg-${id}.log`;
  const fd = fs.openSync(logFile, 'a');
  const child = spawn('bash', ['-lc', cmd], { detached: true, stdio: ['ignore', fd, fd] });
  child.unref();
  const job = { id, provider, count, cmd, out, fromLine, status: 'running', pid: child.pid, startedAt: Date.now(), logFile, added: 0 };

  const importNew = async () => {
    if (!fs.existsSync(out)) return;
    const lines = fs.readFileSync(out, 'utf8').split(/\n/);
    const complete = Math.max(0, lines.length - 1); // bỏ dòng cuối (có thể đang ghi dở)
    if (complete <= job.fromLine) return;
    const fresh = lines.slice(job.fromLine, complete);
    job.fromLine = complete;
    try { job.added += await importLines(provider, fresh); } catch (e) { job.importError = e.message; }
  };

  job.poll = setInterval(() => importNew().catch(() => {}), 20000);
  job.poll.unref?.();
  regJobs.set(id, job);

  child.on('exit', async (code) => {
    clearInterval(job.poll);
    job.status = code === 0 ? 'done' : 'failed';
    job.exitCode = code;
    job.finishedAt = Date.now();
    try { fs.closeSync(fd); } catch { /* ignore */ }
    await importNew().catch(() => {});
  });
  return job;
}

// ---- reg loop (reg nền liên tục giữ pool đủ target) ----
const regLoops = new Map();
let loopSeq = 0;
const loopView = (l) => ({
  id: l.id, provider: l.provider, target: l.target, batch: l.batch,
  intervalMs: l.intervalMs, maxRuns: l.maxRuns, runs: l.runs,
  active: l.active, ready: l.ready ?? null, lastJob: l.lastJob || null, error: l.error || null,
});

async function readyCount(provider) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM ${TABLE} WHERE provider=$1 AND (status='ready' OR status IS NULL)`,
    [provider],
  );
  return rows[0]?.n || 0;
}

function startRegLoop({ provider, target = 10, batch = 1, intervalMs = 60000, maxRuns = 0 }) {
  if (!REG_JOBS[provider]) throw new Error('provider không hợp lệ (vm|vs|umo)');
  const id = `${++loopSeq}-${Date.now()}`;
  const state = { id, provider, target, batch, intervalMs, maxRuns, runs: 0, active: true, lastJob: null, timer: null };
  const tick = async () => {
    if (!state.active) return;
    state.ready = await readyCount(provider);
    const prev = state.lastJob ? regJobs.get(state.lastJob) : null;
    const prevRunning = prev && prev.status === 'running';
    if (!prevRunning && state.ready < state.target && (!state.maxRuns || state.runs < state.maxRuns)) {
      try {
        state.lastJob = (await startRegJob(provider, state.batch)).id;
        state.runs += 1;
        state.error = null;
      } catch (e) { state.error = e.message; }
    }
    if (state.maxRuns && state.runs >= state.maxRuns) {
      state.active = false;
      clearInterval(state.timer);
    }
  };
  state.timer = setInterval(() => tick().catch(() => {}), intervalMs);
  state.timer.unref?.();
  tick().catch(() => {});
  regLoops.set(id, state);
  return state;
}

app.post(['/reg-loop', '/auto-reg-loop'], requireKey, (req, res) => {
  const b = req.body || {};
  try {
    const l = startRegLoop({
      provider: b.provider,
      target: Number(b.target ?? 10),
      batch: Number(b.batch ?? 1),
      intervalMs: Math.max(5000, Number(b.intervalMs || 60000)),
      maxRuns: Number(b.maxRuns || 0),
    });
    res.json({ ok: true, ...loopView(l) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/reg-loop/:id', requireKey, (req, res) => {
  const l = regLoops.get(req.params.id);
  if (!l) return res.status(404).json({ ok: false, error: 'loop không tồn tại' });
  res.json({ ok: true, ...loopView(l) });
});

app.delete('/reg-loop/:id', requireKey, (req, res) => {
  const l = regLoops.get(req.params.id);
  if (!l) return res.status(404).json({ ok: false, error: 'loop không tồn tại' });
  l.active = false;
  clearInterval(l.timer);
  res.json({ ok: true, stopped: l.id });
});

app.get('/reg-loop', requireKey, (_req, res) => {
  res.json({ ok: true, loops: [...regLoops.values()].map(loopView) });
});

app.get('/api', (_req, res) => {
  res.json({
    ok: true,
    service: 'autobuy',
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.name])),
    endpoints: {
      'GET /buy_device?token=&provider=&account=': 'claim 1 máy',
      'POST /claim': '{provider, account}',
      'POST /share': '{provider: vm|vs|umo, account, hours?, equipmentId?/instanceIds?, receiverAccount?, proxy?} - tạo link/code share',
      'POST /trial': '{account:"email|password", countryCode?, minHours?, shareHours?, force?} - claim VSPhone trial 11-12h + share link',
      'GET /reg_vm|/reg_vs|/reg_umo?token=&count=': 'reg nền -> pool',
      'POST /reg-loop': '{provider, target, batch, intervalMs, maxRuns} - tự reg nền giữ pool đủ target',
      'GET /reg-loop/:id': 'trạng thái loop',
      'DELETE /reg-loop/:id': 'dừng loop',
      'POST /auto-reg': '{provider, count}',
      'GET /auto-reg/:id': 'job status + log',
      'GET /register?provider=': 'lấy account khỏi pool',
      'GET /health': 'trạng thái',
      'GET /logs?lines=200': 'log gần đây (ring buffer) để debug từ xa',
    },
  });
});

app.get('/logs', requireKey, (req, res) => {
  res.json({ ok: true, logs: logbus.tail(req.query.lines || 200) });
});

app.get('/health', async (_req, res) => {
  try {
    const { rows } = await pool.query(`SELECT provider, COUNT(*)::int AS ready FROM ${TABLE} WHERE status='ready' GROUP BY provider`);
    const exp = await pool.query(`SELECT COUNT(*)::int AS expired FROM ${TABLE} WHERE expires_at IS NOT NULL AND expires_at < NOW()`);
    res.json({ ok: true, active, queued: queue.length, workers: WORKERS, providerTimeoutMs: PROVIDER_TIMEOUT_MS, pool: rows, expired: exp.rows[0]?.expired || 0, ttlDays: TTL_DAYS });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/cleanup', requireKey, async (_req, res) => {
  try { res.json({ ok: true, deleted: await cleanupPool() }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ---- buy device ----
async function handleClaim(req, res) {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  const provider = src.provider;
  const account = parseAccount(src);
  if (!provider || !account) return res.status(400).json({ ok: false, error: 'cần provider và account (email|password)' });
  if (!PROVIDERS[provider]) return res.status(400).json({ ok: false, error: `provider không hợp lệ: ${provider} (vm|vs|umo)` });
  try {
    const maxAttempts = Math.max(1, Number(process.env.CLAIM_MAX_ATTEMPTS || 3));
    const result = await enqueue(async () => {
      let last = null;
      for (let i = 1; i <= maxAttempts; i++) {
        const proxy = src.proxy || src.claimProxy || proxyPool?.pick() || '';
        try {
          last = await claimVia(provider, account, { claimProxies: src.claimProxies, proxy });
        } catch (e) {
          // Lỗi mạng/timeout: luôn trả về kết quả có cấu trúc, không ném ra ngoài.
          last = {
            ok: false,
            provider,
            service: e.service || PROVIDERS[provider]?.name,
            code: e.code || 'PROVIDER_ERROR',
            error: e.message,
            timeoutMs: e.timeoutMs,
            elapsedMs: e.elapsedMs,
            attempts: i,
          };
          const retryable = e.code === 'PROVIDER_UNREACHABLE' || (e.code === 'PROVIDER_TIMEOUT' && CLAIM_RETRY_TIMEOUT);
          if (!retryable || i === maxAttempts) return last;
          console.log(`[claim] ${last.code} sau ${last.elapsedMs}ms - thử lại ${i + 1}/${maxAttempts}`);
          await new Promise((r) => setTimeout(r, 1000 * i));
          continue;
        }
        last.attempts = i;
        if (last.ok) return last;
        const err = String(last.error || '');
        const retryable = /proxy|curl|timeout|3316|ECONN|socket|ENOTFOUND|EAI_AGAIN/i.test(err);
        if (!retryable || i === maxAttempts) return last;
        proxyPool?.markFailed(proxy);
        console.log(`[claim] lỗi (${err.slice(0, 120)}) - đổi proxy, thử lại ${i + 1}/${maxAttempts}`);
        await new Promise((r) => setTimeout(r, 1000 * i));
      }
      return last;
    });
    if (result.ok && result.claimed) {
      const [email] = account.split('|');
      await savePool({ provider, email, userId: result.auth?.userId, instanceCode: result.instanceCode, spuName: result.spuName }).catch(() => {});
    }
    if (result.ok) return res.json(result);
    // Timeout / không kết nối được -> 504/502 kèm provider + thời gian; lỗi provider trả về giữ 200 như cũ.
    const status = result.code === 'PROVIDER_TIMEOUT' || result.code === 'PROVIDER_UNREACHABLE' ? providerErrorStatus(result) : 200;
    // Lỗi proxy/mạng bên trong service claim (vd curl code 28) -> 502, đừng giả vờ 200.
    const transportErr = /curl proxy|proxy lỗi|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out/i
      .test(String(result.error || ''));
    return res.status(transportErr ? 502 : status).json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, provider, error: e.message });
  }
}

app.post(['/claim', '/claim-trial', '/buy-cloud'], requireKey, handleClaim);
app.get('/buy_device', requireKey, handleClaim);

// ---- share máy đã claim (vs -> link /screen/share/<token>, umo -> share code) ----
app.post(['/share', '/claim-share'], requireKey, async (req, res) => {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  const provider = src.provider;
  const target = SHARE_PROVIDERS[provider];
  if (!target) return res.status(400).json({ ok: false, error: 'provider chưa hỗ trợ share (vm|vs|umo)' });
  const account = parseAccount(src);
  if (!account) return res.status(400).json({ ok: false, error: 'cần account (vs: email|password, umo: email|userId|token)' });
  try {
    const cfg = PROVIDERS[provider];
    const { res: r, data } = await postJson(cfg.url + target.path, target.body({ ...src, account }), {
      headers: { 'x-api-key': cfg.key },
      timeoutMs: timeoutFor(provider),
      provider,
      service: cfg.name,
    });
    return res.status(r.status).json({ provider, service: cfg.name, ...data });
  } catch (e) {
    return res.status(providerErrorStatus(e)).json({ ok: false, provider, service: PROVIDERS[provider]?.name, code: e.code, error: e.message });
  }
});

// ---- VSPhone trial 11-12h + share link (forward sang service vsphone) ----
const VS_TRIAL_URL = (process.env.VS_TRIAL_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
app.post(['/trial', '/vs-trial'], requireKey, async (req, res) => {
  const body = { ...(req.query || {}), ...(req.body || {}) };
  const account = parseAccount(body);
  if (!account) return res.status(400).json({ ok: false, error: 'cần account (email|password)' });
  try {
    const { res: r, data } = await postJson(VS_TRIAL_URL + '/trial', { ...body, account }, {
      headers: { 'x-api-key': process.env.VS_TRIAL_KEY || process.env.API_KEY || DEFAULT_KEY },
      timeoutMs: PROVIDER_TIMEOUT_MS,
      provider: 'vs',
      service: 'VSPhone trial',
    });
    return res.status(r.status).json({ provider: 'vs', service: 'VSPhone trial', ...data });
  } catch (e) {
    return res.status(providerErrorStatus(e)).json({ ok: false, provider: 'vs', service: 'VSPhone trial', code: e.code, error: e.message });
  }
});

// ---- register ----
async function handleReg(req, res, provider) {
  const count = Math.max(1, Number(req.query.count || req.body?.count || 1));
  try {
    const job = await startRegJob(provider, count);
    return res.json({ ok: true, id: job.id, provider, count, status: job.status, log: job.logFile });
  } catch (e) {
    return res.status(500).json({ ok: false, provider, error: e.message });
  }
}

app.post(['/auto-reg', '/reg'], requireKey, async (req, res) => {
  const { provider, count = 1 } = req.body || {};
  try {
    const job = await startRegJob(provider, Number(count) || 1);
    return res.json({ ok: true, id: job.id, provider, status: job.status, log: job.logFile });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/auto-reg/:id', requireKey, (req, res) => {
  const job = regJobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'job không tồn tại' });
  let tail = '';
  try { tail = fs.readFileSync(job.logFile, 'utf8').slice(-4000); } catch { /* ignore */ }
  // Chỉ trả field serializable: job.poll là Timeout -> JSON.stringify sẽ nổ.
  const { id, provider, count, cmd, out, status, pid, startedAt, finishedAt, exitCode, added, importError } = job;
  res.json({ ok: true, id, provider, count, cmd, out, status, pid, startedAt, finishedAt, exitCode, added, importError: importError || null, tail });
});

async function takeFromPool(provider) {
  const minAge = provider ? (MIN_AGE_SECONDS[provider] ?? 5) : 5;
  const where = provider
    ? `provider=$1 AND (status='ready' OR status IS NULL)`
    : `(status='ready' OR status IS NULL)`;
  const params = provider ? [provider, minAge, MIN_REMAINING_SECONDS] : [minAge, MIN_REMAINING_SECONDS];
  const ageIdx = provider ? 2 : 1;
  const remIdx = provider ? 3 : 2;
  const { rows } = await pool.query(
    `WITH picked AS (
       SELECT id FROM ${TABLE}
       WHERE ${where}
         AND created_at <= NOW() - (($${ageIdx}::int) || ' seconds')::interval
         AND (expires_at IS NULL OR expires_at >= NOW() + (($${remIdx}::int) || ' seconds')::interval)
       ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     DELETE FROM ${TABLE} t USING picked p WHERE t.id=p.id
     RETURNING t.provider, t.email, t.password, t.user_id, t.token, t.instance_code, t.spu_name, t.expires_at`,
    params,
  );
  return rows[0] || null;
}

function formatAccount(row) {
  const pair = [row.email, row.password || row.user_id, row.token].filter(Boolean).join('|');
  return pair + '\n';
}

app.get('/register', requireKey, async (req, res) => {
  try {
    const provider = String(req.query.provider || '').trim() || null;
    const row = await takeFromPool(provider);
    if (!row) return res.status(503).json({ ok: false, error: 'chưa có account đủ điều kiện (tuổi tối thiểu / còn hạn >5p)' });
    res.type('text/plain').send(formatAccount(row));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get(['/reg_vm', '/reg_vs', '/reg_umo', '/reg_bb'], requireKey, async (req, res) => {
  try {
    const provider = req.path.replace('/reg_', '');
    const row = await takeFromPool(provider);
    if (!row) return res.status(503).json({ ok: false, error: `pool ${provider} chưa có account đủ điều kiện` });
    res.type('text/plain').send(formatAccount(row));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Tạo account chạy nền liên tục (mặc định BẬT, không cần bật thủ công)
if (process.env.AUTO_REG_LOOP !== '0') {
  for (const provider of Object.keys(REG_JOBS)) {
    const target = Number(process.env[`AUTO_REG_TARGET_${provider.toUpperCase()}`] || 10);
    try {
      const l = startRegLoop({ provider, target, batch: 1, intervalMs: Number(process.env.AUTO_REG_INTERVAL_MS || 60000) });
      console.log(`[autobuy] auto-reg loop ${provider}: target=${target} id=${l.id}`);
    } catch (e) { console.log(`[autobuy] auto-reg ${provider} lỗi: ${e.message}`); }
  }
}

const cleanupTimer = setInterval(() => cleanupPool().catch(() => {}), CLEANUP_MS);
cleanupTimer.unref?.();

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[autobuy] listening 0.0.0.0:${PORT}`);
  console.log(`[autobuy] key: ${process.env.API_KEY || process.env.API_KEYS ? 'from env' : `default "${DEFAULT_KEY}"`}`);
  console.log(`[autobuy] workers=${WORKERS}, providers=${Object.keys(PROVIDERS).join(',')}`);
  console.log(`[autobuy] db=${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}`);
});
