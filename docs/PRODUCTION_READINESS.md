# COINXCHANGE production readiness

The staging site uses its dedicated Cloudflare Pages project and Supabase
project `uyccxknjcugtvgoiukoh`. Keep both separate from the production site,
database, and Stripe account until the owner approves launch.

## Shared Community

Signed-in members can use the existing Community section to publish, reply,
like, and remove their own contributions. Guests retain the existing local
demonstration. Existing local posts stay on the device. The member feed loads
the latest 30 threads, and each opened thread loads its latest 50 replies.
Members refresh to load activity from another device. Shared text renders
literally. The feed shows generic member labels and does not display emails or
another member's private profile.

The source includes the exact foundation SQL recorded in staging at
`20261201004720`. Staging already has this migration. Reconcile production
migration history against its actual schema before applying any migration,
especially the existing account baseline. Avoid resetting the database.
Verify a post, reply, and like with two separate confirmed staging accounts
before release. Confirm the owner has an abuse handling and moderation process
before opening Shared Community to production users.

## Google AdSense preparation

Keep the custom advertising subscriptions and Google AdSense independent.
This release leaves Google's tag and `ads.txt` absent until the owner verifies
the AdSense site and explicitly approves placement on production.

1. In AdSense **Sites**, verify the intended production domain
   `mycoinxchange.com` and review the site's current approval status.
2. Retrieve the owner-issued publisher ID and the exact seller record displayed
   by AdSense. Publish the approved record at the root `/ads.txt` and verify an
   HTTP 200 response, plain text, and matching publisher ID. Use Google's
   approved ownership method for the production domain.
3. Review AdSense's content and placement rules for the intended public pages.
   Confirm required privacy disclosures and consent settings for the regions
   served, including any applicable Google-certified CMP requirement. Keep
   sign-in, recovery, private collections and founder surfaces out of the
   initial placement scope. Review user-generated content before monetizing it.
4. After approval, place Google code only on the agreed public surfaces.
   Validate consent, desktop/mobile layout, and production-domain status.
   Keep staging free of the live publisher tag and do not click live ads for tests.

References: [Connect your site](https://support.google.com/adsense/answer/7584263),
[ads.txt guide](https://support.google.com/adsense/answer/7532444),
[AdSense program policies](https://support.google.com/adsense/answer/48182),
and [Google-certified CMP requirements](https://support.google.com/adsense/answer/13554116).

## Release requirements

- Confirm the production domain, current production revision, Supabase schema
  and migration history, auth URLs, SMTP configuration, and private photo grants.
  Verify a recoverable backup and confirm the rollback procedure.
- Complete Silver and Gold sandbox subscriptions on separate approved test
  accounts. Verify renewal and payment failure against Stripe and verify test
  fixtures can be cleaned up without touching member collection data.
- Bronze staging verified the $19.99 test checkout, activation, period-end
  cancellation, sponsored display, and one view plus one click. Staging pricing
  was visible for all three tiers.
- Three-tier live checkout remains disabled. The integrated candidate adds
  relative homepage rotation, sponsor labels and tier-specific reporting.
  Verify the candidate and approved Stripe catalog copy on staging before
  enabling live sales. A promoted position in the separate business directory
  is not implemented by the featured sponsor label.
- Owner approval is required for production merge, publication, migration,
  live Stripe configuration and AdSense activation. Keep credentials private.
