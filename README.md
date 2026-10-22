# MediFlow Pharmacy — working MVP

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

This starts PostgreSQL, applies migrations, and launches both the API and frontend. Alternatively, open two terminal windows from this folder:

### 1. Backend
```bash
cd backend
cp .env.example .env
npm install
npm run dev
```
Configure `DATABASE_URL` in `backend/.env` for a PostgreSQL database. `npm start` applies pending migrations before starting the API at `http://localhost:4000`; `npm run dev` expects the database schema to already be migrated.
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

1. Create a Railway project, add a PostgreSQL service, and deploy this GitHub repository as a service with its root directory set to `/backend`. Railway uses `backend/railway.json`; configure `DATABASE_URL` to the PostgreSQL service's `DATABASE_URL`, `SESSION_SECRET` to a newly generated random value, and `FRONTEND_ORIGIN` to the exact Netlify site origin (for example, `https://your-site.netlify.app`). Set `NODE_ENV=production`. `npm start` applies migrations before starting the API. Railway assigns `PORT` automatically. Set `YOOLA_API_KEY` and `YOOLA_SENDER` only if SMS delivery is configured.
2. Create a Netlify site from the same GitHub repository. `netlify.toml` configures the frontend build. After Railway deploys, set the Netlify build environment variable `VITE_API_BASE` to `https://your-railway-domain.up.railway.app/api`, then trigger a new deploy.
3. Update Railway's `FRONTEND_ORIGIN` to the exact Netlify URL, including `https://` and no trailing slash, and redeploy the backend. Verify `https://your-railway-domain.up.railway.app/api/health` returns `{"ok":true}`.

Never commit `.env` files, provider keys, database credentials, or uploaded patient/user files. Rotate any provider credential that has been exposed and enter the replacement only in the hosting provider's secret-variable settings.

## Important notes
- `npm install` downloads exact versions from the package manifests/lockfiles. `node_modules` is not bundled because it is platform-specific and very large.
- SMS delivery uses Yoola for OTP verification, reminders, and test messages. Set `YOOLA_API_KEY` and optionally `YOOLA_SENDER` in the backend environment. SMS is not sent when the Yoola key is missing, and OTP requests report a delivery error instead of succeeding.
- SMS credentials are never returned by the API. Owners can inspect provider readiness and send a test SMS from SMS Settings.
- Configure `VITE_API_BASE` in the frontend build environment for the API origin. It defaults to same-origin `/api`; set it to a reachable backend URL ending in `/api` when the frontend and backend are hosted separately. This workspace no longer proxies API traffic to the previous hosted backend.
