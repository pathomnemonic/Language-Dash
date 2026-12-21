-- Cross-write watchdog (C2, docs/collision-c2.md). READ ONLY: select statements only, it never writes to either stack.
-- Run it by hand or on a weekly schedule, with a role that can read both schemas. Kept permanently.
--
-- Dx Dash keeps its billing stack in "public", Language Dash in "language_dash". Both are live and both are legitimate. A row that shows up
-- in the wrong copy means code wrote through the wrong pin.

-- 1. Cross-copy Stripe customer overlap: must ALWAYS be 0 rows. The same Stripe customer in both copies is the cross-write smoke signal.
--    Language Dash's column is customer_id (database/pro.sql). CONFIRM the column name of public.pro_stripe_customers on the Dx side before the first run.
select customer_id
from public.pro_stripe_customers
intersect
select customer_id
from language_dash.pro_stripe_customers;

-- 2. Movement report for both copies. Compare with the previous run: a copy may only move for its own app's known sales.
--    (pro_stripe_events keeps handled_at, not updated_at, in language_dash; CONFIRM the column on each side.)
select 'public' as copy, 'pro_entitlements' as tbl, count(*) as n, max(updated_at) as last_change from public.pro_entitlements
union all
select 'language_dash', 'pro_entitlements', count(*), max(updated_at) from language_dash.pro_entitlements
union all
select 'public', 'pro_grants', count(*), max(updated_at) from public.pro_grants
union all
select 'language_dash', 'pro_grants', count(*), max(updated_at) from language_dash.pro_grants
union all
select 'public', 'pro_stripe_events', count(*), max(handled_at) from public.pro_stripe_events
union all
select 'language_dash', 'pro_stripe_events', count(*), max(handled_at) from language_dash.pro_stripe_events
order by tbl, copy;

-- 3. Activity on the LD-shaped legacy tables that sit in public (inventory only; nothing is moved, renamed or dropped in this pass).
--    Run it at the start and end of a release cycle; a writer shows as growing n_tup_ins / n_tup_upd / n_tup_del.
select relname, n_tup_ins, n_tup_upd, n_tup_del, n_live_tup, last_autovacuum
from pg_stat_user_tables
where schemaname = 'public'
  and relname in ('weekly_study', 'player_trophies', 'friends', 'friend_blocks', 'match_invites', 'player_saves', 'player_saves_backup',
                  'player_profiles', 'scores', 'activity_events', 'activity_kudos', 'ranked_queue', 'ranked_matches', 'study_groups', 'group_members')
order by relname;

-- 4. Cross-processed Stripe events: the same event id handled by both stacks. Must be 0 rows once the Dx webhook ignores other apps' events.
--    (Dec 2026: two ids were found here, the proof of the cross-write recorded in docs/collision-c2.md.)
select event_id
from public.pro_stripe_events
intersect
select event_id
from language_dash.pro_stripe_events;
