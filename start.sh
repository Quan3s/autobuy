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
BASE="${AUTO_BUY_BASE:-/app}"
LOGDIR="${AUTO_BUY_LOG:-/tmp/autobuy}"
mkdir -p "$LOGDIR"

API_KEY="${API_KEY:-sk-asynctas}"
DATABASE_URL="${DATABASE_URL:-postgresql://1fwco54i3d1iphqi.postgres:LEWyO8nzhXYcirNhB_tPIICnbYB1NhWB@1fwco54i3d1iphqi.gateway01.us-east-1.prod.aws.pg.tidbcloud.com:5432/pASYNCTAS}"
PORT="${AUTO_BUY_PORT:-40590}"
VM_PORT="${VM_PORT:-3001}"
VS_PORT="${VS_PORT:-3002}"
UMO_PORT="${UMO_PORT:-3003}"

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
  ensure_repo "ctvm"   "https://github.com/Quan3s/ctvm.git"   "$BASE/ctvm"
  ensure_repo "ctvs"   "https://github.com/Quan3s/ctvs.git"   "$BASE/ctvs"
  ensure_repo "umo"    "https://github.com/Quan3s/umo.git"    "$BASE/umo"
  ensure_repo "vsphone" "https://github.com/Quan3s/vsphone.git" "$BASE/vsphone"
  ensure_repo "VMOS"   "https://github.com/Quan3s/VMOS.git"   "$BASE/vmos-reg" "--branch feat/claim-trial-api"
  for d in "$ROOT" "$BASE/ctvm" "$BASE/ctvs" "$BASE/umo" "$BASE/vsphone"; do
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

start_all() {
  start_svc ctvm  "$VM_PORT"  "$BASE/ctvm"  "API_KEY=$API_KEY node src/server.js"
  start_svc ctvs  "$VS_PORT"  "$BASE/ctvs"  "API_KEY=$API_KEY node src/server.js"
  start_svc umo   "$UMO_PORT" "$BASE/umo"   "API_KEY=$API_KEY DATABASE_URL=$DATABASE_URL node server.mjs"
  start_svc autobuy "$PORT" "$ROOT" \
    "API_KEY=$API_KEY DATABASE_URL=$DATABASE_URL CT_VM_URL=http://127.0.0.1:$VM_PORT CT_VS_URL=http://127.0.0.1:$VS_PORT CT_UMO_URL=http://127.0.0.1:$UMO_PORT node src/server.mjs"
}

stop_all() {
  stop_svc autobuy "$PORT"
  stop_svc umo "$UMO_PORT"
  stop_svc ctvs "$VS_PORT"
  stop_svc ctvm "$VM_PORT"
}

status_all() {
  for pair in "autobuy:$PORT" "ctvm:$VM_PORT" "ctvs:$VS_PORT" "umo:$UMO_PORT"; do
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
  all|"")  install_all; start_all; status_all ;;
  *) echo "usage: bash start.sh [install|start|stop|status|logs [name]]"; exit 1 ;;
esac
