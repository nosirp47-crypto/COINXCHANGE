# COINXCHANGE staging deployment

## Cloudflare Pages

Use the existing separate project `coinxchange-staging` under **Workers & Pages**.
Confirm its project URL is `https://coinxchange-staging.pages.dev` before updating it.

| Pages field | Value |
| --- | --- |
| Git repository | `nosirp47-crypto/COINXCHANGE` |
| Branch for the base URL of the staging project | `dev/staging-launch-readiness-20261204` |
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
from the development branch with the public key above, after
`npm run check:staging -- --require-clean`. Verify the deployed
`/build-info.json` reports the approved SHA, `sourceDirty: false`, and the staging
project reference. Verify `/account-config.js` points to that same project.

## Supabase and Stripe test environment

Supabase staging has migration `20261204051045_monthly_advertising` and active
version 1 of `advertising-billing`, `advertising-events`, and
`advertising-webhook`. Keep the existing photo and email settings. In staging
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

After frontend deployment and configuration, verify an emailed reset code in a
second browser with separate storage. Verify photo bytes on a second device
and photo/account isolation with a second account. With disposable test
campaigns approved by the founder, complete Checkout at each price and verify
webhook entitlement, duplicate checkout, renewal, payment failure, and
period-end cancellation. Live tier sales remain disabled. Confirm the exact
approved staging build and preserve the earlier Bronze test subscription.


## Homepage rotation and report prototype

The existing homepage placement now uses server-selected priority in mixed eligible inventory: Bronze standard, Silver increased rotation and a Featured sponsor label, and Gold highest priority plus a Premium sponsor label. The relative selection weights are internal for sandbox checks, not an impression guarantee. The badge on the public ad is separate from the free Founding Business Partner badge and directory listing. This change does not implement promoted positions in the business directory; if the featured-listing benefit is intended to include that directory, verify it before live sales.

The additive migration `20261204064106_advertising_tier_benefits` must precede deployment of these sandbox functions. Do not reapply the earlier advertising baseline on the staging project. A freshly verified Stripe event records its tier; existing subscriptions and historical metrics are not assigned a guessed tier. Bronze sees 30-day totals, and Silver and Gold retain the detailed UTC daily counts. Existing impression visibility, signed-click and dedupe rules are unchanged. This prototype introduces no placement-level, historical impression or conversion guarantees and does not enable live sales.
