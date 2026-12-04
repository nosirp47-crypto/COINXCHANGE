# COINXCHANGE staging deployment

## Cloudflare Pages

Use the existing separate project `coinxchange-staging` under **Workers & Pages**.
Confirm its project URL is `https://coinxchange-staging.pages.dev` before updating it.

| Pages field | Value |
| --- | --- |
| Git repository | `nosirp47-crypto/COINXCHANGE` |
| Branch for the base URL of the staging project | `dev/combined-staging-20261204` |
| Framework preset | None |
| Root directory | Repository root (leave the field blank if it defaults to the root) |
| Build command | `npm ci && npm run build:staging` |
| Build output directory | `dist/staging` |
| Build environment variable | `NODE_VERSION=24` |
| Build environment variable | `COINXCHANGE_STAGING_PUBLISHABLE_KEY` from Supabase staging project `uyccxknjcugtvgoiukoh`, **Settings → API Keys → Publishable key** |

Cloudflare calls the base URL's environment **Production** even for this
separate staging project. Set the variables there. If branch selection triggers
a build, configure the build and variables first. The source commit contains
`[CF-Pages-Skip]` to prevent an automatic publish before configuration review.
Trigger a staging deployment explicitly after the settings are in place. If
this project uses Direct Upload, upload the contents of `dist/staging` built
from the exact approved commit on the combined branch with the public key above, after
`npm run check:staging -- --require-clean`. Verify the deployed
`/build-info.json` reports the approved SHA, `sourceDirty: false`, and the staging
project reference. Verify `/account-config.js` points to that same project and the files match the manifest. A green run or manifest for the earlier Community branch does not validate the combined branch.

## Supabase and Stripe test environment

Confirm staging already has `20261204051045_monthly_advertising` and inspect the active
versions of `advertising-billing`, `advertising-events`, and `advertising-webhook` before rollout.
Keep the existing photo and email settings. In staging
Auth, verify the existing recovery template renders the eight-digit code and
the staging site and redirect URLs match the
[recovery setup](CLOUDFLARE_EMAIL_SETUP.md).

Set the following under the staging Supabase project's **Edge Functions →
Secrets**. Use distinct active Stripe USD Prices with licensed usage, quantity
one and a recurring interval of one month.

| Supabase variable | Value |
| --- | --- |
| `ADVERTISING_SITE_URL` | `https://coinxchange-staging.pages.dev` |
| `ADVERTISING_ALLOWED_ORIGINS` | Leave unset. Hosted staging allows only its exact origin. |
| `ADVERTISING_ENABLED` | `false` during configuration. Set `true` for the configured Stripe test acceptance run. |
| `ADVERTISING_EVENT_SECRET` | Independently generated secret, minimum 32 characters |
| `STRIPE_SECRET_KEY` | Stripe test secret or restricted test key with the permissions in the [billing guide](ADVERTISING_SETUP.md) |
| `STRIPE_ADVERTISING_BRONZE_PRICE_ID` | Stripe test Price for USD 19.99/month |
| `STRIPE_ADVERTISING_SILVER_PRICE_ID` | Stripe test Price for USD 49.99/month |
| `STRIPE_ADVERTISING_GOLD_PRICE_ID` | Stripe test Price for USD 99.99/month |
| `STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID` | Active test portal configuration, cancel at period end, subscription updates disabled |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the test endpoint below |

Register the Stripe test webhook at
`https://uyccxknjcugtvgoiukoh.supabase.co/functions/v1/advertising-webhook`
with API version `2025-03-31.basil` and the events in the
[billing guide](ADVERTISING_SETUP.md). Enter confidential values directly in
Supabase. Cloudflare Pages needs only the public browser key and Node version
above. Provision founder review using the verified staging Auth UUID in the
existing allowlist. The earlier hosted smoke test reported founder access; do not re-provision it without verifying a change.

After deployment, use two independent disposable ordinary members, one per
browser context and Stripe sandbox customer, once hosted fixture creation is
authorized. Server-side Auth admin creation with email confirmation is an
option but does not test email delivery. Verify Community posts, replies,
likes, owner-only deletion, signed-out denial, founder denial and private photo
isolation. The earlier recovery and second-device photo smoke passed on the
previous build; regressions on the combined build can use controlled test inboxes.

With approved disposable campaigns, verify Silver and Gold Checkout, webhook
entitlement, duplicate rejection and the detailed reports. For eligible
disposable sandbox customers, use Stripe Billing simulations for renewal and
failed payment, checking the Stripe invoice and reconciled entitlement. Confirm
eligibility first: finishing a simulation can delete its associated sandbox
objects. Preserve the existing Bronze subscription and its scheduled cancellation;
do not simulate or cancel it early. Unclassified existing subscriptions keep
standard rotation. Bronze totals-only reporting needs an independent fixture
or a fresh matching event; replaying a recorded webhook cannot populate the
tier. Verify period-end cancellation remains available with sales disabled.
Live tier sales remain disabled.

## Homepage rotation and report prototype

The existing homepage placement now uses server-selected priority in mixed eligible inventory: Bronze standard, Silver increased rotation and a Featured sponsor label, and Gold highest priority plus a Premium sponsor label. The relative selection weights are internal for sandbox checks, not an impression guarantee. The badge on the public ad is separate from the free Founding Business Partner badge and directory listing. This change does not implement promoted positions in the business directory; if the featured-listing benefit is intended to include that directory, verify it before live sales.

The additive migration `20261204064106_advertising_tier_benefits` must precede deployment of these sandbox functions. Do not reapply the earlier advertising baseline on the staging project. A freshly verified Stripe event records its tier; existing subscriptions and historical metrics are not assigned a guessed tier. Bronze sees 30-day totals, and Silver and Gold retain the detailed UTC daily counts. Existing impression visibility, signed-click and dedupe rules are unchanged. This prototype introduces no placement-level, historical impression or conversion guarantees and does not enable live sales.
