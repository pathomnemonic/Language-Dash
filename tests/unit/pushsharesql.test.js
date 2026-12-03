// @vitest-environment node
//
// Language Dash push producers (database/pushshare.sql): a referral join writes exactly one outbox row
// for the referrer, and notify_deck_challenge writes one for the challenged partner. The foundation
// tables (public.notification_outbox / notification_preferences) are stubbed here with the foundation's
// own shape; the dispatcher that reads them lives in the foundation and has its own suite, including
// the suppression negative control for both languagedash categories.

import { describe, it, expect, beforeAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const A = '11111111-1111-4111-8111-111111111111'; // the referrer / challenge sender
const B = '22222222-2222-4222-8222-222222222222'; // the friend who joins / is challenged
const C = '33333333-3333-4333-8333-333333333333'; // a second friend who joins
let db;

async function as(user, fn, anon) {
  await db.exec(`SET app.uid = '${user || ''}'; SET app.anon = '${anon ? 'true' : 'false'}'; SET ROLE authenticated;`);
  try { return await fn(); } finally { await db.exec('RESET ROLE'); }
}
const one = async (user, sql, params, anon) => (await as(user, () => db.query(sql, params || []), anon)).rows[0];
const claim = (user, code) => one(user, 'SELECT claim_referral($1) AS r', [code]).then((row) => row.r);
const myReferral = (user) => one(user, 'SELECT my_referral() AS r').then((row) => row.r);
const notify = (user, recipient, token) => one(user, 'SELECT notify_deck_challenge($1, $2) AS r', [recipient, token]).then((row) => row.r);
const outbox = async () => (await db.query('SELECT * FROM public.notification_outbox ORDER BY created_at, dedupe_key')).rows;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.uid', true), '')::uuid $$;
    CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT jsonb_build_object('is_anonymous', coalesce(nullif(current_setting('app.anon', true), ''), 'false')::boolean) $$;
    CREATE ROLE authenticated NOLOGIN; CREATE ROLE anon NOLOGIN;
    GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;
    GRANT EXECUTE ON FUNCTION auth.uid(), auth.jwt() TO authenticated, anon;
    CREATE SCHEMA language_dash;
    GRANT USAGE ON SCHEMA language_dash TO authenticated, anon;
    SET search_path = language_dash, public;
    -- the foundation tables, with the foundation migration's shape (subset the producers touch)
    CREATE TABLE public.notification_outbox (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      app_id text NOT NULL, recipient_user_id uuid NOT NULL, category text NOT NULL,
      title text NOT NULL, body text NOT NULL, data jsonb NOT NULL DEFAULT '{}'::jsonb,
      collapse_key text, ttl_seconds integer NOT NULL DEFAULT 3600,
      dedupe_key text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz, sent_at timestamptz
    );
    CREATE TABLE public.notification_preferences (
      user_id uuid NOT NULL, app_id text NOT NULL, category text NOT NULL,
      enabled boolean NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, app_id, category)
    );
  `);
  for (let i = 0; i < 2; i++) { // safe to run twice
    await db.exec(readFileSync('database/pro.sql', 'utf8'));
    await db.exec(readFileSync('database/referral.sql', 'utf8'));
    await db.exec(readFileSync('database/pushshare.sql', 'utf8'));
  }
}, 60000);

describe('referral.credited producer', () => {
  it('a claim writes exactly one outbox row, for the referrer, with generic text', async () => {
    const codeA = (await myReferral(A)).code;
    const r = await claim(B, codeA);
    expect(r.ok).toBe(true);
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.app_id).toBe('languagedash');
    expect(row.recipient_user_id).toBe(A);
    expect(row.category).toBe('referral.credited');
    expect(row.dedupe_key).toBe('languagedash:referral.credited:' + B);
    expect(row.ttl_seconds).toBe(7 * 24 * 3600);
    expect(row.status).toBe('pending'); // the producer never sends; the dispatcher decides
    expect(row.data.route).toBe('/ld');
    // lock screen hygiene: no code, no names, no score in the visible text
    expect(row.title + row.body).not.toContain(codeA);
    expect(row.title + row.body).not.toMatch(/streak|hurry|miss/i);
  });

  it('a refused second claim writes nothing more; a second friend writes a second row', async () => {
    const codeA = (await myReferral(A)).code;
    expect((await claim(B, codeA)).ok).toBe(false); // already joined
    expect(await outbox()).toHaveLength(1);
    expect((await claim(C, codeA)).ok).toBe(true);
    const rows = await outbox();
    expect(rows).toHaveLength(2);
    expect(rows.map((x) => x.dedupe_key).sort()).toEqual([
      'languagedash:referral.credited:' + B,
      'languagedash:referral.credited:' + C
    ]);
  });

  it('the row is written even when the referrer has Rewards off: suppression is the dispatcher\u2019s job', async () => {
    await db.query(`INSERT INTO public.notification_preferences (user_id, app_id, category, enabled) VALUES ('${A}', 'languagedash', 'referral.credited', false)`);
    const D = '44444444-4444-4444-8444-444444444444';
    const codeA = (await myReferral(A)).code;
    expect((await claim(D, codeA)).ok).toBe(true);
    const rows = (await outbox()).filter((x) => x.dedupe_key.endsWith(D));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('pending');
  });
});

describe('challenge.received producer', () => {
  const TOKEN = 'Ab3dEf6hIjKlMnOpQrStUvWxYz0123456789abcd';

  it('notify writes one row for the partner, token in data only, and never twice', async () => {
    expect((await notify(A, B, TOKEN)).ok).toBe(true);
    expect((await notify(A, B, TOKEN)).ok).toBe(true); // a retry: dedupe holds
    const rows = (await outbox()).filter((x) => x.category === 'challenge.received');
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient_user_id).toBe(B);
    expect(rows[0].data.token).toBe(TOKEN);
    expect(rows[0].data.route).toBe('/ld');
    expect(rows[0].title + rows[0].body).not.toContain(TOKEN);
  });

  it('refuses self challenges, missing tokens, and signed out callers', async () => {
    expect((await notify(A, A, TOKEN)).ok).toBe(false);
    expect((await notify(A, B, '  ')).ok).toBe(false);
    expect((await notify(null, B, TOKEN)).ok).toBe(false);
    expect((await outbox()).filter((x) => x.category === 'challenge.received')).toHaveLength(1);
  });

  it('the trigger function itself is not callable by the app roles', async () => {
    const row = (await db.query(`SELECT has_function_privilege('authenticated', 'language_dash.referral_credited_push()', 'EXECUTE') AS x`)).rows[0];
    expect(row.x).toBe(false);
    const row2 = (await db.query(`SELECT has_function_privilege('authenticated', 'language_dash.notify_deck_challenge(uuid, text)', 'EXECUTE') AS x`)).rows[0];
    expect(row2.x).toBe(true);
  });
});
