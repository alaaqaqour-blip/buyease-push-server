# BuyEase Push Server

Express server for BuyEase push notifications, sessions, app version check,
and Typesense sync. Deployed on Render (free instance sleeps when idle;
first request after idle can take ~50s).

## Routes
- GET /health
- GET /app/version
- GET /typesense/health
- POST /push/register-guest
- POST /push/register-user (auth)
- POST /sessions/logout-other-devices (auth)
- POST /sessions/logout-current-device (auth)
- POST /typesense/sync-store (auth, admin/owner)
- POST /typesense/products/delete-batch (auth)
- POST /notify/new-order (auth) — transactional claim via
  notifiedNewOrderClaimAt / notifiedNewOrderAt on the order doc, shared
  with the Firebase onOrderCreatedNotify trigger to avoid duplicates.
- POST /notify/customer-checkout-summary (auth)
- POST /notify/status-change (auth)
- POST /notify/driver-accepted (auth)
- POST /notify/broadcast, /notify/all, /notify-all (auth, admin)
- POST /orders/delete-by-customer (auth)

## Environment variables (names only — never commit values)
- PORT
- FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_SERVICE_ACCOUNT_PATH)
- TYPESENSE_HOST, TYPESENSE_PORT, TYPESENSE_PROTOCOL,
  TYPESENSE_ADMIN_API_KEY, TYPESENSE_COLLECTION
- APP_LATEST_VERSION, APP_FORCE_UPDATE, APP_UPDATE_MESSAGE, APP_STORE_URL

Secrets live in Render env settings / local .env (gitignored).
Never commit .env or serviceAccountKey.json.

## Run / deploy
- Local: npm install && node index.js (needs env vars above)
- Deploy: push to GitHub; Render auto-deploys the linked repo/branch.
  Verify the Render service is linked to this repo before pushing,
  and keep deployed source == repo source.
