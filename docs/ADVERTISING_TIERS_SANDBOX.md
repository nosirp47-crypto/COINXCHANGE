# Three-tier advertising checkout prototype

This change is for isolated sandbox verification, not a staging deployment or live sales activation. The existing production site, Supabase schema, Stripe accounts, and UI theme do not change. This branch does not implement the advertised differences in placement, rotation or reporting; the code rejects live-mode three-tier sales until those entitlements are implemented and reviewed. Existing cancellation and webhook handling remain available with sales disabled.

Set the distinct, active recurring Stripe test prices only in the sandbox Edge Functions environment using these keys:

| Variable | Expected amount |
| --- | --- |
| `STRIPE_ADVERTISING_BRONZE_PRICE_ID` | 19.99 USD/month |
| `STRIPE_ADVERTISING_SILVER_PRICE_ID` | 49.99 USD/month |
| `STRIPE_ADVERTISING_GOLD_PRICE_ID` | 99.99 USD/month |

Keep `ADVERTISING_ENABLED` disabled until the exact Stripe catalog, configured cancellation portal and staging host are verified. One missing or duplicate mapping fails closed for new sales. Do not overwrite a legacy single-plan Price ID that an existing subscription still needs for webhook reconciliation. Each new subscription is bound to the selected tier and price by the server; the browser sends the tier name, not the Price ID. The sandbox UI does not configure any scheduled month-13 price increase.

Before hosted sign-off: ordinary Checkout for all three tiers, retry the same open session, verify a renewal invoice and paid-through sync, and use the designated portal to cancel at period end with new sales off. Use only disposable test fixtures and follow the cleanup procedure in ADVERTISING_SETUP.md. Hosted results are separate from the simulated tests.
