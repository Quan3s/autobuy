#!/usr/bin/env bash
# Container entrypoint: chạy 3 service claim nội bộ + gateway.
set -u

export BROWSER_PATH="${BROWSER_PATH:-/usr/local/bin/chrome-headless-shell}"
export API_KEY="${API_KEY:-sk-asynctas}"
VM_PORT="${VM_PORT:-3001}"
VS_PORT="${VS_PORT:-3002}"
UMO_PORT="${UMO_PORT:-3003}"

start() { # name dir cmd
  local name="$1" dir="$2"; shift 2
  if [ -d "$dir" ]; then
    if command -v setsid >/dev/null 2>&1; then
      ( cd "$dir" && setsid -f bash -lc "$*" >"/tmp/$name.log" 2>&1 )
    else
      ( cd "$dir" && nohup bash -lc "$*" >"/tmp/$name.log" 2>&1 & )
    fi
    echo "[entrypoint] started $name"
  else
    echo "[entrypoint] thiếu $dir - bỏ qua $name"
  fi
}

start ctvm /app/ctvm "PORT=$VM_PORT API_KEY=$API_KEY node src/server.js"
start ctvs /app/ctvs "PORT=$VS_PORT API_KEY=$API_KEY node src/server.js"
start umo  /app/umo  "PORT=$UMO_PORT API_KEY=$API_KEY DATABASE_URL=${DATABASE_URL:-} node server.mjs"

export CT_VM_URL="http://127.0.0.1:$VM_PORT"
export CT_VS_URL="http://127.0.0.1:$VS_PORT"
export CT_UMO_URL="http://127.0.0.1:$UMO_PORT"

# gateway giữ foreground để platform quản lý process
exec node /app/autobuy/src/server.mjs
