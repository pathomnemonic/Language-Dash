-- The schema itself: nothing else in database/ creates it, and every object in this file is qualified with it.
CREATE SCHEMA IF NOT EXISTS language_dash;

-- ================================================================
-- Language Dash Pro: who has it, and the codes that grant it. Safe to run again.
--
-- Schema: every object in this file is created in the language_dash schema. Object names are qualified with
-- language_dash. throughout and every function pins SET search_path = language_dash, pg_temp (the same pin the
-- generated migration supabase/migrations/20261201000000_language_dash.sql uses), so running this file can never
-- create or change anything in another app's schema, whatever the caller's own search_path is.
--
-- Pro bought in the phone apps lives in the store (Google Play / App Store) and is read from there. This file is for
-- everything else: web payments (a Stripe webhook or you, with the service key, calls language_dash.pro_grant), promo and
-- ambassador codes, and school or group seats (hand out codes). The app can only ask "do I have Pro?" and "redeem
-- this code"; it cannot grant itself anything.
--
-- Handing out a code (SQL editor):
--   INSERT INTO language_dash.pro_codes (code, days, max_uses, note) VALUES ('LAUNCH30', 30, 500, 'launch week');
-- Granting by hand / from a webhook (service role):
--   SELECT language_dash.pro_grant('<user uuid>', 365, 'yearly', 'stripe');
-- ================================================================

CREATE TABLE IF NOT EXISTS language_dash.pro_entitlements (
  user_id uuid PRIMARY KEY,
  plan text NOT NULL DEFAULT 'pro',
  source text NOT NULL DEFAULT 'manual',
  until timestamptz NOT NULL,
  trial boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- When this stretch of Pro began: kept across renewals, restarted after a lapse or when a trial turns into a purchase.
-- The monthly Locker gift counts its months from here.
ALTER TABLE language_dash.pro_entitlements ADD COLUMN IF NOT EXISTS started_at timestamptz NOT NULL DEFAULT now();
-- When the member's Stripe subscription was cancelled (in the app, or in Stripe's portal): from then on nothing more
-- will be charged, even though the paid time runs on to `until`. delete_my_ld_data blocks deletion only while a
-- subscription is still billing, so it reads this, not `until` alone. Set by language_dash.pro_set_billing_cancelled; a fresh
-- subscription grant clears it (the subscription is billing again).
ALTER TABLE language_dash.pro_entitlements ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

-- Every independent grant of Pro a member holds, one row per (plan, source): a redeemed code, a Stripe subscription,
-- a store purchase, a trial. language_dash.pro_entitlements above is the summary the app reads (the furthest-reaching grant names
-- it); this ledger is what the grant and revoke functions keep, so taking one grant back (a refunded lifetime, say)
-- can never erase another the member still holds (a code they redeemed). language_dash.pro_sync_entitlement rebuilds the summary
-- from here. Service role only, like the summary.
CREATE TABLE IF NOT EXISTS language_dash.pro_grants (
  user_id uuid NOT NULL,
  plan text NOT NULL,
  source text NOT NULL DEFAULT 'manual',
  until timestamptz NOT NULL,
  trial boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, plan, source)
);
ALTER TABLE language_dash.pro_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON language_dash.pro_grants FROM PUBLIC, anon, authenticated;

-- (No backfill statement here: language_dash.pro_sync_entitlement seeds the ledger from a member's summary row the first
-- time it runs for them, and the live project was seeded with the same insert during the rollout.)

-- Locker items bought with real money (the premium items). One row per member and item; kept for good unless refunded.
CREATE TABLE IF NOT EXISTS language_dash.pro_items (
  user_id uuid NOT NULL,
  item_id text NOT NULL CHECK (item_id ~ '^[a-z0-9_]{3,64}$'),
  source text NOT NULL DEFAULT 'stripe',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);
-- Which payment bought it, so paying twice for the same item is noticed (and the second payment can be returned) and a
-- refund of that second payment cannot take away the item the first one paid for.
ALTER TABLE language_dash.pro_items ADD COLUMN IF NOT EXISTS payment_ref text;
ALTER TABLE language_dash.pro_items ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS language_dash.pro_codes (
  code text PRIMARY KEY CHECK (code = upper(code) AND code ~ '^[A-Z0-9_-]{4,32}$'),
  days integer NOT NULL CHECK (days BETWEEN 1 AND 3650),
  max_uses integer NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  used integer NOT NULL DEFAULT 0,
  expires_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS language_dash.pro_redemptions (
  code text NOT NULL REFERENCES language_dash.pro_codes (code) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (code, user_id)
);

-- failed guesses per user per hour (stops code guessing)
CREATE TABLE IF NOT EXISTS language_dash.pro_attempts (
  user_id uuid NOT NULL,
  hour timestamptz NOT NULL,
  n integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, hour)
);

-- web payments (Stripe): who paid, which Stripe customer is whose, and which webhook events were already handled
CREATE TABLE IF NOT EXISTS language_dash.pro_library (
  user_id uuid PRIMARY KEY,
  source text NOT NULL DEFAULT 'manual',
  granted_at timestamptz NOT NULL DEFAULT now()
);
-- the free trial every signed-in (not guest) account gets once
CREATE TABLE IF NOT EXISTS language_dash.pro_trials (
  user_id uuid PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS language_dash.pro_stripe_customers (
  customer_id text PRIMARY KEY,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pro_stripe_customers_user ON language_dash.pro_stripe_customers (user_id);
CREATE TABLE IF NOT EXISTS language_dash.pro_stripe_events (
  event_id text PRIMARY KEY,
  kind text,
  handled_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE language_dash.pro_trials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON language_dash.pro_trials FROM PUBLIC, anon, authenticated;
ALTER TABLE language_dash.pro_library ENABLE ROW LEVEL SECURITY;
ALTER TABLE language_dash.pro_stripe_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE language_dash.pro_stripe_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON language_dash.pro_library, language_dash.pro_stripe_customers, language_dash.pro_stripe_events FROM PUBLIC, anon, authenticated;

ALTER TABLE language_dash.pro_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE language_dash.pro_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE language_dash.pro_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE language_dash.pro_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON language_dash.pro_entitlements, language_dash.pro_codes, language_dash.pro_redemptions, language_dash.pro_attempts, language_dash.pro_items FROM PUBLIC, anon, authenticated;

-- Is the caller a guest (anonymous sign-in, no account)? Guests get no trial: it is the reason to create an account.
CREATE OR REPLACE FUNCTION language_dash.pro_is_guest() RETURNS boolean
LANGUAGE sql STABLE SET search_path = language_dash, pg_temp AS $$
  SELECT coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
$$;

-- Do I have Pro right now? { active, until, plan, source, trial, since, library, trial_available }
-- (library: I hold the one-time Full Library unlock from before it was withdrawn, which opens every card but not the tools;
--  trial_available: I have an account, have never had the free trial and have no Pro, so the app may start it)
CREATE OR REPLACE FUNCTION language_dash.get_my_pro() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE me uuid := auth.uid(); r language_dash.pro_entitlements%ROWTYPE; lib boolean; can_trial boolean; its jsonb;
BEGIN
  IF me IS NULL THEN RETURN jsonb_build_object('active', false, 'library', false, 'trial_available', false, 'items', '[]'::jsonb, 'signed_in', false); END IF;
  its := coalesce((SELECT jsonb_agg(item_id ORDER BY created_at) FROM language_dash.pro_items WHERE user_id = me), '[]'::jsonb);
  lib := EXISTS (SELECT 1 FROM language_dash.pro_library WHERE user_id = me);
  can_trial := NOT language_dash.pro_is_guest() AND NOT EXISTS (SELECT 1 FROM language_dash.pro_trials WHERE user_id = me);
  SELECT * INTO r FROM language_dash.pro_entitlements WHERE user_id = me;
  IF NOT FOUND OR r.until <= now() THEN RETURN jsonb_build_object('active', false, 'library', lib, 'trial_available', can_trial, 'items', its, 'signed_in', true); END IF;
  RETURN jsonb_build_object('active', true, 'until', r.until, 'plan', r.plan, 'source', r.source, 'trial', r.trial, 'since', r.started_at, 'library', lib, 'trial_available', false, 'items', its, 'signed_in', true);
END $$;

-- Start my free trial: seven days of Pro, once per account, for a signed-in (not guest) player who has no Pro.
CREATE OR REPLACE FUNCTION language_dash.start_my_trial() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE me uuid := auth.uid(); new_until timestamptz;
BEGIN
  IF me IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Sign in first.'); END IF;
  IF language_dash.pro_is_guest() THEN RETURN jsonb_build_object('ok', false, 'error', 'Create an account to get your free trial.'); END IF;
  IF EXISTS (SELECT 1 FROM language_dash.pro_entitlements WHERE user_id = me AND until > now()) THEN RETURN jsonb_build_object('ok', false, 'error', 'You already have Pro.'); END IF;
  BEGIN
    INSERT INTO language_dash.pro_trials (user_id) VALUES (me);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'error', 'The free trial has already been used.');
  END;
  new_until := language_dash.pro_grant_until(me, now() + interval '7 days', 'trial', 'trial', true);
  RETURN jsonb_build_object('ok', true, 'until', new_until, 'days', 7);
END $$;

-- Rebuild the language_dash.pro_entitlements summary from the member's ledger of grants (language_dash.pro_grants): the summary's until is the
-- furthest any grant reaches, and its plan, source and trial come from that grant. A member whose summary predates
-- the ledger is seeded from it first, so the summary they hold becomes their first grant and nothing is lost.
-- started_at follows the summary's own rule: kept across renewals, restarted after a lapse or when a trial turns
-- into a purchase. cancelled_at is not the ledger's business and is never touched here. Internal: service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_sync_entitlement(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE cur language_dash.pro_entitlements%ROWTYPE; win language_dash.pro_grants%ROWTYPE; new_started timestamptz;
BEGIN
  SELECT * INTO cur FROM language_dash.pro_entitlements WHERE user_id = p_user;
  IF cur.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM language_dash.pro_grants WHERE user_id = p_user) THEN
    INSERT INTO language_dash.pro_grants (user_id, plan, source, until, trial, updated_at)
    VALUES (p_user, cur.plan, cur.source, cur.until, cur.trial, cur.updated_at) ON CONFLICT DO NOTHING;
    SELECT * INTO cur FROM language_dash.pro_entitlements WHERE user_id = p_user;
  END IF;
  SELECT * INTO win FROM language_dash.pro_grants WHERE user_id = p_user
    ORDER BY (until > now()) DESC, until DESC, updated_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  new_started := CASE
    WHEN cur.user_id IS NULL THEN now()
    WHEN cur.until <= now() THEN now()
    WHEN cur.trial AND NOT win.trial THEN now()
    ELSE cur.started_at END;
  INSERT INTO language_dash.pro_entitlements AS e (user_id, plan, source, until, trial, updated_at, started_at)
  VALUES (p_user, win.plan, win.source, win.until, win.trial, now(), new_started)
  ON CONFLICT (user_id) DO UPDATE SET
    plan = excluded.plan, source = excluded.source, until = excluded.until, trial = excluded.trial,
    updated_at = now(), started_at = excluded.started_at;
END $$;

-- Give Pro for some days (adds to what that grant already has left). Service role / SQL editor only.
CREATE OR REPLACE FUNCTION language_dash.pro_grant(p_user uuid, p_days integer, p_plan text DEFAULT 'pro', p_source text DEFAULT 'manual', p_trial boolean DEFAULT false) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE new_until timestamptz; plan_v text := coalesce(p_plan, 'pro'); source_v text := coalesce(p_source, 'manual');
BEGIN
  IF p_days IS NULL OR p_days < 1 OR p_days > 3650 THEN RAISE EXCEPTION 'days must be 1 to 3650'; END IF;
  PERFORM language_dash.pro_sync_entitlement(p_user);
  INSERT INTO language_dash.pro_grants AS g (user_id, plan, source, until, trial, updated_at)
  VALUES (p_user, plan_v, source_v, now() + make_interval(days => p_days), coalesce(p_trial, false), now())
  ON CONFLICT (user_id, plan, source) DO UPDATE SET
    until = greatest(g.until, now()) + make_interval(days => p_days),
    trial = excluded.trial AND g.until > now(), updated_at = now();
  -- a fresh subscription grant means the subscription is billing again (see language_dash.pro_set_billing_cancelled)
  IF source_v = 'stripe' AND plan_v IN ('monthly', 'yearly', 'pass3m') THEN
    UPDATE language_dash.pro_entitlements SET cancelled_at = NULL WHERE user_id = p_user;
  END IF;
  PERFORM language_dash.pro_sync_entitlement(p_user);
  SELECT until INTO new_until FROM language_dash.pro_entitlements WHERE user_id = p_user;
  RETURN new_until;
END $$;

-- End someone's Pro now: every grant they hold, not just the one the summary happens to name. Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_revoke(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
BEGIN
  UPDATE language_dash.pro_grants SET until = now(), updated_at = now() WHERE user_id = p_user;
  UPDATE language_dash.pro_entitlements SET until = now(), updated_at = now() WHERE user_id = p_user;
END $$;

-- Give a member a premium Locker item they paid for (safe to repeat). Service role only.
-- Returns 'granted' (new), 'already' (the same payment again, or an older item with no payment on record) or 'duplicate'
-- (they already own it from a DIFFERENT payment: the second payment should be returned).
DROP FUNCTION IF EXISTS language_dash.pro_grant_item(uuid, text, text);
CREATE OR REPLACE FUNCTION language_dash.pro_grant_item(p_user uuid, p_item text, p_source text DEFAULT 'stripe', p_ref text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE had text; have boolean;
BEGIN
  INSERT INTO language_dash.pro_items (user_id, item_id, source, payment_ref) VALUES (p_user, p_item, coalesce(p_source, 'stripe'), p_ref)
  ON CONFLICT (user_id, item_id) DO NOTHING;
  IF FOUND THEN RETURN 'granted'; END IF;
  SELECT payment_ref INTO had FROM language_dash.pro_items WHERE user_id = p_user AND item_id = p_item;
  IF had IS NULL THEN
    UPDATE language_dash.pro_items SET payment_ref = p_ref WHERE user_id = p_user AND item_id = p_item;
    RETURN 'already';
  END IF;
  IF p_ref IS NULL OR p_ref = had THEN RETURN 'already'; END IF;
  RETURN 'duplicate';
END $$;

-- Take back a premium item after a full refund. Service role only.
-- With p_ref, only if that payment is the one that bought it (the refund of a duplicate payment must not take the item).
DROP FUNCTION IF EXISTS language_dash.pro_revoke_item(uuid, text);
CREATE OR REPLACE FUNCTION language_dash.pro_revoke_item(p_user uuid, p_item text, p_ref text DEFAULT NULL) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  DELETE FROM language_dash.pro_items WHERE user_id = p_user AND item_id = p_item AND (p_ref IS NULL OR payment_ref IS NULL OR payment_ref = p_ref);
$$;

-- Does this member already own this premium item? Service role only (the checkout function uses it to stop a double purchase).
CREATE OR REPLACE FUNCTION language_dash.pro_has_item(p_user uuid, p_item text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM language_dash.pro_items WHERE user_id = p_user AND item_id = p_item);
$$;

-- Take back only a particular plan (a refunded lifetime must not end a subscription the same person also holds —
-- nor a code grant, nor anything else in the ledger: only that plan's grants end, and the summary is rebuilt from
-- what remains). Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_revoke_plan(p_user uuid, p_plan text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
BEGIN
  PERFORM language_dash.pro_sync_entitlement(p_user);
  UPDATE language_dash.pro_grants SET until = now(), updated_at = now() WHERE user_id = p_user AND plan = p_plan;
  PERFORM language_dash.pro_sync_entitlement(p_user);
END $$;

-- Record that a member's Stripe subscription was cancelled (true) or is billing again (false). The paid time in
-- `until` does not change: only the "still billing" fact that delete_my_ld_data checks. Called by the checkout
-- function after it cancels in Stripe, and by the webhook when Stripe reports a cancellation (or an undo).
-- Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_set_billing_cancelled(p_user uuid, p_cancelled boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  UPDATE language_dash.pro_entitlements SET cancelled_at = CASE WHEN coalesce(p_cancelled, false) THEN now() ELSE NULL END, updated_at = now()
  WHERE user_id = p_user;
$$;

-- Forget a member's payment records when their account is deleted (these tables hold a user id but, unlike the rest of the
-- app's data, do not cascade from the login). Service role / the delete function only.
CREATE OR REPLACE FUNCTION language_dash.pro_forget_user(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
BEGIN
  DELETE FROM language_dash.pro_entitlements WHERE user_id = p_user;
  DELETE FROM language_dash.pro_grants WHERE user_id = p_user;
  DELETE FROM language_dash.pro_items WHERE user_id = p_user;
  DELETE FROM language_dash.pro_library WHERE user_id = p_user;
  DELETE FROM language_dash.pro_trials WHERE user_id = p_user;
  DELETE FROM language_dash.pro_redemptions WHERE user_id = p_user;
  DELETE FROM language_dash.pro_attempts WHERE user_id = p_user;
  DELETE FROM language_dash.pro_stripe_customers WHERE user_id = p_user;
  DELETE FROM language_dash.apple_tokens WHERE user_id = p_user;
  DELETE FROM language_dash.pro_store_purchases WHERE user_id = p_user;
END $$;

-- The Sign in with Apple token of an account, kept only so that removing the sign-in can revoke it (an App Store rule).
-- Service role only. It is removed by language_dash.pro_forget_user when the sign-in itself is removed. Deleting only the Language
-- Dash data (delete_my_ld_data) deliberately keeps it: the login still exists afterwards, and a later sign-in removal
-- still has to be able to revoke it.
CREATE TABLE IF NOT EXISTS language_dash.apple_tokens (
  user_id uuid PRIMARY KEY,
  refresh_token text NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE language_dash.apple_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON language_dash.apple_tokens FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION language_dash.apple_token_save(p_user uuid, p_token text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  INSERT INTO language_dash.apple_tokens (user_id, refresh_token) VALUES (p_user, p_token)
  ON CONFLICT (user_id) DO UPDATE SET refresh_token = excluded.refresh_token, saved_at = now();
$$;
CREATE OR REPLACE FUNCTION language_dash.apple_token_get(p_user uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  SELECT refresh_token FROM language_dash.apple_tokens WHERE user_id = p_user;
$$;
REVOKE ALL ON FUNCTION language_dash.apple_token_save(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.apple_token_get(uuid) FROM PUBLIC, anon, authenticated;

-- Purchases made through Google Play or the App Store and checked with them (supabase/functions/iap-verify). One purchase
-- belongs to one account: the first account to present it keeps it. Service role only.
CREATE TABLE IF NOT EXISTS language_dash.pro_store_purchases (
  platform text NOT NULL CHECK (platform IN ('android', 'ios')),
  store_key text NOT NULL,
  user_id uuid NOT NULL,
  product_id text NOT NULL,
  expires_at timestamptz,
  revoked boolean NOT NULL DEFAULT false,
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, store_key)
);
ALTER TABLE language_dash.pro_store_purchases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON language_dash.pro_store_purchases FROM PUBLIC, anon, authenticated;

-- Record a checked purchase for an account. 'ok' (new, or the same account again), or 'other_account' when a different
-- account already holds this purchase.
CREATE OR REPLACE FUNCTION language_dash.pro_store_claim(p_platform text, p_key text, p_user uuid, p_product text, p_expires timestamptz, p_revoked boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE owner uuid;
BEGIN
  SELECT user_id INTO owner FROM language_dash.pro_store_purchases WHERE platform = p_platform AND store_key = p_key FOR UPDATE;
  IF FOUND THEN
    IF owner <> p_user THEN RETURN 'other_account'; END IF;
    UPDATE language_dash.pro_store_purchases SET expires_at = p_expires, revoked = coalesce(p_revoked, false), verified_at = now(), product_id = p_product
    WHERE platform = p_platform AND store_key = p_key;
    RETURN 'ok';
  END IF;
  BEGIN
    INSERT INTO language_dash.pro_store_purchases (platform, store_key, user_id, product_id, expires_at, revoked) VALUES (p_platform, p_key, p_user, p_product, p_expires, coalesce(p_revoked, false));
  EXCEPTION WHEN unique_violation THEN
    RETURN 'other_account';  -- (someone claimed it between the check and the insert)
  END;
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION language_dash.pro_store_claim(text, text, uuid, text, timestamptz, boolean) FROM PUBLIC, anon, authenticated;

-- Redeem a code: { ok, until } or { ok: false, error }. Ten wrong guesses an hour is the limit.
CREATE OR REPLACE FUNCTION language_dash.redeem_pro_code(p_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE
  me uuid := auth.uid();
  c language_dash.pro_codes%ROWTYPE;
  h timestamptz := date_trunc('hour', now());
  tries integer;
  new_until timestamptz;
BEGIN
  IF me IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Sign in first.'); END IF;
  -- a code is tied to one real account (an email and a password), never to a guest, so it cannot be passed around
  IF language_dash.pro_is_guest() THEN RETURN jsonb_build_object('ok', false, 'error', 'Create a free account first (Friends → Account), so the code is tied to you.'); END IF;
  INSERT INTO language_dash.pro_attempts (user_id, hour, n) VALUES (me, h, 0) ON CONFLICT DO NOTHING;
  SELECT n INTO tries FROM language_dash.pro_attempts WHERE user_id = me AND hour = h;
  IF tries >= 10 THEN RETURN jsonb_build_object('ok', false, 'error', 'Too many tries. Please wait an hour.'); END IF;
  SELECT * INTO c FROM language_dash.pro_codes WHERE code = upper(trim(coalesce(p_code, ''))) FOR UPDATE;
  IF NOT FOUND OR (c.expires_at IS NOT NULL AND c.expires_at < now()) OR c.used >= c.max_uses THEN
    UPDATE language_dash.pro_attempts SET n = n + 1 WHERE user_id = me AND hour = h;
    RETURN jsonb_build_object('ok', false, 'error', 'That code is not valid.');
  END IF;
  IF EXISTS (SELECT 1 FROM language_dash.pro_redemptions WHERE code = c.code AND user_id = me) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'You already used that code.');
  END IF;
  INSERT INTO language_dash.pro_redemptions (code, user_id) VALUES (c.code, me);
  UPDATE language_dash.pro_codes SET used = used + 1 WHERE code = c.code;
  new_until := language_dash.pro_grant(me, c.days, 'pro', 'code', false);
  RETURN jsonb_build_object('ok', true, 'until', new_until, 'days', c.days);
END $$;

-- Set Pro to last until an exact moment (a web subscription: the end of the period just paid). Never shortens a longer
-- lifetime or code grant: the grant is recorded in the ledger under its own (plan, source), and the summary keeps
-- whichever grant reaches furthest. Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_grant_until(p_user uuid, p_until timestamptz, p_plan text DEFAULT 'pro', p_source text DEFAULT 'stripe', p_trial boolean DEFAULT false) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE new_until timestamptz; plan_v text := coalesce(p_plan, 'pro'); source_v text := coalesce(p_source, 'stripe');
BEGIN
  IF p_until IS NULL OR p_until > now() + interval '3651 days' THEN RAISE EXCEPTION 'until is out of range'; END IF;
  PERFORM language_dash.pro_sync_entitlement(p_user);
  INSERT INTO language_dash.pro_grants AS g (user_id, plan, source, until, trial, updated_at)
  VALUES (p_user, plan_v, source_v, p_until, coalesce(p_trial, false), now())
  ON CONFLICT (user_id, plan, source) DO UPDATE SET
    until = greatest(g.until, excluded.until),
    trial = CASE WHEN excluded.until >= g.until THEN excluded.trial ELSE g.trial END, updated_at = now();
  PERFORM language_dash.pro_sync_entitlement(p_user);
  -- a subscription grant that ends up naming the summary means that subscription is the live one: it is billing
  -- again, so any recorded cancellation no longer holds (the summary's plan and source are the winning grant's,
  -- and (plan, source) is the ledger key, so this can only be this grant)
  IF source_v = 'stripe' AND plan_v IN ('monthly', 'yearly', 'pass3m')
     AND EXISTS (SELECT 1 FROM language_dash.pro_entitlements WHERE user_id = p_user AND plan = plan_v AND source = source_v) THEN
    UPDATE language_dash.pro_entitlements SET cancelled_at = NULL WHERE user_id = p_user;
  END IF;
  SELECT until INTO new_until FROM language_dash.pro_entitlements WHERE user_id = p_user;
  RETURN new_until;
END $$;

-- The one-time Full Library unlock (every card, no tools). Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_grant_library(p_user uuid, p_source text DEFAULT 'stripe') RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  INSERT INTO language_dash.pro_library (user_id, source) VALUES (p_user, coalesce(p_source, 'stripe')) ON CONFLICT (user_id) DO NOTHING;
$$;

-- Take a refunded Full Library unlock back. Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_revoke_library(p_user uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  DELETE FROM language_dash.pro_library WHERE user_id = p_user;
$$;

-- Remember that a Stripe customer is this player, and which Stripe user a renewal belongs to. Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_link_customer(p_customer text, p_user uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  INSERT INTO language_dash.pro_stripe_customers (customer_id, user_id) VALUES (p_customer, p_user) ON CONFLICT (customer_id) DO NOTHING;
$$;
CREATE OR REPLACE FUNCTION language_dash.pro_customer_user(p_customer text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  SELECT user_id FROM language_dash.pro_stripe_customers WHERE customer_id = p_customer;
$$;
CREATE OR REPLACE FUNCTION language_dash.pro_user_customer(p_user uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
  SELECT customer_id FROM language_dash.pro_stripe_customers WHERE user_id = p_user ORDER BY created_at DESC LIMIT 1;
$$;

-- True the first time an event id is seen, false for a repeat (Stripe sends some events more than once). Service role only.
CREATE OR REPLACE FUNCTION language_dash.pro_event_once(p_event text, p_kind text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
BEGIN
  INSERT INTO language_dash.pro_stripe_events (event_id, kind) VALUES (p_event, p_kind);
  RETURN true;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END $$;

REVOKE ALL ON FUNCTION language_dash.pro_grant_until(uuid, timestamptz, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_grant_library(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_revoke_library(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_link_customer(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_customer_user(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_user_customer(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_event_once(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.get_my_pro() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_grant(uuid, integer, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_revoke(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_revoke_plan(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_sync_entitlement(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_set_billing_cancelled(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_grant_item(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_revoke_item(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_has_item(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_forget_user(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.redeem_pro_code(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION language_dash.get_my_pro() TO authenticated;
REVOKE ALL ON FUNCTION language_dash.start_my_trial() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION language_dash.start_my_trial() TO authenticated;
GRANT EXECUTE ON FUNCTION language_dash.redeem_pro_code(text) TO authenticated;

-- Make a code (owner only: run it in the Supabase SQL editor). It returns the code to hand to one person:
--   SELECT language_dash.pro_make_code(p_days => 90, p_note => 'reviewer: Jane at Example');
-- Each code works once, for one account with a login, then it is spent. Give p_max_uses > 1 only for a deliberate group
-- code (a class), and p_expires_days to make it lapse. Pass p_code to choose the words yourself.
CREATE OR REPLACE FUNCTION language_dash.pro_make_code(p_days integer, p_note text DEFAULT NULL, p_max_uses integer DEFAULT 1, p_expires_days integer DEFAULT NULL, p_code text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE c text; h text;
BEGIN
  IF p_code IS NOT NULL THEN
    c := upper(trim(p_code));
  ELSE
    h := upper(md5(random()::text || clock_timestamp()::text || txid_current()::text));
    c := 'DX-' || substr(h, 1, 4) || '-' || substr(h, 5, 4) || '-' || substr(h, 9, 4);
  END IF;
  INSERT INTO language_dash.pro_codes (code, days, max_uses, expires_at, note)
  VALUES (c, p_days, coalesce(p_max_uses, 1), CASE WHEN p_expires_days IS NULL THEN NULL ELSE now() + make_interval(days => p_expires_days) END, p_note);
  RETURN c;
END $$;

-- Owner views: who has Pro, and how codes are doing
CREATE OR REPLACE VIEW language_dash.pro_v_active AS
SELECT plan, source, trial, count(*) AS users, min(until) AS first_ends, max(until) AS last_ends
FROM language_dash.pro_entitlements WHERE until > now() GROUP BY 1, 2, 3 ORDER BY users DESC;

CREATE OR REPLACE VIEW language_dash.pro_v_codes AS
SELECT code, days, max_uses, used, expires_at, note, created_at FROM language_dash.pro_codes ORDER BY created_at DESC;

-- who used which code, and when
CREATE OR REPLACE VIEW language_dash.pro_v_redemptions AS
SELECT r.code, c.note, c.days, r.user_id, r.redeemed_at FROM language_dash.pro_redemptions r JOIN language_dash.pro_codes c USING (code) ORDER BY r.redeemed_at DESC;

-- which premium items sell, and whether any were bought twice
CREATE OR REPLACE VIEW language_dash.pro_v_items AS
SELECT item_id, source, count(*) AS owners, min(created_at) AS first_sold, max(created_at) AS last_sold
FROM language_dash.pro_items GROUP BY 1, 2 ORDER BY owners DESC;

-- phone-store purchases checked with Google Play / the App Store
CREATE OR REPLACE VIEW language_dash.pro_v_store AS
SELECT platform, product_id, count(*) AS purchases, count(*) FILTER (WHERE revoked) AS refunded, max(verified_at) AS last_checked
FROM language_dash.pro_store_purchases GROUP BY 1, 2 ORDER BY purchases DESC;

-- webhook events handled in the last week (a quiet list on a day with sales means the webhook is not arriving)
CREATE OR REPLACE VIEW language_dash.pro_v_recent_events AS
SELECT kind, count(*) AS handled, max(handled_at) AS last_seen
FROM language_dash.pro_stripe_events WHERE handled_at > now() - interval '7 days' GROUP BY 1 ORDER BY last_seen DESC;

REVOKE ALL ON language_dash.pro_v_active, language_dash.pro_v_codes, language_dash.pro_v_redemptions, language_dash.pro_v_items, language_dash.pro_v_store, language_dash.pro_v_recent_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION language_dash.pro_make_code(integer, text, integer, integer, text) FROM PUBLIC, anon, authenticated;
