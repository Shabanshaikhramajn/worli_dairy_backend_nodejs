# Dairy Delivery — Backend

Node.js + Express API with SQLite storage. It is the single source of truth for the consumer app, the rider app and the admin panel.

## Requirements
- Node.js **22.5+** (uses the built-in `node:sqlite`; 24 recommended)

## Run
```bash
npm install
npm start            # http://localhost:4000 (creates and seeds data/dairy.db on first run)
npm run dev          # restart on file changes
npm run seed         # wipe and re-seed demo data
npm test             # api, domain and service tests
```
Health check: `GET /api/health`.

## Demo logins (OTP is always `123456`)
| Who | Phone |
|---|---|
| Admin | `9999999999` |
| Riders | `9100000001`, `9100000002` |
| Customers | `9000000001` … `9000000020` |

## Environment variables
| Name | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `JWT_SECRET` | dev-only value | Signs login tokens — **set it in production** |
| `MOCK_OTP` | `123456` | Fixed demo OTP |
| `DB_PATH` | `data/dairy.db` | SQLite file |
| `UPLOADS_DIR` | `data/uploads` | Uploaded photos |
| `ADMIN_DIST` | `../admin/dist` | Built admin panel served at `/admin` |
| `DEV_TOOLS` | on (`0` disables) | Time-machine endpoints for demoing cutoff and lockout |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | empty | Razorpay test keys. Without them a labelled mock gateway is used |

## Structure
```
src/
  app.js, server.js, config.js, db.js
  domain/     pure business rules (cutoff, lockout, offers, schedule, streak)
  services/   orders, subscriptions, wallet, payments, rewards, delivery, complaints…
  routes/     auth, consumer, rider, admin
tests/        api, domain and service tests
```

## Deploy (Render)
`render.yaml` and `Dockerfile` are included. The free plan sleeps when idle and its disk is not persistent, so demo data is re-seeded on each cold start. Live URL: https://dairy-delivery-api.onrender.com
