# MyMangoOrchard Backend

This repository contains the Node.js and Express API for MyMangoOrchard. It uses PostgreSQL for customer accounts, catalogue, inventory, orders, and payments.

## Project layout

```text
server/
  migrations/       PostgreSQL schema migrations
  src/
    config/         Environment and database configuration
    controllers/    HTTP request handlers
    middleware/     Authentication, authorization, validation, and errors
    routes/         API route definitions
    scripts/        Database and administrator commands
    services/       Application and payment services
    validators/     Request validation schemas
  tests/            API and service tests
  schema.sql        Full database schema
scripts/            Dependency installation scripts
GMAIL_OAUTH_SETUP.md
```

## Requirements

- Node.js 20.19+ or 22.12+
- npm
- PostgreSQL

## Setup

From the repository root, install the server dependencies and create a local environment file:

```powershell
Set-Location server
npm install --workspaces=false
Copy-Item .env.example .env
```

Edit `server/.env` and set `DATABASE_URL`, `JWT_SECRET`, and `OTP_PEPPER`. Use separate random secrets of at least 32 characters for `JWT_SECRET` and `OTP_PEPPER`. Set any integration credentials you plan to use. Keep real credentials out of source control.

Create the database and schema with the database account configured in `.env`, then run migrations and create the administrator account:

```powershell
npm run db:initialize-schema --workspaces=false
npm run db:migrate --workspaces=false
npm run db:seed-admin --workspaces=false
```

Start the API:

```powershell
npm run dev --workspaces=false
```

The API listens on `http://127.0.0.1:4000` by default. `GET /api/v1/health` reports API liveness; `GET /api/v1/ready` also checks PostgreSQL connectivity.

## Email and payments

Configure Google OAuth in the administrator profile to send OTP emails. See [GMAIL_OAUTH_SETUP.md](./GMAIL_OAUTH_SETUP.md) for the Gmail sender setup.

Razorpay checkout uses server-side order creation and payment verification. Use Razorpay Test Mode credentials for development and configure the webhook endpoint at `/api/v1/webhooks/razorpay` with the `payment.captured` and `payment.failed` events.

## Tests

From the `server` directory, install dependencies as described above, configure `DATABASE_URL` to use the disposable `mango_ecommerce_test` database, then run:

```powershell
npm run db:init-test --workspaces=false
npm test --workspaces=false
```
