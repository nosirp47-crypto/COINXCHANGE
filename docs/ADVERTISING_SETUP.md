# Monthly advertising: setup and release guide

See [Staging deployment](ADVERTISING_TIERS_SANDBOX.md) for the approved test
catalog, applied migration, and Cloudflare settings. This guide covers the
shared billing and operational behavior.

## 1. Current status and product rules

The branch implements a member advertising form, founder review, Stripe Checkout
and subscription management, signed payment reconciliation, a sponsored text
placement, and an advertiser metrics panel. Advertising sales and public serving
remain disabled until the required configuration is supplied and
`ADVERTISING_ENABLED` is exactly `true`. The staging catalog uses the three approved USD monthly amounts. See the
[staging catalog](ADVERTISING_TIERS_SANDBOX.md) for the required Stripe Price mappings.

Each confirmed member account can have one text advertisement:

| Field | Accepted value |
| --- | --- |
| Business name | 1–80 characters |
| Headline | 1–100 characters |
| Body | 1–240 characters |
| Destination | HTTPS URL, at most 2,048 characters, without embedded credentials |

The advertisement must be approved before a member can start a subscription.
An actual creative change increments `creative_revision`, clears the previous
review, and returns it to `pending`. Saving identical content preserves approval.
A founder approval includes the revision that was reviewed; an intervening edit
causes the review to fail so the founder must reload and inspect the new content.

Public display requires all of the following at the time the database selects
the advertisement: an approved creative, an unpaused campaign, a confirmed and
nonanonymous owner who has not been deleted, the current subscription in
`active` status, and `paid_through` later than the current time. The candidate
query randomizes eligible campaigns before returning at most 20, and the Edge
Function chooses one of those candidates. This limit bounds a response; it does
not limit the product to 20 advertisers or guarantee an advertiser a particular
share of impressions.

**Pause controls display. Manage subscription controls billing.** Pausing an ad,
editing it into pending review, or disabling advertising globally does not cancel
an existing Stripe subscription. The dedicated billing portal schedules
cancellation at the end of the billing period. An otherwise eligible ad can
continue appearing through its paid period while cancellation is scheduled.
Publish this behavior and the selected monthly fee clearly before taking payment.

Implementation references:
[payment rules](../supabase/functions/_shared/advertising-core.js),
[request handlers](../supabase/functions/_shared/advertising-handlers.js),
[database migration](../supabase/migrations/20261204051045_monthly_advertising.sql),
and [member and public UI](../coinxchange/advertising.js).

## 2. Configuration and secret placement

Set the following server configuration in the **same Supabase project** where
the advertising migration and three Edge Functions are installed. Enter private
values through Supabase's secret management interface or an approved local
secret workflow. Keep secret files outside the repository and build output.

| Variable | Required value and purpose |
| --- | --- |
| `ADVERTISING_ENABLED` | Leave unset or `false` during setup. Set to the literal `true` only for the approved test or live environment after its gates pass. |
| `ADVERTISING_SITE_URL` | Exact HTTPS site origin, such as `https://coinxchange-staging.pages.dev`. No path other than `/`, query, fragment, or credentials. Used for Checkout and portal return URLs. |
| `ADVERTISING_ALLOWED_ORIGINS` | Optional comma-separated exact HTTPS origins for additional owned deployments. The site origin is always included. No wildcard or blanket allowance for Pages domains. |
| `ADVERTISING_EVENT_SECRET` | Private, independently generated random secret of at least 32 characters for signing short-lived ad events. |
| `STRIPE_SECRET_KEY` | Private Stripe test or live secret/restricted key for the corresponding environment. It must permit the customer, price, subscription, Checkout, invoice expansion, and billing portal operations used by the handlers. |
| `STRIPE_ADVERTISING_PRICE_ID` | Legacy single-plan Price ID, if an existing subscription requires reconciliation. The staging catalog uses the three tier-specific variables. |
| `STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID` | Actual `bpc_…` identifier for the dedicated cancellation configuration described below. |
| `STRIPE_WEBHOOK_SECRET` | Actual `whsec_…` signing secret for this project's Stripe webhook endpoint. A secret from a different endpoint or environment is not interchangeable. |
| `SUPABASE_URL` | This project's HTTPS Supabase origin. Usually supplied by the Edge Functions environment; verify it identifies the intended project. |
| `SUPABASE_SERVICE_ROLE_KEY` | This project's server-only service role key, used for guarded billing and event RPCs. Never include it in browser code or Pages variables. |
| `SUPABASE_ANON_KEY` | Optional server-side Auth API key. The runtime uses it for `GET /auth/v1/user` when present, otherwise the service role key; the user's bearer token remains the identity being verified. |

The separate **Cloudflare staging build variable**
`COINXCHANGE_STAGING_PUBLISHABLE_KEY` is the public Supabase browser key consumed
by `scripts/build-staging.mjs`. It is not a Stripe secret, SMTP password, or
service role key. The current staging builder is deliberately fixed to project
`uyccxknjcugtvgoiukoh`; its public-settings probe checks that the supplied key
matches that project. It does not configure advertising secrets or test SMTP.

The feature flag requires all mandatory configuration to validate before it can
enable sales and serving. The plan endpoint also retrieves and validates the
actual Stripe price and portal configuration. A failed validation leaves new
subscriptions unavailable. The browser displays the server-returned amount and
currency; it cannot select a different price, quantity, or payment status.

Keep the portal, webhook, Supabase, and Stripe credentials available when turning
new advertising sales off. The portal handler permits subscription management
with `ADVERTISING_ENABLED=false`, and the webhook continues reconciling billing.
Removing those credentials would obstruct cancellation or reconciliation.

## 3. Stripe configuration

### Price and portal

In Stripe test mode, use the three approved USD amounts in the staging guide.
Each active recurring Price must meet these conditions:

- One licensed unit, quantity `1`, using `per_unit` billing.
- A monthly interval with `interval_count=1`.
- A positive integer `unit_amount` in the currency's minor unit.
- One of the implemented two-decimal currencies: `usd`, `cad`, `eur`, `gbp`,
  `aud`, `nzd`, or `chf`.

The implementation does not accept annual, metered, tiered, free, or multi-item
plans. Checkout is configured for card payment. Test and live objects and keys
must belong to their matching Stripe mode; mixed-mode provider objects are
rejected. Do not substitute an existing unrelated price merely to enable the UI.

Create a **dedicated active billing portal configuration** with subscription
cancellation enabled in `at_period_end` mode and subscription updates disabled.
This prevents the portal from switching to unreviewed prices or quantities.
Configure any desired payment-method update and invoice-history features in that
dedicated configuration and verify the resulting portal in test mode. Those
optional features are not established merely by passing the cancellation check.

### API version and webhook endpoint

Outbound Stripe requests set `Stripe-Version: 2025-03-31.basil`. Configure the
webhook endpoint to use **the same `2025-03-31.basil` event version**. The invoice
handler expects Basil's `parent.subscription_details.subscription` relationship
and the corresponding invoice line and subscription item fields.

The endpoint URL is:

```text
https://<confirmed-project-ref>.supabase.co/functions/v1/advertising-webhook
```

Subscribe this endpoint to the supported event types:

```text
customer.subscription.created
customer.subscription.updated
customer.subscription.deleted
invoice.paid
invoice.payment_failed
invoice.payment_succeeded
checkout.session.completed
checkout.session.async_payment_succeeded
checkout.session.async_payment_failed
```

The handler verifies the signature over the raw body with a five-minute timestamp
tolerance, checks the event mode, and then reads current Stripe subscription and
customer state. Checkout and webhook reconciliation share a 60-second owner
lease. The webhook refetches the subscription after obtaining that lease to
avoid applying an earlier snapshot over a newer one. A busy lease or provider or
database failure returns a retryable error; investigate persistent delivery
failures in the provider dashboard.

**A success return URL does not authorize display.** The server needs a verified
signed webhook, a validated current subscription for this owner and campaign,
and a paid invoice covering the configured subscription item and price before
it can establish paid eligibility. `active` alone is insufficient. Trials,
incomplete payments, past-due, unpaid, and paused states do not qualify. A price
or quantity mismatch and paused collection also prevent eligibility.

Event IDs are deduplicated atomically with the database update. Older events
cannot replace newer state, a canceled subscription cannot reactivate under the
same identifier, and a superseded subscription cannot retake the current slot.
Unexpected replacement while a current subscription is nonterminal fails for
retry instead of consuming the event. Browser requests have no grant to write
these payment records.

## 4. Install and validate in staging

Use the separate staging Supabase project and the existing staging Pages site.
This section is an operator procedure to perform after access and authorization
are established; none of these hosted actions is implied by the source changes.

1. **Confirm the target and migration history.** The repository's account
   baseline is `20261122000100_accounts_and_private_data.sql`. The advertising
   migration also depends on the existing private account and founder setup,
   including `20261128073948_private_coin_photos.sql` and
   `20261128074147_founder_signup_counts.sql`. As recorded in
   [Phase 3 launch readiness](PHASE3_LAUNCH_READINESS.md), the inspected staging
   database already had baseline tables without the baseline version in its
   migration history. Compare actual schema and policies before reconciling that
   history. Do not blindly run `supabase db push`, reset the database, or mark an
   unchecked baseline as applied.
2. **Apply the reviewed additive migration once.** Use the approved staging
   migration workflow for
   `20261204051045_monthly_advertising.sql` after resolving the history check.
   Verify its private tables, triggers, public wrappers, function grants, and
   RLS protections. Keep `coinxchange_private` outside exposed Data API schemas.
   No permissive client table policy is required: the guarded RPCs are the
   intended access path.
3. **Provision the founder by verified Auth UUID.** A trusted administrator must
   verify the actual founder account and provision it in the existing
   `coinxchange_private.founder_members` allowlist. The account must be confirmed,
   nonanonymous, and not deleted. Email text, display names, user metadata, and
   frontend flags never grant founder review authority. Verify an ordinary
   member cannot use the founder review RPCs.
4. **Deploy all three Edge Functions to that same project.** Review
   [supabase/config.toml](../supabase/config.toml), then use the installed Supabase
   CLI with the confirmed project reference:

   ```sh
   supabase functions deploy advertising-billing --project-ref <confirmed-staging-project-ref>
   supabase functions deploy advertising-webhook --project-ref <confirmed-staging-project-ref>
   supabase functions deploy advertising-events --project-ref <confirmed-staging-project-ref>
   ```

   The configuration deliberately sets gateway `verify_jwt=false`. Authentication
   is enforced inside the handlers: billing actions validate the member token
   with Supabase Auth; webhook requests need a valid Stripe signature; event
   recording needs a signed ad token. Public plan and ad selection are intended
   public operations. Do not remove the application checks or treat the gateway
   setting as permission for anonymous billing writes.
5. **Install staging server secrets and Stripe test objects.** Configure the
   exact variables in section 2, initially keeping advertising disabled. Create
   the test webhook endpoint for the deployed function, install its signing
   secret privately, and validate the dedicated test price and portal. Do not
   put these values into `account-config.js`, frontend source, Pages build
   output, screenshots, issue comments, or this guide.
6. **Build and deploy the approved staging frontend.** Set its public staging
   key, run `npm ci && npm run build:staging`, and use `dist/staging` as the Pages
   output directory with the repository as the root. Run `npm run check:staging`
   on the generated artifact and verify its build provenance after deployment.
   Confirm the precise staging Auth redirect URLs and the advertising origin
   allowlist. The staging builder is not a production release builder.
7. **Enable test-mode advertising only after the setup is coherent.** Set
   `ADVERTISING_ENABLED=true` for staging, reload the frontend, and complete the
   hosted acceptance checks below with authorized test accounts and Stripe test
   payments. Record the project, commit, function versions, test price and mode,
   and results without recording credentials or payment card data.

### Local verification

The source includes local core and handler tests, mocked provider-runtime tests,
PGlite database tests, and Playwright UI tests. Run the complete relevant suites
from this branch and retain their actual results:

```sh
npm run test:advertising
npx playwright test tests/advertising.spec.js
npm run test:accounts
npm run test:database
npm run test:founder
```

The database tests cover owner isolation, verified-account checks, founder
authorization, stale creative reviews, unpaid/unapproved eligibility, restricted
service RPCs, event deduplication and ordering, subscription replacement, and
account deletion protection. Provider calls in local tests are simulated. These
tests cannot prove real Stripe delivery, Supabase permissions in the hosted
project, browser-to-function routing, or SMTP delivery.

### Hosted acceptance gates

| Scenario | Required observation |
| --- | --- |
| Account access | A real authorized staging member can confirm signup, sign in, and recover access. |
| Isolation | A second member cannot view or mutate another advertiser's private campaign, billing context, or metrics. |
| Review | A verified allowlisted founder can review the actual creative; approval using a stale revision fails. |
| New payment | One approved campaign opens the intended monthly test price and quantity; a completed test payment is reconciled by a verified webhook. |
| Duplicate prevention | Repeated or concurrent checkout requests resume a valid open session or refuse a second subscription. |
| Serving | Only approved, unpaused, currently paid ads appear; pending, rejected, unpaid, expired, and paused ads do not. |
| Renewal and failure | Paid renewal advances the paid period; payment failure and relevant nonactive states stop eligibility. |
| Cancellation | The dedicated portal schedules period-end cancellation and does not offer subscription updates; new sales being disabled does not prevent management. |
| Reconciliation | Duplicate, delayed, replayed, and invalid-signature webhook cases produce the intended safe result without inventing payment status. |
| Metrics | A visible test ad and followed signed link update the correct UTC daily totals once per nonce and event type. |
| Lifecycle | Hard and soft account deletion remain blocked for an account with a private advertising customer link until controlled operator cleanup. |

## 5. Metrics and privacy

The advertiser dashboard reports **impressions, clicks, and click-through rate
(CTR)** over the current UTC calendar day and the previous 29 UTC days. Daily
rows include zero-activity dates. CTR is `clicks / impressions × 100`; when there
are no impressions the UI displays a dash. These are approximate engagement
counts, not billable usage or a promise of delivery.

The browser attempts an impression when at least half the ad is continuously
visible for one second in a foreground tab. If the visibility API is unavailable
or the request fails, an impression may be missed. A click is recorded through
the signed redirect endpoint. Network failures, blockers, bots, reloading, and
clicks before an impression request finishes can affect the counts. A click can
exist without a recorded impression, so CTR is not a unique-visitor measure and
can exceed 100 percent in a small sample.

Each rendered ad receives a random nonce and HMAC-signed token valid for
**10 minutes**. The signed payload binds the campaign, nonce, validity period,
and HTTPS destination. The database deduplicates each campaign/nonce/event-kind
combination atomically, allowing at most one impression and one click for that
token while the campaign is still eligible. Refresh the page if an old signed
link has expired. Rotating `ADVERTISING_EVENT_SECRET` invalidates outstanding
tokens, so coordinate a rotation with a page refresh and verify new requests.

The advertising event tables do not store IP addresses, user agents, referrers,
cookies, or a persistent visitor identifier. The client event requests omit
credentials, and outbound ad links use sponsored/noopener/noreferrer behavior.
This is not a claim that Stripe, authentication, or hosting infrastructure has
no separate personal data or operational logs. Review provider retention and
access controls separately.

Nonce records are retained for at least a day and older records are cleaned up
opportunistically when that campaign records a later event. Daily aggregates
are not automatically erased after 30 days; 30 days is the dashboard window,
not a complete retention policy. There are no unique-visitor, conversion,
attributed-revenue, or independently verified fraud metrics in this release.

## 6. Operating procedures and limits

### Billing history and provider failures

Before opening a new Checkout session, the handler completely paginates up to
five pages of 100 records for both the customer's subscriptions and Checkout
session history. If either history still has more records after 500, checkout
fails closed for operator review. It never treats a truncated list as proof
that no subscription exists. Operators must examine the full Stripe history,
resolve open payments and active subscriptions, and choose a reviewed archival
or application change if needed. Do not raise the cap or clear database links
just to bypass this protection.

All nonterminal subscriptions block creation of another subscription, including
`active`, `trialing`, `incomplete`, `past_due`, `unpaid`, and `paused`. Only
`canceled` and `incomplete_expired` permit a new subscription; a matching open
Checkout session may safely resume its own incomplete payment. If Stripe has
already canceled a subscription but the database still has a nonterminal state,
allow the cancellation webhook to reconcile before trying a new subscription.

The runtime gives provider calls a shared 45-second handler budget and at most
10 seconds per call, including response-body reading. Provider error bodies and
secrets are not returned to clients. Troubleshoot persistent failures using
restricted provider dashboards and safe identifiers. An active invoice with
unread extra lines is also rejected for review rather than granting ambiguous
paid entitlement.

### Refunds, disputes, and plan changes

Refund and dispute events are not implemented in the supported webhook list.
Operators must manage them in Stripe under the agreed business policy and
explicitly pause display, terminate billing, or reconcile entitlement as
appropriate. A refund alone must not be assumed to cancel a subscription or
remove display eligibility. This release does not automate refunds, disputes,
proration, plan switching, or tax-policy decisions. Review those business
requirements before accepting live charges.

Changing the configured price is a migration of the billing product, not just
editing a label. Existing subscriptions on a different price no longer satisfy
the validator. Plan how existing advertisers will be handled before changing
the price or portal configuration.

### Advertiser account deletion

The migration blocks both hard deletion from `auth.users` and soft deletion via
`deleted_at` **whenever an `ad_customers` row exists for the owner**. This includes
a row with no customer ID or subscription yet, an abandoned checkout, and a row
whose 60-second lease has expired or been released. An open Stripe Checkout
session can remain payable after that lease, so absence of an active database
subscription is not sufficient evidence that deletion is safe. Nonterminal
subscriptions also have a separate protective check.

The user-facing exception asks an operator to expire open Checkout sessions and
confirm subscriptions have ended. There is deliberately no client RPC that
removes this guard or deletes the private billing link. Perform cleanup as a
controlled privileged operation:

1. Verify the member, private billing link, Stripe customer, mode, and complete
   subscription/session history. Preserve the required billing audit records.
2. Prevent new Checkout creation during cleanup. Conservatively disable new
   advertising sales while keeping billing management and webhook credentials
   available; pause the affected creative as appropriate.
3. Expire every open Checkout session for that customer, including any records
   beyond the application's pagination cap. Resolve incomplete payments and
   terminate nonterminal subscriptions under the authorized cancellation policy.
   A subscription scheduled to cancel at period end is still nonterminal until
   it actually ends; deletion must wait or use an explicitly authorized earlier
   termination.
4. Reconcile outstanding webhook deliveries and verify Stripe and private
   database state agree. Confirm that no still-payable session or nonterminal
   subscription remains. Do not fabricate a paid or canceled state in the
   database to skip this check.
5. With concurrent checkout prevented, an authorized operator can remove the
   private billing link through a reviewed privileged database operation. Review
   the foreign-key cascade effects and retain billing records as required before
   doing so; deletion of this link cascades associated private subscription
   records. Then retry the requested Auth deletion and verify the intended
   private-data cleanup.

Keep reconciliation working if email verification is revoked: service webhook
leases and synchronization remain available for an existing owner. Member portal
access still requires a confirmed account; provide operator assistance for
cancellation when that access is unavailable. Do not disable the database guard
or broaden RLS as an account-deletion workaround. External Stripe customer and
financial records require their own retention and cleanup procedure.

## 7. SMTP and the existing signup blocker

The observed Supabase SMTP `535` failure is a separate credential problem.
Advertising source changes cannot repair it. Replace the Cloudflare Email
Sending credential privately in the staging project's Supabase custom SMTP
password field, using a token for the correct Cloudflare account with
`Email Sending: Edit`. A token previously exposed in a screenshot should be
replaced; never copy it into this repository, the frontend, or a support message.

The configured transport is `smtp.mx.cloudflare.net`, port `465` with implicit
TLS, username `api_token`, and an approved sender on the verified domain. Confirm
the actual sender and current sending entitlement in the existing account.
Follow [Cloudflare email setup](CLOUDFLARE_EMAIL_SETUP.md) for the exact Auth
return URLs and prepared confirmation/recovery templates. Saving SMTP settings
does not prove that authentication or delivery succeeds. Complete real signup,
confirmation, and cross-device recovery tests before enabling paid advertisers.

## 8. Live-release checklist

Keep live sales disabled until all of these decisions and observations are
recorded:

- The owner has chosen and approved the exact monthly fee and supported
  currency, the displayed subscription terms, cancellation behavior, refund
  policy, and any required tax handling.
- The local suites and deployed staging acceptance checks pass for the exact
  reviewed commit, migration, functions, and frontend artifact.
- Real member email confirmation, sign-in, and account recovery work. Founder
  authorization and member isolation have been verified against the hosted
  database rather than only mocked tests.
- The intended live project and domain are identified, their migration history
  and private schema are reviewed, and the correct public frontend configuration
  is prepared. The staging builder's fixed project is not reused as a live
  configuration by accident.
- Dedicated live Stripe price, portal configuration, API key, and version-pinned
  webhook endpoint are installed privately in the live environment. Their
  amount, currency, quantity, mode, cancellation controls, and paid-entitlement
  behavior have been inspected. Test-mode success is not a successful live
  charge.
- An operator can monitor failed webhook deliveries, assist cancellation,
  handle refunds/disputes and history-cap failures, and execute the guarded
  account-deletion procedure. Data retention responsibilities are documented.
- The owner has approved the actual production change. Only then enable live
  sales and conduct any specifically authorized live transaction validation.
  Record actual outcomes and resolve failures before calling the service ready.

Turning `ADVERTISING_ENABLED` back to `false` stops new sales, serving, and event
counting while retaining subscription-management and webhook capability. It
does not end existing charges; any shutdown plan must separately address active
subscriptions and communicate the applicable cancellation process.
