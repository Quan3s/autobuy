# autobuy

API hợp nhất **auto buy cloud phone** cho nhiều provider: `vm` (VMOS), `vs` (VSPhone), `umo` (UMOCloud). Chọn provider giống kiểu hanaminikata (`cloud_id`).

## Chạy

```bash
npm install
npm start        # mặc định port 3000
```

- API key mặc định: **`sk-asynctas`** (đặt `API_KEY` để đổi)
- DB mặc định: `postgresql://1fwco54i3d1iphqi.postgres:...@...tidbcloud.com:5432/pASYNCTAS`
- Số worker: `AUTO_BUY_WORKERS` (mặc định 2)

## API

### Claim

```bash
curl -X POST http://localhost:3000/claim \
  -H "Content-Type: application/json" \
  -H "x-api-key: sk-asynctas" \
  -d '{"provider":"umo","account":"email@example.com|password"}'
```

`provider`: `vm` | `vs` | `umo`.

Response kèm `provider`, `service`, và kết quả claim của service tương ứng. Nếu claim thành công và có `auth.userId` thì tự lưu pool.

### Pool

```bash
curl -H "x-api-key: sk-asynctas" "http://localhost:3000/register?provider=umo"
```

Trả `email|userId|token`, đánh dấu `taken`. `GET /health` xem số lượng ready theo provider.

## Kiến trúc

Gateway gọi các service claim riêng (chạy cùng máy hoặc khác máy):

| Provider | Env URL | Env key | Endpoint |
|---|---|---|---|
| vm | `CT_VM_URL` (mặc định `http://127.0.0.1:3001`) | `CT_VM_KEY` | `/claim-trial` |
| vs | `CT_VS_URL` (`http://127.0.0.1:3002`) | `CT_VS_KEY` | `/claim-trial` |
| umo | `CT_UMO_URL` (`http://127.0.0.1:3003`) | `CT_UMO_KEY` | `/claim` |

Mỗi service claim tự xử lý captcha/provider tương ứng (ctvm, ctvs, umo).

## Docker / Railway

```bash
docker build -t autobuy .
docker run -p 3000:3000 -e API_KEY=sk-asynctas autobuy
```

`railway.toml` đã cấu hình healthcheck `/health`.
