# autobuy

API hợp nhất **auto buy cloud phone** cho nhiều provider: `vm` (VMOS), `vs` (VSPhone), `umo` (UMOCloud). Chọn provider giống kiểu hanaminikata (`cloud_id`).

## Chạy

```bash
npm install
npm start        # mặc định port 40590
```

- API key mặc định: **`sk-asynctas`** (đặt `API_KEY` để đổi)
- DB mặc định: `postgresql://1fwco54i3d1iphqi.postgres:...@...tidbcloud.com:5432/pASYNCTAS`
- Số worker: `AUTO_BUY_WORKERS` (mặc định 2)
- Timeout gọi provider: `PROVIDER_TIMEOUT_MS` (mặc định 600000 = 10 phút), override riêng bằng `PROVIDER_TIMEOUT_VM_MS` / `PROVIDER_TIMEOUT_VS_MS` / `PROVIDER_TIMEOUT_UMO_MS`. Khi timeout, API trả `504` kèm `{provider, service, code: "PROVIDER_TIMEOUT", timeoutMs, elapsedMs}` thay vì treo; provider không kết nối được trả `502` (`PROVIDER_UNREACHABLE`). Mặc định không retry khi timeout (`CLAIM_RETRY_TIMEOUT=1` để bật), số lần thử `CLAIM_MAX_ATTEMPTS` (mặc định 3).

## One-command (A-Z)

```bash
bash start.sh          # cài đặt + start tất cả + in status
bash start.sh install  # chỉ cài
bash start.sh start    # chỉ start
bash start.sh status
bash start.sh stop
bash start.sh logs umo
```

`start.sh` tự: cài Node nếu thiếu (mise → apt → nodesource), clone các repo ctvm/ctvs/umo/vsphone/VMOS nếu chưa có, `npm install` (fallback dùng node_modules sẵn có), start từng service + gateway, health-check và **bỏ qua service lỗi** thay vì dừng. Đường dẫn/log cấu hình qua `AUTO_BUY_BASE`, `AUTO_BUY_LOG`, `AUTO_BUY_PORT`.

## API

Debug nhanh qua API: `GET /logs?lines=200` (cần API key) trả log gần đây của autobuy (ring buffer 800 dòng, kể cả `[http] ... ABORTED`).

### Claim

```bash
curl -X POST http://localhost:40590/claim \
  -H "Content-Type: application/json" \
  -H "x-api-key: sk-asynctas" \
  -d '{"provider":"umo","account":"email@example.com|password"}'
```

`provider`: `vm` | `vs` | `umo`.

Response kèm `provider`, `service`, và kết quả claim của service tương ứng. Nếu claim thành công và có `auth.userId` thì tự lưu pool.

### Share máy đã claim

`POST /share` (alias `/claim-share`) chuyển tiếp sang service claim tương ứng để tạo link/code share:

```bash
# VSPhone: link stream /screen/share/<token>
curl -X POST http://localhost:40590/share \
  -H "Content-Type: application/json" -H "x-api-key: sk-asynctas" \
  -d '{"provider":"vs","account":"email@example.com|password","shareHours":12}'

# UMOCloud: share code (hoặc receiverAccount để share thẳng)
curl -X POST http://localhost:40590/share \
  -H "Content-Type: application/json" -H "x-api-key: sk-asynctas" \
  -d '{"provider":"umo","account":"email@example.com|userId|token","hours":12}'
```

VMOS: tạo link `/screen/share/<token>` qua `padManage/v2/share/{devices/current,create}` (cần account có máy thật để xác minh đầy đủ).
### Trial VSPhone 11-12h

`POST /trial` (alias `/vs-trial`) gọi service `vsphone` (`VS_TRIAL_URL`, mặc định `http://127.0.0.1:3000`) để login account có sẵn, đọc `freeTime`, chỉ claim khi đủ `minHours` (mặc định 11h) rồi tạo share link 12h:

```bash
curl -X POST http://localhost:40590/trial \
  -H "Content-Type: application/json" -H "x-api-key: sk-asynctas" \
  -d '{"account":"email@example.com|password","minHours":11,"shareHours":12}'
```

### Tạo account chạy nền

Account được tạo **liên tục ở nền** (không phải mỗi lần client gọi). Loop **bật mặc định**; đặt `AUTO_REG_LOOP=0` để tắt:
mỗi provider giữ `AUTO_REG_TARGET_<PROVIDER>` account (mặc định 10), chu kỳ `AUTO_REG_INTERVAL_MS`.

Có thể chạy tay 1 job reg hoặc quản lý loop qua API:

```bash
curl -X POST http://localhost:40590/auto-reg \
  -H "Content-Type: application/json" -H "x-api-key: sk-asynctas" \
  -d '{"provider":"umo","count":1}'
# -> {"ok":true,"id":"1-...","status":"running","log":"/tmp/autobuy-reg-....log"}

curl -H "x-api-key: sk-asynctas" http://localhost:40590/auto-reg/<id>
```

Chạy tool reg local của từng provider (`REG_VM_CMD`, `REG_VS_CMD`, `REG_UMO_CMD` – có mặc định trỏ `VM_DIR`/`VS_DIR`/`UMO_DIR`).

### Reg loop (reg nền giữ pool đủ target)

```bash
curl -X POST http://localhost:40590/reg-loop \
  -H "Content-Type: application/json" -H "x-api-key: sk-asynctas" \
  -d '{"provider":"umo","target":10,"batch":1,"intervalMs":60000,"maxRuns":0}'

curl -H "x-api-key: sk-asynctas" http://localhost:40590/reg-loop/<id>
curl -X DELETE -H "x-api-key: sk-asynctas" http://localhost:40590/reg-loop/<id>
```

Cứ mỗi `intervalMs` kiểm tra số account ready của provider; nếu dưới `target` thì chạy thêm 1 job reg nền (`batch` acc). Account reg xong tự import vào pool. `maxRuns: 0` = chạy mãi cho tới khi dừng tay.

### Pool

`reg_<provider>` **phát account từ pool**, không tạo account:

```bash
curl -H "x-api-key: sk-asynctas" http://localhost:40590/reg_umo
curl -H "x-api-key: sk-asynctas" "http://localhost:40590/register?provider=vm"
```

Account được phát khi:
- là account **cũ nhất** đủ điều kiện
- tuổi tối thiểu: VMOS **10 phút**, VSPhone/UMO **5 giây** (`MIN_AGE_VM_SECONDS`, `MIN_AGE_VS_SECONDS`, `MIN_AGE_UMO_SECONDS`)
- còn hạn **> 5 phút** (`MIN_REMAINING_SECONDS`)
- chưa bị phát trước đó

Account sau khi phát sẽ **bị xoá khỏi pool** (không lưu lại). Account hết hạn cũng tự bị xoá. `GET /health` xem ready/expired theo provider.

## Endpoint kiểu hanaminikata

```bash
# buy device (claim)
curl "http://localhost:40590/buy_device?token=sk-asynctas&provider=umo&account=email|password"

# lấy account từ pool (không tạo mới)
curl "http://localhost:40590/reg_vm?token=sk-asynctas"
curl "http://localhost:40590/reg_vs?token=sk-asynctas"
curl "http://localhost:40590/reg_umo?token=sk-asynctas"
```

`token` = API key (`sk-asynctas` mặc định), dùng được thay header `x-api-key`.

## Hạn trial & cleanup pool

- `expires_at` được lưu khi biết: UMO lấy hạn instance thật (`expTime`), còn lại dùng TTL theo provider.
- TTL mặc định: `POOL_TTL_VM_DAYS=15`, `POOL_TTL_VS_DAYS=15`, `POOL_TTL_UMO_DAYS=7`, `POOL_TTL_BB_DAYS=1`.
- Server tự xoá account hết hạn mỗi `POOL_CLEANUP_MS` (mặc định 10 phút), hoặc gọi:

```bash
curl -X POST -H "x-api-key: sk-asynctas" http://localhost:40590/cleanup
# {"ok":true,"deleted":1}
```

- `GET /health` hiển thị `expired` và `ttlDays`.

## Kiến trúc

Gateway gọi các service claim riêng (chạy cùng máy hoặc khác máy):

| Provider | Env URL | Env key | Endpoint |
|---|---|---|---|
| vm | `CT_VM_URL` (mặc định `http://127.0.0.1:3001`) | `CT_VM_KEY` | `/claim-trial` |
| vs | `CT_VS_URL` (`http://127.0.0.1:3002`) | `CT_VS_KEY` | `/claim-trial` |
| umo | `CT_UMO_URL` (`http://127.0.0.1:3003`) | `CT_UMO_KEY` | `/claim` |
| bb | `CT_BB_URL` (`http://127.0.0.1:3004`) | `CT_BB_KEY` | `/claim` |

Mỗi service claim tự xử lý captcha/provider tương ứng (ctvm, ctvs, umo).

## Docker / Railway

```bash
docker build -t autobuy .
docker run -p 40590:40590 -e API_KEY=sk-asynctas autobuy
```

`railway.toml` đã cấu hình healthcheck `/health`.
