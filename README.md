# Pre-Buy Check, Cloudflare version

Same site and features as the Node version, running on Cloudflare Workers with a D1 database.
Hosting is free to start with, but read **"Before you launch"** first.

## What's in the folder

- `public/` the website (served by Cloudflare)
- `src/worker.js` the API and routing
- `src/auth.js`, `src/billing.js` sign-up, sign-in, uses, Stripe and free uses
- `src/scan.js`, `src/scoring.js`, `src/providers.js` the real token data and scores
- `migrations/0001_init.sql` the database tables
- `wrangler.toml` the Cloudflare settings
- `test/` automated tests (`npm test`)

## Setup

You need Node.js 22 or newer on your computer, and a Cloudflare account.

```bash
npm install
npx wrangler login
```

### 1. Create the database
```bash
npx wrangler d1 create pre-buy-check
```
Copy the `database_id` it prints into `wrangler.toml` (replace `PASTE_YOUR_D1_DATABASE_ID_HERE`).

### 2. Set the secrets
Secrets are never stored in `wrangler.toml`. Run each command and paste the value when asked:
```bash
npx wrangler secret put SERVER_SECRET          # any long random string, e.g. output of: openssl rand -hex 32
npx wrangler secret put RESEND_API_KEY         # from resend.com (verification emails)
npx wrangler secret put STRIPE_WEBHOOK_SECRET  # from Stripe, see step 4
```

### 3. Email (Resend)
1. Sign up at resend.com and verify your sending domain.
2. Create an API key and set it as `RESEND_API_KEY` (above).
3. Set `MAIL_FROM` in `wrangler.toml`, for example `Pre-Buy Check <no-reply@yourdomain.com>`.

### 4. Stripe (buy buttons)
1. In Stripe, create four **Payment Links** in GBP: £0.30, £2.99, £5.00, £10.00.
2. On each link, set **After payment > Redirect to** `https://YOUR-ADDRESS/?paid=1`.
3. Paste the link URLs into `STRIPE_LINK_1`, `STRIPE_LINK_15`, `STRIPE_LINK_40`, `STRIPE_LINK_100` in `wrangler.toml`. Paste each link's `plink_...` id into `STRIPE_PLINK_*` too, so packs match exactly.
4. Stripe > Developers > Webhooks > Add endpoint: `https://YOUR-ADDRESS/webhooks/stripe`, event `checkout.session.completed` (add `checkout.session.async_payment_succeeded` too if you accept delayed payment methods). Copy the signing secret and set it with `wrangler secret put STRIPE_WEBHOOK_SECRET`.

A payment is credited once, based on the signature check and the Payment Link id. A payment that cannot be matched to a user and a pack is kept in the `payments` table with an `unmatched_` status and logged. It is never guessed.

### 5. LootLabs (free uses)
1. Set `LOOTLABS_URL` in `wrangler.toml` to your LootLabs link.
2. Set that link's destination to `https://YOUR-ADDRESS/claim`.

The claim is credited only if the user finished the task, which the time limits help with. Plain links can still be bypassed, so use LootLabs' own anti-bypass or postback option if you can.

### 6. Put it online
```bash
npm run deploy
```
This applies the database tables and publishes the site. Your address is shown at the end. Set `BASE_URL` in `wrangler.toml` to that address (it must start with `https://`), then run `npx wrangler deploy` again.

To use your own domain, add it under the Worker's **Settings > Domains & Routes** in the Cloudflare dashboard.

## Before you launch

- **Check the Workers CPU limit.** Password hashing uses `PBKDF2_ITERATIONS=100000`, which is deliberate, but it uses a lot of CPU. I believe the free Workers plan limits CPU to about 10 ms per request, which sign-in and sign-up probably exceed. The **Workers Paid plan** (about $5 a month) gives far more CPU time. Test sign-up on the live site before you promote it. If you stay on free, you can lower `PBKDF2_ITERATIONS` to make it faster, but that makes stolen password hashes easier to crack.
- **Check the current free limits and terms** on Cloudflare's site for Workers, D1 and Pages. I could not load Cloudflare's pricing page to confirm them.
- **Test with real payments.** Use Stripe's test mode first, with test payment links and a test webhook.
- **Keep the database backed up.** Use `npx wrangler d1 export pre-buy-check --remote --output backup.sql` regularly.

## Running tests

```bash
npm test
```
These tests run the real Worker code against a local SQLite database that behaves like D1. They do not run on Cloudflare itself, so the live site still needs the checks above.

## Known limits

- Live token data comes from the same providers as the Node version. Some checks have no data source and show N/A: bundlers, the first candle, smart-money wallets, past-coin comparison, and on EVM chains the insider, sniper and cluster checks.
- The scan results cache from the Node version is removed. Each scan calls the providers again.
- Refunds and chargebacks in Stripe do not remove uses automatically.
