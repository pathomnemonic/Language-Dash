-- ================================================================
-- Language Dash push producers: the server side of the fleet push and share plan (app_id 'languagedash').
-- Safe to run again.
--
-- Nothing here sends anything. Producers write one row per event into the shared foundation outbox
-- (public.notification_outbox, owned by the push and share foundation on this project); the send-push
-- dispatcher is the only thing that ever delivers, and it enforces each player's notification_preferences
-- before sending. Two events exist:
--
--   referral.credited  — a friend joined through a player's referral code and BOTH sides were granted
--                        30 days of Pro (see referral.sql). The referrer is told, in the app always and
--                        by push only under their opt in Rewards category (default off, enforced by the
--                        dispatcher). Written by a trigger on referrals, so it can never be forgotten
--                        by a client and can never fire twice for the same join.
--   challenge.received — a player sent a study partner a deck challenge (js/pushshare.js). Written by
--                        notify_deck_challenge(), called by the sender's app. Opt in category, default
--                        off in the dispatcher; the row is written either way and suppressed there.
--
-- Lock screen text stays generic by design: no names, no codes, no scores in title or body. The route
-- and the challenge token ride in data, visible only inside the app.
-- ================================================================

-- One outbox row per referral join, for the referrer. The referrals table's primary key (the referred
-- account, one claim ever) makes the dedupe key naturally unique; ON CONFLICT keeps a re-run harmless.
CREATE OR REPLACE FUNCTION referral_credited_push() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, public, pg_temp AS $$
BEGIN
  INSERT INTO public.notification_outbox
    (app_id, recipient_user_id, category, title, body, data, collapse_key, ttl_seconds, dedupe_key)
  VALUES
    ('languagedash', NEW.referrer_user_id, 'referral.credited',
     'Language Dash', 'A friend joined with your invite. Your Pro reward is waiting in the app.',
     jsonb_build_object('route', '/ld', 'kind', 'referral.credited'),
     'referral.credited', 7 * 24 * 3600,
     'languagedash:referral.credited:' || NEW.referred_user_id::text)
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS referrals_credited_push ON referrals;
CREATE TRIGGER referrals_credited_push
  AFTER INSERT ON referrals
  FOR EACH ROW EXECUTE FUNCTION referral_credited_push();

-- Tell a study partner a deck challenge is waiting for them. Called by the sender's app after the
-- challenge link exists (the token is the foundation share_links token; resolving it is what validates
-- the challenge, here it only routes the tap). Returns { ok } or { ok: false, error } like the referral
-- functions. A player cannot notify themselves, and a token is required so a tap always has somewhere
-- real to land.
CREATE OR REPLACE FUNCTION notify_deck_challenge(p_recipient uuid, p_token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = language_dash, public, pg_temp AS $$
DECLARE me uuid := auth.uid(); tok text;
BEGIN
  IF me IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Sign in first.'); END IF;
  IF p_recipient IS NULL OR p_recipient = me THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Choose a study partner to challenge.');
  END IF;
  tok := coalesce(trim(p_token), '');
  IF tok = '' THEN RETURN jsonb_build_object('ok', false, 'error', 'That challenge link is missing.'); END IF;
  INSERT INTO public.notification_outbox
    (app_id, recipient_user_id, category, title, body, data, collapse_key, ttl_seconds, dedupe_key)
  VALUES
    ('languagedash', p_recipient, 'challenge.received',
     'Language Dash', 'A friend sent you a word challenge. Open the app to play it.',
     jsonb_build_object('route', '/ld', 'kind', 'deck_challenge', 'token', tok),
     'challenge.received', 24 * 3600,
     'languagedash:challenge.received:' || tok)
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN jsonb_build_object('ok', true);
END $$;

REVOKE ALL ON FUNCTION referral_credited_push() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION notify_deck_challenge(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION notify_deck_challenge(uuid, text) TO authenticated;
