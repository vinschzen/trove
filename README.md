# TROVE — live setup

Storefront + hidden `/admin` dashboard, hosted on **Vercel** (auto-deploys on every push to `main`) or Firebase Hosting, with Firebase Auth (Google, phone OTP, anonymous visitors), Firestore, Cloud Functions, **Midtrans Snap (sandbox)** and **Biteship (testing mode)**.

```
public/                 storefront (index.html) + js/live.js + js/firebase-config.js + img/
public/admin/           hidden admin dashboard (not linked anywhere, noindex, admin-only login)
functions/index.js      all server logic: invites, listings, Biteship, Midtrans, webhooks, order states
firestore.rules         who can read/write what (browsers can never change prices or order status)
scripts/seed.js         loads the 69-piece catalog, demo sellers and founding invite codes
scripts/set-admin.js    creates your /admin login
```

Until `public/js/firebase-config.js` is filled in, the storefront runs the offline demo and `/admin` shows sample data.

---

## 1. Accounts you need (all free to start)

| Service | What to get | Where |
|---|---|---|
| Firebase | A project on the **Blaze** (pay-as-you-go) plan — Cloud Functions require it | console.firebase.google.com |
| Midtrans | Sandbox **Server Key** (`SB-Mid-server-…`) and **Client Key** (`SB-Mid-client-…`) | dashboard.sandbox.midtrans.com → Settings → Access Keys |
| Biteship | Turn on **Mode Testing**, create a test API key (`biteship_test.…`) | dashboard.biteship.com → Integrations → API |
| Anthropic *(optional)* | API key for AI autofill on the listing form | console.anthropic.com |

## 2. Firebase project

1. Create the project → upgrade to Blaze.
2. **Build → Authentication → Sign-in method**: enable **Anonymous**, **Google**, **Phone**, **Email/Password** (email is only for your admin login).
   - Phone: under *Settings → SMS region policy* allow **Indonesia**. For testing, add fake numbers under *Phone numbers for testing* (e.g. `+62 812 0000 0001` → `123456`) so you don't pay for SMS.
3. **Build → Firestore Database** → create in **asia-southeast2 (Jakarta)**, production mode.
4. **Build → Storage** → get started (same region).
5. **Project settings → Your apps → Web app** → register → copy the config into `public/js/firebase-config.js`. Put your Midtrans **Client Key** in the same file.

## 3. Deploy

```bash
npm install -g firebase-tools
firebase login
cp .firebaserc.example .firebaserc        # put your project id in it
cp functions/.env.example functions/.env  # set SITE_URL to https://<project-id>.web.app and your origin postal code
cd functions && npm install && cd ..

firebase functions:secrets:set MIDTRANS_SERVER_KEY      # SB-Mid-server-...
firebase functions:secrets:set BITESHIP_API_KEY         # biteship_test....
firebase functions:secrets:set BITESHIP_WEBHOOK_TOKEN   # any long random string, e.g. from: openssl rand -hex 24
firebase functions:secrets:set ANTHROPIC_API_KEY        # optional — type "none" if you skip AI autofill

firebase deploy
```

Your site is now at `https://<project-id>.web.app`, admin at `https://<project-id>.web.app/admin`.


## 3b. Vercel (this repo auto-deploys)

Vercel serves `public/` (see `vercel.json`); Firebase runs the backend. Every push to `main` redeploys.

1. In `vercel.json`, replace `YOUR-PROJECT-ID` (two places) with your Firebase project id, so `/api/midtrans-notify` and `/api/biteship-webhook` reach the Cloud Functions.
2. Deploy only the backend to Firebase: `firebase deploy --only functions,firestore,storage`
3. Set `SITE_URL` in `functions/.env` to your Vercel URL (e.g. `https://trove.vercel.app`) and redeploy functions.
4. Firebase console → Authentication → Settings → **Authorized domains** → add your Vercel domain (and any custom domain), or Google/phone sign-in will be blocked there.
5. Use the Vercel URL in the webhook steps below (`https://<your-vercel-domain>/api/...`).

## 4. Seed data and your admin login

Firebase console → Project settings → **Service accounts** → *Generate new private key* → save it as `scripts/service-account.json` (never commit or share it).

```bash
cd scripts && npm install
export GOOGLE_APPLICATION_CREDENTIALS=./service-account.json
node seed.js                                   # prints 5 founding invite codes — keep them
node set-admin.js you@example.com 'a-long-password'
```

## 5. Connect the webhooks

- **Midtrans** (sandbox dashboard) → Settings → Payment → Notification URL:
  `https://<project-id>.web.app/api/midtrans-notify`
- **Biteship** (testing mode) → Integrations → Webhook → add:
  `https://<project-id>.web.app/api/biteship-webhook?token=<your BITESHIP_WEBHOOK_TOKEN>`
  with events `order.status`, `order.waybill_id`, `order.price`. Biteship pings the URL with an empty body when you save; the function answers 200.

> If a webhook says the URL fails, use the function's direct URL instead (Firebase console → Functions → `midtransNotify` / `biteshipWebhook` → URL).

## 6. Test the whole flow

1. Open the site in a private window. Browse a bit (that's your anonymous traffic).
2. **Sign in → Join with an invite code** → use a founding code → Google or a test phone number → pick a username. You get 3 invite codes of your own.
3. Buy a piece: enter an address with a real postal code → pick a courier (live Biteship test rates) → **Pay with Midtrans**. In the Snap popup choose QRIS or a virtual account and complete it in the **Midtrans sandbox simulator** (simulator.sandbox.midtrans.com). The order flips to *paid* within seconds.
4. The seeded pieces belong to demo sellers, so book the courier from **/admin → Orders & shipping → Book pickup**. (Items you list yourself get the *Book pickup* button in your own Orders page.)
5. In Biteship's order list, use the **Play Webhook** buttons to move the parcel to *picked* → *delivered*. TROVE marks it delivered.
6. As the buyer: **Confirm** (releases the payout) or **Request return**. Unconfirmed orders auto-release after 3 days.
7. Open **/admin** and look at the dashboard.

## What's live vs still demo

**Live:** anonymous + member tracking, invite-only signup (codes checked and used up on the server), Google/phone login, catalog from Firestore, listing with photo upload (and AI autofill if the key is set), Biteship rates and pickup booking, Midtrans Snap checkout with signature-checked notifications, order states, returns, auto-release, admin dashboard and admin actions.

**Still demo-side (in the browser only):** offers, auction bidding, chat, saved-search alerts, the seller *Analytics* tab on store pages, and the "heat" ranking on the Hottest strip. These need their own collections and functions; ask and they can be built next.

## Before real money

- Midtrans production keys need a verified business account; Biteship live mode needs Order API activation and a top-up.
- Holding buyer money until delivery may need a Bank Indonesia licence or a licensed partner (e.g. a marketplace/split-payment product). Get legal advice before switching `MIDTRANS_PRODUCTION=true`.
- Seller payouts are recorded as `payout.status = "due"` on released orders; pay them manually (or via a disbursement API) for now.
- Refunds are recorded in TROVE; send the money back from the Midtrans dashboard. Not every Indonesian payment method supports API refunds.

## Notes for analysts

- Every event lives in the `events` collection: `uid, anon, sid, type, lid, path, props, device, utm, ref, src, ts`. Server-written events (`registered`, `checkout_started`, `purchase`, `checkout_failed`, `shipment_booked`, `delivered`, `listing_created`) can't be faked from a browser.
- Anonymous visitors keep the same `uid` after they register (the anonymous session is upgraded), so pre-signup browsing joins up with their member history.
- `/admin → Data & export` has CSVs (raw events, per-user funnel, members, orders, listing performance, daily metrics) plus the event dictionary and metric definitions.
- Past ~100k events per range, install the **Stream Firestore to BigQuery** extension on `events` and analyse there.
- Tag your links: `https://<site>/?utm_source=instagram&utm_campaign=drop1` — the Acquisition tab picks it up.
