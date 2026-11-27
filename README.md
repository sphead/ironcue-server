# Ironcue API

Server for the Ironcue apps: accounts (Sign in with Apple / Google), backup and sync, and partner mode.
Runs on Cloudflare Workers with a D1 (SQLite) database at **https://api.ironcue.app**.

- Every push to `main` type-checks, applies database migrations and deploys (`.github/workflows/deploy.yml`).
- Needs two repository secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- Local: `npm ci`, `npx wrangler d1 migrations apply ironcue --local`, `npm run dev`.

No passwords are stored; session tokens are stored only as hashes.
