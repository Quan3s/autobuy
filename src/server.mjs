import 'dotenv/config';
import express from 'express';
import pg from 'pg';

const DEFAULT_DB = 'postgresql://1fwco54i3d1iphqi.postgres:LEWyO8nzhXYcirNhB_tPIICnbYB1NhWB@1fwco54i3d1iphqi.gateway01.us-east-1.prod.aws.pg.tidbcloud.com:5432/pASYNCTAS';
const DEFAULT_KEY = 'sk-asynctas';

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY || process.env.API_KEYS || DEFAULT_KEY;
const DATABASE_URL = process.env.DATABASE_URL || DEFAULT_DB;
const TABLE = process.env.AUTO_BUY_TABLE || 'auto_buy_pool';
const WORKERS = Math.max(1, Number(process.env.AUTO_BUY_WORKERS || 2));

// Provider -> service claim URL + key
const PROVIDERS = {
  vm: {
    name: 'VMOS Cloud',
    url: process.env.CT_VM_URL || 'http://127.0.0.1:3001',
    key: process.env.CT_VM_KEY || 'asynctas',
    path: '/claim-trial',
    body: (account, opts) => ({ account, captchaOnly: true, claimProxies: opts.claimProxies }),
  },
  vs: {
    name: 'VSPhone',
    url: process.env.CT_VS_URL || 'http://127.0.0.1:3002',
    key: process.env.CT_VS_KEY || 'asynctas',
    path: '/claim-trial',
    body: (account) => ({ account }),
  },
  umo: {
    name: 'UMOCloud',
    url: process.env.CT_UMO_URL || 'http://127.0.0.1:3003',
    key: process.env.CT_UMO_KEY || 'asynctas',
    path: '/claim',
    body: (account) => ({ account }),
  },
};

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const pool = new pg.Pool({ connectionString: DATABASE_URL });
await pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  email TEXT NOT NULL,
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
  const key = String(req.headers['x-api-key'] || req.query.apikey || '');
  if (key !== API_KEY) return res.status(401).json({ ok: false, error: 'invalid api key' });
  next();
}

async function claimVia(provider, account, opts = {}, log = () => {}) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error(`provider không hợp lệ: ${provider} (vm|vs|umo)`);
  const res = await fetch(cfg.url + cfg.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.key },
    body: JSON.stringify(cfg.body(account, opts)),
    signal: AbortSignal.timeout(Number(process.env.PROVIDER_TIMEOUT_MS || 600000)),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { provider, service: cfg.name, status: res.status, ...data };
}

async function savePool(rec) {
  await pool.query(
    `INSERT INTO ${TABLE} (provider, email, user_id, token, instance_code, spu_name, expires_at, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'ready')
     ON CONFLICT (provider, email) DO UPDATE SET
       user_id=EXCLUDED.user_id, token=EXCLUDED.token, instance_code=EXCLUDED.instance_code,
       spu_name=EXCLUDED.spu_name, expires_at=EXCLUDED.expires_at, status='ready', taken_at=NULL`,
    [rec.provider, rec.email, rec.userId || null, rec.token || null, rec.instanceCode || null, rec.spuName || null, rec.expiresAt || null],
  );
}

app.get('/api', (_req, res) => {
  res.json({
    ok: true,
    service: 'autobuy',
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.name])),
    endpoints: {
      'POST /claim': '{provider:"vm|vs|umo", account:"email|password"}',
      'GET /register?provider=': 'lấy account khỏi pool',
      'GET /health': 'trạng thái',
    },
  });
});

app.get('/health', async (_req, res) => {
  const { rows } = await pool.query(`SELECT provider, COUNT(*)::int AS ready FROM ${TABLE} WHERE status='ready' GROUP BY provider`);
  res.json({ ok: true, active, queued: queue.length, workers: WORKERS, pool: rows });
});

app.post(['/claim', '/claim-trial', '/buy-cloud'], requireKey, async (req, res) => {
  const { provider, account, ...opts } = req.body || {};
  if (!provider || !account) return res.status(400).json({ ok: false, error: 'cần {provider, account}' });
  try {
    const result = await enqueue(() => claimVia(provider, account, opts, console.log));
    if (result.ok && result.claimed) {
      const [email] = String(account).split('|');
      await savePool({ provider, email, userId: result.auth?.userId, instanceCode: result.instanceCode, spuName: result.spuName }).catch(() => {});
    }
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, provider, error: e.message });
  }
});

app.get('/register', requireKey, async (req, res) => {
  const provider = String(req.query.provider || '').trim();
  const where = provider ? `provider=$1 AND (status='ready' OR status IS NULL)` : `(status='ready' OR status IS NULL)`;
  const params = provider ? [provider] : [];
  const { rows } = await pool.query(
    `WITH picked AS (
       SELECT id FROM ${TABLE} WHERE ${where} ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE ${TABLE} t SET taken_at=NOW(), status='taken' FROM picked p WHERE t.id=p.id
     RETURNING t.provider, t.email, t.user_id, t.token, t.instance_code, t.spu_name`,
    params,
  );
  const row = rows[0];
  if (!row) return res.status(503).json({ ok: false, error: 'pool rỗng' });
  res.type('text/plain').send(`${row.email}|${row.user_id}|${row.token}\n`);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[autobuy] listening 0.0.0.0:${PORT}`);
  console.log(`[autobuy] key: ${process.env.API_KEY || process.env.API_KEYS ? 'from env' : `default "${DEFAULT_KEY}"`}`);
  console.log(`[autobuy] workers=${WORKERS}, providers=${Object.keys(PROVIDERS).join(',')}`);
  console.log(`[autobuy] db=${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}`);
});
