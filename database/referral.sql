-- ================================================================
-- Language Dash referrals: invite a friend, and you both get a month of Pro. Safe to run again.
--
-- Every signed-in player has one referral code (12 hex characters, so it survives the share link cleaning in
-- js/analytics/attribution.js unchanged, and its length keeps it apart from the 10 character install hash). Share
-- links carry it as ?r=<code>. When a new player signs up through the link and their account claims the code, BOTH
-- sides are granted 30 days of Pro through pro_grant (source 'referral'): the friend who shared, and the friend
-- who joined. One claim per account, ever: a player can only be the referred side once.
--
-- The app can only ask for its own code and claim a friend's; it cannot grant itself anything. The tables are
-- closed to everyone, like the Pro tables in pro.sql.
-- ================================================================

CREATE TABLE IF NOT EXISTS referral_codes (
  user_id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code ~ '^[0-9a-f]{12}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS referrals (
  referred_user_id uuid PRIMARY KEY,
  referrer_user_id uuid NOT NULL,
  code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals (referrer_user_id);

ALTER TABLE referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE referrals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON referral_codes, referrals FROM PUBLIC, anon, authenticated;

-- My referral code, and how it is doing: { ok, code, joined, earned_days } or { ok: false, error }.
-- The code is made on the first call and never changes. joined counts the friends who joined through it;
-- earned_days is 30 for each of them (the month of Pro each join granted).
CREATE OR REPLACE FUNCTION my_referral() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE me uuid := auth.uid(); my_code text; j integer; i integer;
BEGIN
  IF me IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Sign in first.'); END IF;
  -- a referral belongs to one real account (an email and a password), never to a guest
  IF pro_is_guest() THEN RETURN jsonb_build_object('ok', false, 'error', 'Create a free account first (Friends → Account), so your referral code is tied to you.'); END IF;
  SELECT code INTO my_code FROM referral_codes WHERE user_id = me;
  IF NOT FOUND THEN
    FOR i IN 1..10 LOOP
      my_code := substr(md5(random()::text || clock_timestamp()::text || txid_current()::text), 1, 12);
      BEGIN
        INSERT INTO referral_codes (user_id, code) VALUES (me, my_code);
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        -- either this account got its code from a call racing this one (keep that code), or the code itself
        -- collided with someone else's (try a fresh one)
        SELECT code INTO my_code FROM referral_codes WHERE user_id = me;
        IF FOUND THEN EXIT; END IF;
      END;
    END LOOP;
  END IF;
  SELECT count(*) INTO j FROM referrals WHERE referrer_user_id = me;
  RETURN jsonb_build_object('ok', true, 'code', my_code, 'joined', j, 'earned_days', 30 * j);
END $$;

-- Claim a friend's referral code: { ok, days, until } or { ok: false, error }. Both sides get 30 days of Pro.
-- Ten wrong guesses an hour is the limit (the same pro_attempts guard as redeem_pro_code).
CREATE OR REPLACE FUNCTION claim_referral(p_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
DECLARE
  me uuid := auth.uid();
  clean_code text;
  referrer uuid;
  h timestamptz := date_trunc('hour', now());
  tries integer;
  new_until timestamptz;
BEGIN
  IF me IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Sign in first.'); END IF;
  IF pro_is_guest() THEN RETURN jsonb_build_object('ok', false, 'error', 'Create a free account first (Friends → Account), so the reward is tied to you.'); END IF;
  INSERT INTO pro_attempts (user_id, hour, n) VALUES (me, h, 0) ON CONFLICT DO NOTHING;
  SELECT n INTO tries FROM pro_attempts WHERE user_id = me AND hour = h;
  IF tries >= 10 THEN RETURN jsonb_build_object('ok', false, 'error', 'Too many tries. Please wait an hour.'); END IF;
  clean_code := regexp_replace(lower(coalesce(p_code, '')), '[^0-9a-f]', '', 'g');
  SELECT user_id INTO referrer FROM referral_codes WHERE code = clean_code;
  IF NOT FOUND THEN
    UPDATE pro_attempts SET n = n + 1 WHERE user_id = me AND hour = h;
    RETURN jsonb_build_object('ok', false, 'error', 'That referral code is not valid.');
  END IF;
  IF referrer = me THEN RETURN jsonb_build_object('ok', false, 'error', 'That is your own referral code.'); END IF;
  IF EXISTS (SELECT 1 FROM referrals WHERE referred_user_id = me) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'You have already joined through a friend.');
  END IF;
  BEGIN
    INSERT INTO referrals (referred_user_id, referrer_user_id, code) VALUES (me, referrer, clean_code);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'error', 'You have already joined through a friend.');
  END;
  PERFORM pro_grant(referrer, 30, 'pro', 'referral', false);
  new_until := pro_grant(me, 30, 'pro', 'referral', false);
  RETURN jsonb_build_object('ok', true, 'days', 30, 'until', new_until);
END $$;

-- Forget a member's payment records when their account is deleted (these tables hold a user id but, unlike the rest of the
-- app's data, do not cascade from the login). Service role / the delete function only.
-- (The same function as in pro.sql, with the referral rows added: the player's own code, and every referral
-- where they were either side.)
CREATE OR REPLACE FUNCTION pro_forget_user(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, pg_temp AS $$
BEGIN
  DELETE FROM pro_entitlements WHERE user_id = p_user;
  DELETE FROM pro_grants WHERE user_id = p_user;
  DELETE FROM pro_items WHERE user_id = p_user;
  DELETE FROM pro_library WHERE user_id = p_user;
  DELETE FROM pro_trials WHERE user_id = p_user;
  DELETE FROM pro_redemptions WHERE user_id = p_user;
  DELETE FROM pro_attempts WHERE user_id = p_user;
  DELETE FROM pro_stripe_customers WHERE user_id = p_user;
  DELETE FROM apple_tokens WHERE user_id = p_user;
  DELETE FROM pro_store_purchases WHERE user_id = p_user;
  DELETE FROM referral_codes WHERE user_id = p_user;
  DELETE FROM referrals WHERE referred_user_id = p_user OR referrer_user_id = p_user;
END $$;

REVOKE ALL ON FUNCTION my_referral() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION claim_referral(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pro_forget_user(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION my_referral() TO authenticated;
GRANT EXECUTE ON FUNCTION claim_referral(text) TO authenticated;

-- Owner view: who joined through whom, and when
CREATE OR REPLACE VIEW referral_v_list AS
SELECT referred_user_id, referrer_user_id, code, created_at FROM referrals ORDER BY created_at DESC;

REVOKE ALL ON referral_v_list FROM PUBLIC, anon, authenticated;
