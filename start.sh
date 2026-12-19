#!/usr/bin/env bash
# autobuy - one-command setup & run (A-Z), nhiều fallback.
#
#   bash start.sh              # install + start tất cả (mặc định)
#   bash start.sh install      # chỉ cài đặt
#   bash start.sh start        # chỉ start
#   bash start.sh stop         # dừng
#   bash start.sh status       # trạng thái
#   bash start.sh logs [name]  # xem log
#
# Env tuỳ chọn: API_KEY, DATABASE_URL, PORT, AUTO_BUY_BASE, AUTO_BUY_LOG
set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BASE="${AUTO_BUY_BASE:-$(cd "$ROOT/.." && pwd)}"
export AUTO_BUY_BASE="$BASE"
LOGDIR="${AUTO_BUY_LOG:-/tmp/autobuy}"
mkdir -p "$LOGDIR"

# flags:
#   --tunnel            cloudflare quick tunnel
#   --tunnel <token>    ngrok (authtoken)
#   --ts <tskey>        tailscale funnel (auth key)
TUNNEL_MODE=""
TUNNEL_TOKEN=""
TS_KEY=""
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --tunnel)
      TUNNEL_MODE="quick"
      if [ -n "${2:-}" ] && [ "${2#-}" = "$2" ]; then TUNNEL_MODE="ngrok"; TUNNEL_TOKEN="$2"; shift; fi
      ;;
    --ts)
      TUNNEL_MODE="tailscale"; TS_KEY="${2:-}"; [ -n "${2:-}" ] && shift
      ;;
    *) ARGS+=("$1") ;;
  esac
  shift
done
set -- "${ARGS[@]:-}"

export AUTO_REG_LOOP="${AUTO_REG_LOOP:-1}"
API_KEY="${API_KEY:-sk-asynctas}"
DATABASE_URL="${DATABASE_URL:-postgresql://1fwco54i3d1iphqi.postgres:LEWyO8nzhXYcirNhB_tPIICnbYB1NhWB@1fwco54i3d1iphqi.gateway01.us-east-1.prod.aws.pg.tidbcloud.com:5432/pASYNCTAS}"
PORT="${AUTO_BUY_PORT:-40590}"
VM_PORT="${VM_PORT:-3001}"
VS_PORT="${VS_PORT:-3002}"
UMO_PORT="${UMO_PORT:-3003}"
BB_PORT="${BB_PORT:-3004}"

say() { printf '[autobuy] %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# ---------- cài đặt ----------
ensure_node() {
  if have node; then say "node $(node -v)"; return 0; fi
  say "chưa có node, thử cài..."
  if have mise; then mise use -g node@lts >/dev/null 2>&1 || true; fi
  if ! have node && have apt-get; then
    apt-get update -y >/dev/null 2>&1 && apt-get install -y nodejs npm >/dev/null 2>&1 || true
  fi
  if ! have node && have curl; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1 || true
    apt-get install -y nodejs >/dev/null 2>&1 || true
  fi
  have node && say "node $(node -v)" || { say "KHÔNG cài được node - fallback: bỏ qua"; return 1; }
}

ensure_git() {
  have git && return 0
  have apt-get && apt-get install -y git >/dev/null 2>&1 || true
  have git || say "không có git - sẽ bỏ qua bước clone"
}

ensure_system_deps() {
  local need=""
  have curl || need="$need curl"
  have Xvfb || need="$need xvfb"
  have tesseract || need="$need tesseract-ocr"
  have unzip || need="$need unzip"
  if [ -n "$need" ]; then
    say "cài system packages:$need"
    if have apt-get; then
      apt-get update -y >/dev/null 2>&1 || true
      apt-get install -y $need >/dev/null 2>&1 || say "cài thiếu package (fallback: bỏ qua)"
    else
      say "không có apt-get - fallback: bỏ qua:$need"
    fi
  fi

  # Chrome/Chromium
  if [ -z "${BROWSER_PATH:-}" ]; then
    local c
    for c in chromium chromium-browser google-chrome google-chrome-stable; do
      have "$c" && { BROWSER_PATH="$(command -v "$c")"; break; }
    done
  fi
  if [ -z "${BROWSER_PATH:-}" ] && have npx; then
    say "chưa có Chrome, tải chrome-headless-shell..."
    npx -y @puppeteer/browsers@2.10.4 install chrome-headless-shell@stable --path /opt/browsers >/dev/null 2>&1 || true
    BROWSER_PATH="$(find /opt/browsers -type f -name chrome-headless-shell 2>/dev/null | head -1)"
  fi
  [ -n "${BROWSER_PATH:-}" ] && export BROWSER_PATH
  say "browser: ${BROWSER_PATH:-KHÔNG CÓ (fallback: reg có thể fail)}"

  # Chrome headless-shell có thể thiếu lib hệ thống trên image mới (vd Kaggle):
  # "error while loading shared libraries: libatk-1.0.so.0" -> reg fail vì browser không mở được.
  if [ -n "${BROWSER_PATH:-}" ] && ! "$BROWSER_PATH" --version >/dev/null 2>&1; then
    MISSING="$(ldd "$BROWSER_PATH" 2>/dev/null | awk '/not found/{print $1}' | sort -u | tr '\n' ' ')"
    say "browser không chạy được${MISSING:+ (thiếu: $MISSING)} - thử cài lib..."
    DEPS_LOG=/tmp/browser-deps.log
    : >"$DEPS_LOG"
    # Cách chuẩn: playwright tự map package theo distro (Ubuntu 24.04 dùng libatk1.0-0t64...).
    if have npx; then
      npx -y playwright@1.56.0 install-deps chromium >>"$DEPS_LOG" 2>&1 || true
    fi
    if ! "$BROWSER_PATH" --version >/dev/null 2>&1 && have apt-get; then
      # Fallback: thử lần lượt cả tên thường và tên t64 của từng lib.
      for p in libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2 libnss3 libnspr4 libx11-xcb1 libxcb1 libxext6 libxi6 libxtst6; do
        apt-get install -y "$p" >>"$DEPS_LOG" 2>&1 || apt-get install -y "${p}t64" >>"$DEPS_LOG" 2>&1 || sudo apt-get install -y "$p" >>"$DEPS_LOG" 2>&1 || true
      done
    fi
    if "$BROWSER_PATH" --version >/dev/null 2>&1; then
      say "browser OK sau khi cài lib"
    else
      say "browser VẪN không chạy - xem $DEPS_LOG hoặc chạy trong notebook: npx playwright install-deps chromium"
    fi
  fi
}

ensure_proxyfilter() {
  have proxyfilter && { say "proxyfilter: $(command -v proxyfilter)"; return 0; }
  [ -x /usr/local/bin/proxyfilter ] && { say "proxyfilter: /usr/local/bin/proxyfilter"; return 0; }
  say "tải proxyfilter (lọc proxy song song, ~38MB RAM)..."
  if curl -fsSL -o /usr/local/bin/proxyfilter \
      https://github.com/Quan3s/ctvm/releases/download/proxyfilter-v1/proxyfilter 2>/dev/null; then
    chmod +x /usr/local/bin/proxyfilter
    say "proxyfilter OK"
  else
    say "không tải được proxyfilter - fallback: lọc bằng Node"
  fi
}

ensure_repo() { # name url dir [clone-extra]
  local name="$1" url="$2" dir="$3" extra="${4:-}"
  if [ -d "$dir/.git" ]; then
    (cd "$dir" && git pull --ff-only >/dev/null 2>&1) || say "pull $name lỗi - dùng bản local"
  elif [ ! -d "$dir" ] || [ -z "$(ls -A "$dir" 2>/dev/null)" ]; then
    if have git; then
      say "clone $name -> $dir"
      git clone $extra "$url" "$dir" >/dev/null 2>&1 || say "clone $name lỗi - fallback bỏ qua"
    else
      say "thiếu git, không clone được $name"
    fi
  else
    say "$dir đã có (không phải git) - dùng luôn"
  fi
}

install_deps() { # dir
  local dir="$1"
  [ -f "$dir/package.json" ] || return 0
  ( cd "$dir" && { if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi; } ) >/dev/null 2>&1 \
    || say "npm install lỗi ở $dir - fallback dùng node_modules hiện có"
}

install_all() {
  ensure_node || true
  ensure_git || true
  ensure_system_deps || true
  ensure_proxyfilter || true
  ensure_repo "ctvm"   "https://github.com/Quan3s/ctvm.git"   "$BASE/ctvm"
  ensure_repo "ctvs"   "https://github.com/Quan3s/ctvs.git"   "$BASE/ctvs"
  ensure_repo "umo"    "https://github.com/Quan3s/umo.git"    "$BASE/umo"
  ensure_repo "vsphone" "https://github.com/Quan3s/vsphone.git" "$BASE/vsphone"
  ensure_repo "VMOS"   "https://github.com/Quan3s/VMOS.git"   "$BASE/vmos" "--branch feat/claim-trial-api"
  ensure_repo "bbcloud" "https://github.com/Quan3s/bbcloud.git" "$BASE/bbcloud"
  for d in "$ROOT" "$BASE/vmos" "$BASE/ctvm" "$BASE/ctvs" "$BASE/umo" "$BASE/vsphone" "$BASE/bbcloud"; do
    [ -d "$d" ] && install_deps "$d"
  done
  # symlink node_modules dùng chung nếu repo thiếu
  for d in "$BASE/ctvs" "$BASE/umo"; do
    if [ -d "$d" ] && [ ! -e "$d/node_modules" ] && [ -d "$BASE/ctvm/node_modules" ]; then
      ln -sfn "$BASE/ctvm/node_modules" "$d/node_modules" || true
    fi
  done
}

# ---------- service ----------
is_up() { curl -sS -m 3 "http://127.0.0.1:$1/health" >/dev/null 2>&1; }

wait_up() { # port [tries]
  local port="$1" tries="${2:-20}" i
  for ((i = 0; i < tries; i++)); do
    is_up "$port" && return 0
    sleep 1
  done
  return 1
}

port_pid() { # port
  ss -ltnp 2>/dev/null | grep ":$1 " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1
}

start_svc() { # name port dir cmd
  local name="$1" port="$2" dir="$3" cmd="$4"
  if is_up "$port"; then say "$name đã chạy (:$port)"; return 0; fi
  # port bị process cũ giữ nhưng health fail -> kill rồi start lại
  local stale; stale="$(port_pid "$port")"
  if [ -n "$stale" ]; then
    say "$name: port $port bị giữ bởi pid $stale (không healthy) - kill"
    kill -9 "$stale" 2>/dev/null || true
    sleep 1
  fi
  if [ ! -d "$dir" ]; then say "$name: thiếu $dir - bỏ qua"; return 1; fi
  say "bắt đầu $name (:$port)..."
  ( cd "$dir" && PORT="$port" setsid -f bash -lc "$cmd" >"$LOGDIR/$name.log" 2>&1 )
  if wait_up "$port" 25; then
    say "$name OK"
  else
    say "$name chưa lên sau 25s - log cuối:"
    tail -n 6 "$LOGDIR/$name.log" 2>/dev/null | sed 's/^/  | /' || true
    say "fallback: bỏ qua $name"
  fi
}

stop_svc() { # name port
  local name="$1" port="$2"
  local pids; pids="$(ss -ltnp 2>/dev/null | grep ":$port " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | sort -u)"
  if [ -n "$pids" ]; then
    kill -9 $pids 2>/dev/null || true
    say "stopped $name (:$port)"
  fi
}

# ---------- tunnel: cloudflare / ngrok / tailscale ----------
ensure_cloudflared() {
  have cloudflared && return 0
  say "chưa có cloudflared, thử cài..."
  if curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 2>/dev/null; then
    chmod +x /usr/local/bin/cloudflared
  fi
  if ! have cloudflared && have apt-get; then
    mkdir -p --mode=0755 /usr/share/keyrings
    curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg 2>/dev/null | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null || true
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" >/etc/apt/sources.list.d/cloudflared.list 2>/dev/null || true
    apt-get update -y >/dev/null 2>&1 || true
    apt-get install -y cloudflared >/dev/null 2>&1 || true
  fi
  have cloudflared && { say "cloudflared OK"; return 0; }
  say "KHÔNG cài được cloudflared - fallback: bỏ qua tunnel"
  return 1
}

ensure_ngrok() {
  have ngrok && return 0
  say "chưa có ngrok, thử cài..."
  if curl -fsSL -o /tmp/ngrok.tgz https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz 2>/dev/null; then
    tar xzf /tmp/ngrok.tgz -C /usr/local/bin 2>/dev/null || true
  fi
  if ! have ngrok && have apt-get; then
    curl -sSL https://ngrok-agent.s3.amazonaws.com/ngrok.asc 2>/dev/null | tee /etc/apt/trusted.gpg.d/ngrok.asc >/dev/null || true
    echo "deb https://ngrok-agent.s3.amazonaws.com buster main" >/etc/apt/sources.list.d/ngrok.list 2>/dev/null || true
    apt-get update -y >/dev/null 2>&1 || true
    apt-get install -y ngrok >/dev/null 2>&1 || true
  fi
  have ngrok && { say "ngrok OK"; return 0; }
  say "KHÔNG cài được ngrok - fallback: bỏ qua tunnel"
  return 1
}

ensure_tailscale() {
  have tailscale && return 0
  say "chưa có tailscale, thử cài..."
  if have apt-get && curl -fsSL https://tailscale.com/install.sh 2>/dev/null | sh >/dev/null 2>&1; then :; fi
  have tailscale && { say "tailscale OK"; return 0; }
  say "KHÔNG cài được tailscale - fallback: bỏ qua tunnel"
  return 1
}

tunnel_url() { grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOGDIR/tunnel.log" 2>/dev/null | tail -1; }

start_cloudflared() {
  if pgrep -f "cloudflared tunnel --url http://127.0.0.1:$PORT" >/dev/null 2>&1; then
    say "tunnel đã chạy: $(tunnel_url)"; return 0
  fi
  ensure_cloudflared || return 1
  say "mở cloudflare quick tunnel -> :$PORT ..."
  : >"$LOGDIR/tunnel.log"
  setsid -f bash -lc "cloudflared tunnel --url http://127.0.0.1:$PORT --no-autoupdate" >"$LOGDIR/tunnel.log" 2>&1
  for _ in $(seq 1 40); do
    sleep 1
    local u; u="$(tunnel_url)"
    [ -n "$u" ] && { say "🔗 Tunnel: $u"; echo "$u" >"$LOGDIR/tunnel.url"; return 0; }
  done
  say "không lấy được tunnel URL - xem $LOGDIR/tunnel.log (fallback: bỏ qua)"
  tail -n 5 "$LOGDIR/tunnel.log" 2>/dev/null | sed 's/^/  | /'
  return 1
}

start_ngrok() {
  if pgrep -f "ngrok http $PORT" >/dev/null 2>&1; then say "ngrok đã chạy"; return 0; fi
  ensure_ngrok || return 1
  [ -n "$TUNNEL_TOKEN" ] && ngrok config add-authtoken "$TUNNEL_TOKEN" >/dev/null 2>&1 || true
  say "mở ngrok -> :$PORT ..."
  : >"$LOGDIR/ngrok.log"
  setsid -f bash -lc "ngrok http $PORT --log stdout" >"$LOGDIR/ngrok.log" 2>&1
  for _ in $(seq 1 40); do
    sleep 1
    local u; u="$(curl -sS -m 2 http://127.0.0.1:4040/api/tunnels 2>/dev/null | grep -oE 'https://[a-z0-9.-]+\.ngrok[a-z0-9.-]*' | head -1)"
    [ -n "$u" ] && { say "🔗 Tunnel: $u"; echo "$u" >"$LOGDIR/tunnel.url"; return 0; }
  done
  say "không lấy được ngrok URL - xem $LOGDIR/ngrok.log (fallback: bỏ qua)"
  tail -n 5 "$LOGDIR/ngrok.log" 2>/dev/null | sed 's/^/  | /'
  return 1
}

start_tailscale() {
  ensure_tailscale || return 1
  say "tailscale up..."
  tailscale up --authkey "$TS_KEY" --hostname "autobuy-$(hostname)" --accept-dns=false >"$LOGDIR/tailscale.log" 2>&1 || true
  say "bật funnel -> :$PORT ..."
  tailscale funnel --bg "$PORT" >>"$LOGDIR/tailscale.log" 2>&1 || tailscale funnel "$PORT" >>"$LOGDIR/tailscale.log" 2>&1 || true
  sleep 3
  local u
  u="$(tailscale status --json 2>/dev/null | grep -o '"DNSName":"[^"]*"' | head -1 | sed 's/"DNSName":"//; s/"$//; s/\.$//')"
  if [ -n "$u" ]; then say "🔗 Tunnel: https://$u"; echo "https://$u" >"$LOGDIR/tunnel.url"; return 0; fi
  say "không lấy được tailscale URL - xem $LOGDIR/tailscale.log (fallback: bỏ qua)"
  tail -n 5 "$LOGDIR/tailscale.log" 2>/dev/null | sed 's/^/  | /'
  return 1
}

start_tunnel() {
  case "$TUNNEL_MODE" in
    ngrok) start_ngrok ;;
    tailscale) start_tailscale ;;
   *) start_cloudflared ;;
  esac
}

stop_tunnel() {
  local pids
  pids="$(pgrep -f "cloudflared tunnel --url http://127.0.0.1:$PORT" 2>/dev/null)"
  [ -n "$pids" ] && kill $pids 2>/dev/null || true
  pids="$(pgrep -f "ngrok http $PORT" 2>/dev/null)"
  [ -n "$pids" ] && kill $pids 2>/dev/null || true
  rm -f "$LOGDIR/tunnel.url"
}

start_all() {
  start_svc ctvm  "$VM_PORT"  "$BASE/ctvm"  "API_KEY=$API_KEY node src/server.js"
  start_svc ctvs  "$VS_PORT"  "$BASE/ctvs"  "API_KEY=$API_KEY node src/server.js"
  start_svc umo   "$UMO_PORT" "$BASE/umo"   "API_KEY=$API_KEY DATABASE_URL=$DATABASE_URL node server.mjs"
  start_svc bbcloud "$BB_PORT" "$BASE/bbcloud" "API_KEY=$API_KEY DATABASE_URL=$DATABASE_URL node server.mjs"
  start_svc autobuy "$PORT" "$ROOT" \
    "API_KEY=$API_KEY DATABASE_URL=$DATABASE_URL CT_VM_URL=http://127.0.0.1:$VM_PORT CT_VS_URL=http://127.0.0.1:$VS_PORT CT_UMO_URL=http://127.0.0.1:$UMO_PORT CT_BB_URL=http://127.0.0.1:$BB_PORT node src/server.mjs"
  [ -n "$TUNNEL_MODE" ] && start_tunnel
}

stop_all() {
  stop_tunnel
  stop_svc autobuy "$PORT"
  stop_svc umo "$UMO_PORT"
  stop_svc bbcloud "$BB_PORT"
  stop_svc ctvs "$VS_PORT"
  stop_svc ctvm "$VM_PORT"
}

status_all() {
  local tu; tu="$(cat "$LOGDIR/tunnel.url" 2>/dev/null || true)"
  [ -n "$tu" ] && echo "🔗 tunnel: $tu"
  for pair in "autobuy:$PORT" "ctvm:$VM_PORT" "ctvs:$VS_PORT" "umo:$UMO_PORT" "bbcloud:$BB_PORT"; do
    local n="${pair%%:*}" p="${pair##*:}"
    if is_up "$p"; then echo "✅ $n :$p"; else echo "❌ $n :$p"; fi
  done
}

logs() {
  local name="${1:-autobuy}"
  tail -n 100 -f "$LOGDIR/$name.log" 2>/dev/null || ls "$LOGDIR"
}

case "${1:-all}" in
  install) install_all ;;
  start)   start_all ;;
  stop)    stop_all ;;
  status)  status_all ;;
  logs)    shift || true; logs "${1:-autobuy}" ;;
  tunnel)  start_tunnel ;;
  all|"")  install_all; start_all; status_all ;;
  *) echo "usage: bash start.sh [install|start|stop|status|logs [name]|tunnel] [--tunnel]"; exit 1 ;;
esac
