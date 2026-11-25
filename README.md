# JM PHARMA — Pharmacy Management & Patient Care System

This is a runnable full-stack pharmacy stock and sales management MVP, not just a dashboard mockup.

## Included
- Vue 3 + Vite frontend
- Express API backend
- PostgreSQL database configured through `DATABASE_URL`
- Medicines CRUD, stock batches, low-stock/expiry alerts, sales, dashboard summaries
- Basic login with seeded demo users, bcrypt password hashes, session cookies
- Input validation, API error handling, and stock updates inside database transactions

> This is an MVP foundation, not a certified production system. Before using it with real pharmacy operations, get a security review, configure HTTPS and backups, and verify Rwanda's applicable business, pharmacy, and data-protection requirements. Do not store patient or clinical data in this version.

## Requirements
- Node.js 20+ (Node 24 should work)
- npm

## Start it
For a one-command local start, run this from the repository root:

```bash
bash scripts/dev.sh
```

This starts PostgreSQL with Docker Compose on `localhost:5432`, applies migrations, and launches both the API and frontend. Install and start Docker before running this command. Compose uses a persistent PostgreSQL volume; it does not reset existing database records. Alternatively, open two terminal windows from this folder:

### 1. Backend
```bash
cd backend
cp .env.example .env  # If .env already exists, preserve it and check DATABASE_URL instead.
npm install
npm start
```
The checked-in `backend/.env.example` is for local development only and enables the development OTP. `npm start` applies pending migrations before starting the API at `http://localhost:4000`. For auto-reload during development, use `npm run dev` after migrations have been applied.
Only one backend can use port `4000` at a time. If startup reports that the port is already in use, stop the other backend process before running `npm run dev` again.

### 2. Frontend
In a second terminal:
```bash
cd frontend
npm install
npm run dev
```
Open the URL Vite prints, usually `http://localhost:5173`.
In development, Vite proxies `/api` requests to the local backend at `http://127.0.0.1:4000`.
If the browser reports `ECONNREFUSED 127.0.0.1:4000` for `/api` requests, the backend is not running or did not start; run `cd backend && npm run dev` in a terminal and check its output before retrying.
If the backend health endpoint reports `Database unavailable`, start PostgreSQL and make sure `DATABASE_URL` uses the database's reachable address. Development OTP is intentionally saved in PostgreSQL; it cannot work while the database is offline.

## Local development OTP
The local `backend/.env` enables development OTP mode:

```env
NODE_ENV=development
OTP_MODE=development
DEV_OTP_CODE=123456
```

In this mode, the existing registration and staff-join forms still require the verification step, but OTP requests do not send SMS. Enter `123456`; codes still expire after 10 minutes and are consumed after successful verification. Five incorrect attempts lock the code. The local API explains this mode in its response; it does not return the code as a separate field.

To restore real Yoola verification, set `OTP_MODE=sms` or remove `OTP_MODE` and `DEV_OTP_CODE`, then configure `YOOLA_API_KEY` and an approved `YOOLA_SENDER`. Development mode is rejected unless `NODE_ENV=development`; the backend refuses to start with development OTP enabled in production.

## Demo login
- Owner: `owner@mediflow.local`
- Pharmacist: `pharmacist@mediflow.local`
- Password for both: `ChangeMe123!`

Change these credentials and `SESSION_SECRET` before any real deployment. Demo users are created only when the database is first initialized.

## Useful commands
Backend:
- `npm run dev` — development server
- `npm start` — normal server start
- `npm test` — backend unit tests

Frontend:
- `npm run dev` — development server
- `npm run build` — production build

## Deploy to Railway and Netlify
Deploy the backend from the `backend` directory on Railway, and deploy the frontend from the repository root using the included `netlify.toml`.

1. Create a Railway project, add a PostgreSQL service, and deploy this GitHub repository as a service with its root directory set to `/backend`. Railway uses `backend/railway.json`; configure `DATABASE_URL` with Railway's PostgreSQL connection variable, `SESSION_SECRET` with a newly generated random value, and `FRONTEND_ORIGIN` with the exact deployed Netlify site origin (for example, `https://your-site.netlify.app`). Set `NODE_ENV=production` and `OTP_MODE=sms` (or omit `OTP_MODE`, which defaults to SMS). Never set `OTP_MODE=development` or `DEV_OTP_CODE` on the deployed backend. `npm start` applies pending migrations before starting the API. Railway assigns `PORT` automatically. Configure `YOOLA_API_KEY` and an approved `YOOLA_SENDER` for SMS verification; the backend returns an error rather than claiming delivery if Yoola isn't configured or rejects the message.
2. Create a Netlify site from the same GitHub repository. `netlify.toml` configures the frontend build. After Railway deploys, set the Netlify build environment variable `VITE_API_BASE` to `https://your-railway-domain.up.railway.app/api`, then trigger a new deploy.
3. Update Railway's `FRONTEND_ORIGIN` to the exact Netlify URL, including `https://` and no trailing slash, and redeploy the backend. Verify `https://your-railway-domain.up.railway.app/api/health` returns `{"ok":true}`.

## Install JM PHARMA on desktop
JM PHARMA can be installed from its secure HTTPS website as a Progressive Web App (PWA) on supported Windows and Linux browsers. Deploy the shared frontend and backend first using the instructions above; all installed PCs then use the same PostgreSQL-backed service and patient records.

1. Open the deployed Netlify HTTPS URL in an up-to-date Chrome or Edge browser.
2. Use the browser's **Install JM PHARMA** control in the address bar, or open the browser menu and choose **Install app**.
3. Launch JM PHARMA from the desktop/app launcher. Repeat on each authorized PC.

The PWA keeps only the static app shell and versioned frontend assets in browser cache. API responses, patient records, photos, and messages are never cached by its service worker. The application requires an internet connection to reach its shared API/database; this is not an offline database app or a standalone `.exe`/`.AppImage` installer. The secure HTTPS deployment is required for installation outside localhost.

Never commit `.env` files, provider keys, database credentials, or uploaded patient/user files. Rotate any provider credential that has been exposed and enter the replacement only in the hosting provider's secret-variable settings.

## Important notes
- `npm install` downloads exact versions from the package manifests/lockfiles. `node_modules` is not bundled because it is platform-specific and very large.
- SMS delivery uses Yoola for OTP verification, reminders, and test messages. Set `YOOLA_API_KEY` and optionally `YOOLA_SENDER` in the backend environment. SMS is not sent when the Yoola key is missing, and OTP requests report a delivery error instead of succeeding.
- SMS credentials are never returned by the API. Owners can inspect provider readiness and send a test SMS from SMS Settings.
- Configure `VITE_API_BASE` in the frontend build environment for the API origin. It defaults to same-origin `/api`; set it to a reachable backend URL ending in `/api` when the frontend and backend are hosted separately. This workspace no longer proxies API traffic to the previous hosted backend.
