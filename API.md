# AutoBuy API

Gateway hợp nhất claim cloud phone: `vm` (VMOS), `vs` (VSPhone), `umo` (UMOCloud).

- **Base URL**: `http://localhost:40590` (hoặc domain tunnel)
- **Auth**: `x-api-key: sk-asynctas` (mặc định), hoặc query `?token=sk-asynctas` / `?apikey=...`
- **Body**: JSON (`Content-Type: application/json`), trừ endpoint trả text.

---

## GET /api

Info service. Không cần key.

```json
{
  "ok": true,
  "service": "autobuy",
  "providers": { "vm": "VMOS Cloud", "vs": "VSPhone", "umo": "UMOCloud" }
}
```

## GET /health

Trạng thái. Không cần key.

```json
{
  "ok": true,
  "active": 0,
  "queued": 0,
  "workers": 2,
  "pool": [{ "provider": "umo", "ready": 1 }],
  "expired": 0,
  "ttlDays": { "vm": 15, "vs": 15, "umo": 7 }
}
```

| Field | Ý nghĩa |
|---|---|
| `active` | claim đang chạy |
| `queued` | claim đang chờ |
| `workers` | số claim song song |
| `pool` | account ready theo provider |
| `expired` | account hết hạn chưa cleanup |

---

## POST /claim

Alias: `POST /claim-trial`, `POST /buy-cloud`.

Header: `x-api-key`.

Request:

```json
{
  "provider": "vm",
  "account": "email@example.com|password",
  "claimProxies": "socks4://ip:1080,http://ip2:3128"
}
```

| Field | Bắt buộc | Ý nghĩa |
|---|---|---|
| `provider` | ✅ | `vm` \| `vs` \| `umo` |
| `account` | ✅ | `email|password` hoặc `email` + `password` |
| `claimProxies` | | riêng `vm`: proxy cho request claim |

Response thành công (ví dụ):

```json
{
  "provider": "umo",
  "service": "UMOCloud",
  "ok": true,
  "email": "user@example.com",
  "claimed": true,
  "claimResult": { "code": 200 }
}
```

## GET /buy_device

Tương đương claim qua query.

```bash
curl "http://localhost:40590/buy_device?token=sk-asynctas&provider=umo&account=email%7Cpassword"
```

---

## GET /register

Query: `?provider=vm|vs|umo` (tuỳ chọn).

## GET /reg_vm , GET /reg_vs , GET /reg_umo

Header: `x-api-key`.

Lấy account **cũ nhất** đủ điều kiện khỏi pool, trả text:

```
email|password
email|userId|token        (umo)
```

Điều kiện: tuổi tối thiểu (VMOS 10 phút, VS/UMO 5 giây), còn hạn > 5 phút, chưa bị phát. Account phát ra sẽ bị xoá khỏi pool.

Không có account:

```json
{ "ok": false, "error": "pool umo chưa có account đủ điều kiện" }
```

---

## POST /reg-loop

Alias: `POST /auto-reg-loop`. Header: `x-api-key`.

```json
{ "provider": "vs", "target": 5, "batch": 1, "intervalMs": 60000, "maxRuns": 0 }
```

- `target`: số account ready cần giữ
- `batch`: số account mỗi job
- `intervalMs`: chu kỳ kiểm tra
- `maxRuns`: `0` = chạy mãi

Response:

```json
{ "ok": true, "id": "1-1797270115305", "provider": "vs", "target": 5, "runs": 0, "active": true }
```

## GET /reg-loop

Danh sách loop.

## GET /reg-loop/:id

```json
{ "ok": true, "id": "1-...", "ready": 0, "runs": 1, "lastJob": "1-...", "active": true, "error": null }
```

## DELETE /reg-loop/:id

```json
{ "ok": true, "stopped": "1-..." }
```

---

## POST /auto-reg

Alias: `POST /reg`. Header: `x-api-key`.

```json
{ "provider": "umo", "count": 1 }
```

Response:

```json
{ "ok": true, "id": "1-...", "provider": "umo", "status": "running", "log": "/tmp/autobuy-reg-1-....log" }
```

## GET /auto-reg/:id

```json
{
  "ok": true,
  "id": "1-...",
  "provider": "umo",
  "status": "running",
  "added": 0,
  "tail": "... log ..."
}
```

`status`: `running` | `done` | `failed`.

---

## POST /cleanup

Header: `x-api-key`. Xoá account hết hạn khỏi pool.

```json
{ "ok": true, "deleted": 1 }
```

---

## Mã lỗi

| HTTP | Khi nào | Response |
|---|---|---|
| `400` | thiếu `provider`/`account`, provider sai, body reg-loop sai | `{"ok":false,"error":"cần provider và account (email|password)"}` |
| `401` | sai/thiếu API key | `{"ok":false,"error":"invalid api key"}` |
| `404` | job/loop id không tồn tại | `{"ok":false,"error":"job không tồn tại"}` |
| `500` | claim/reg lỗi phía provider | `{"ok":false,"provider":"vs","error":"..."}` |
| `503` | pool không có account đủ điều kiện | `{"ok":false,"error":"pool vm chưa có account đủ điều kiện"}` |

Lỗi provider hay gặp trong `error`:

| Mã | Nguồn | Ý nghĩa |
|---|---|---|
| `3316` | VMOS | quá nhiều người claim (IP bị giới hạn) → đổi proxy |
| `1084` | VSPhone | `Old user claim failed` – account không đủ điều kiện trial |
| `2019` | VMOS | signature/captcha không hợp lệ |
| `no_trial` | VSPhone | không có trial offer (hết máy) |
