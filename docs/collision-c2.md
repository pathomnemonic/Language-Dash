# C2: Dx Dash (public) and Language Dash (language_dash) are two stack copies

Settled design (panel, Option A): keep both physical stacks; make a cross-write loud. Nothing here moves data. Status: Language Dash side prepared, not applied to the live project.

## What changed in this repo

- `supabase/functions/_shared/billing.js` now has `APP_SCHEMA = 'language_dash'`, `KNOWN_SCHEMAS`, and `pinnedClient(createClient, url, key, schema, options)`. It throws when the schema is missing, unknown, or the other app's. It never falls back to a default. This file is meant to differ from Dx Dash's copy.
- All four functions (`ld-pro-checkout`, `ld-stripe-webhook`, `ld-iap-verify`, `ld-remove-signin`, two clients in the last) build their clients only through `pinnedClient(..., 'language_dash', ...)`. No direct `createClient` remains in `supabase/functions` (a test enforces it).
- `supabase/watchdog/cross-write-watchdog.sql`: the read-only watchdog (Stripe customer intersection, movement report, legacy-table activity). Scheduling it weekly is the owner's step; the file only reads.
- `tests/unit/billingpin.test.js` covers the guard and the no-direct-client rule.

## Apply order (owner, one at a time)

1. Baseline: record counts of `pro_entitlements`, `pro_grants`, `pro_stripe_customers`, `pro_stripe_events` in both schemas.
2. Redeploy `ld-pro-checkout`, then `ld-stripe-webhook`, `ld-iap-verify`, `ld-remove-signin`, one at a time. After each: one test checkout or event; new rows land in `language_dash` only, `public` counts unchanged.
3. Negative probe locally or on staging only: calling `pinnedClient` with no schema or `'public'` throws.
4. Run the watchdog by hand once: query 1 must return 0 rows.
5. One billing cycle later: rerun query 2; each copy moved only for its own sales.

Column names to confirm at apply time: `public.pro_stripe_customers` (Language Dash uses `customer_id`), and the timestamp column of `pro_stripe_events` (`handled_at` here).

## Legacy LD-shaped tables in public

Current Language Dash builds do not write them. The leaderboard client is pinned (`DB_SCHEMA = 'language_dash'` in `js/leaderboard.js`) and every `.from()` and `.rpc()` goes through it. The only other client, `js/pushshare.js` `getPublicClient`, touches `notification_preferences`, `device_tokens` and the RPCs `create_share_link` and `resolve_share_link`, none of them LD-shaped. The pin was added on 2026-11-23 (commit `0974c15`); before that, `database/schema.sql` was run unqualified and created these tables in `public`. So they belong to builds from before that date. An installed build from before it could still write them, which this repo cannot show; the watchdog's third query is how to see it. Do not move or rename them in this pass.

## `verify_jwt = false` review of `ld-pro-checkout` (L2)

`supabase/config.toml` sets `verify_jwt = false` for all four functions, so each must authenticate in the function.
- `ld-pro-checkout`: only `prices` is open (public plan prices). Every other action needs `admin.auth.getUser(jwt)` to return a user, rejects anonymous or email-less users (403), and requires a row in `language_dash.members` (403 `not_a_member`). Stripe objects are only counted when `metadata.app = 'language_dash'` (and the caller's `user_id` for lifetime and item sales).
- CORS is `*`. That is acceptable because the function needs a bearer token, but it is worth a deliberate decision.
- Not reviewed here: `ld-iap-verify`, `ld-remove-signin`, `ld-stripe-webhook` (the webhook authenticates by Stripe signature, `verifyStripeSignature`).

## Finding: a cross-write happened (live record, Dec 2026)

Two Stripe events (an `invoice.paid` and a `checkout.session.completed`) were handled by both stacks within about 90 ms on Nov 23, 2026. One Language Dash purchase was granted in both `language_dash` and `public`, with the same customer, user and `until`. The Dx webhook never stamps `metadata.app`, has no app check, and grants on `user_id` plus a plan match, so an LD-stamped session delivered to the Dx endpoint is granted in `public`. The reverse cannot happen: this repo's webhook ignores anything not stamped `language_dash` (`isOurs`).

So the overlap is a cross-write, not one person legitimately holding both apps. Language Dash code was not the writer. The fix belongs in Dx's webhook: ignore events whose subscription or session metadata says `app = language_dash` (works for in-flight Dx subscriptions that have no stamp), and later stamp Dx's own sessions. The LD redeploys in this pack close only the LD side.

Open: the leftover rows in `public` for that purchase (customer link, entitlement, grant, two event ids) are for the Dx owner to decide; this pack does not delete them. Until the Dx webhook is fixed, the next renewal of that subscription will be granted in `public` again, so check the `until` on the grant for the date. Watchdog queries 1 and 4 will show the known overlap until the residue is dealt with.

## Residual risk

The copies will keep drifting; any shared fix must be applied twice on purpose. The guard covers only code that goes through `billing.js`. RPC name resolution (L4) is unchanged.
