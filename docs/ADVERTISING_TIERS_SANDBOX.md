# Three-tier advertising checkout prototype

This change is for isolated sandbox verification, not a staging deployment or live sales activation. The existing production site, Supabase schema, Stripe accounts, and UI theme do not change. This branch prototypes homepage rotation, sponsor labels and tier-specific reporting. The code rejects live-mode three-tier sales until the entitlements are checked in staging and the release is approved. Existing cancellation and webhook handling remain available with sales disabled.

Set the distinct, active recurring Stripe test prices only in the sandbox Edge Functions environment using these keys:

| Variable | Expected amount |
| --- | --- |
| `STRIPE_ADVERTISING_BRONZE_PRICE_ID` | 19.99 USD/month |
| `STRIPE_ADVERTISING_SILVER_PRICE_ID` | 49.99 USD/month |
| `STRIPE_ADVERTISING_GOLD_PRICE_ID` | 99.99 USD/month |

Keep `ADVERTISING_ENABLED` disabled until the exact Stripe catalog, configured cancellation portal and staging host are verified. One missing or duplicate mapping fails closed for new sales. Do not overwrite a legacy single-plan Price ID that an existing subscription still needs for webhook reconciliation. Each new subscription is bound to the selected tier and price by the server; the browser sends the tier name, not the Price ID. The sandbox UI does not configure any scheduled month-13 price increase.

Before hosted sign-off: ordinary Checkout for all three tiers, retry the same open session, verify a renewal invoice and paid-through sync, and use the designated portal to cancel at period end with new sales off. Use only disposable test fixtures and follow the cleanup procedure in ADVERTISING_SETUP.md. Hosted results are separate from the simulated tests.

## Homepage rotation and report prototype

The existing homepage placement now uses server-selected priority in mixed eligible inventory: Bronze standard, Silver increased rotation and a Featured sponsor label, and Gold highest priority plus a Premium sponsor label. The relative selection weights are internal for sandbox checks, not an impression guarantee. The badge on the public ad is separate from the free Founding Business Partner badge and directory listing. This change does not implement promoted positions in the business directory; if the featured-listing benefit is intended to include that directory, verify it before live sales.

The new additive migration must precede deployment of these sandbox functions. A freshly verified Stripe event records its tier; existing subscriptions and historical metrics are not assigned a guessed tier. Bronze sees 30-day totals, and Silver and Gold retain the detailed UTC daily counts. Existing impression visibility, signed-click and dedupe rules are unchanged. This prototype introduces no placement-level, historical impression or conversion guarantees and does not enable live sales.
