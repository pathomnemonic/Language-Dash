// @vitest-environment node
//
// Language Dash referrals: invite a friend, and you both get a month of Pro. The app can only ask for its own
// code and claim a friend's; the grants happen on the server, for both sides at once.

import { describe, it, expect, beforeAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const A = '11111111-1111-4111-8111-111111111111'; // the referrer
const B = '22222222-2222-4222-8222-222222222222'; // the friend who joins
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444'; // the guesser
let db;

async function as(user, fn, anon) {
  await db.exec(`SET app.uid = '${user || ''}'; SET app.anon = '${anon ? 'true' : 'false'}'; SET ROLE authenticated;`);
  try { return await fn(); } finally { await db.exec('RESET ROLE'); }
}
const one = async (user, sql, params, anon) => (await as(user, () => db.query(sql, params || []), anon)).rows[0];
const rejects = async (user, sql, params) => { try { await as(user, () => db.query(sql, params || [])); return false; } catch (e) { return true; } };
const myReferral = (user, anon) => one(user, 'SELECT my_referral() AS r', null, anon).then((row) => row.r);
const claim = (user, code, anon) => one(user, 'SELECT claim_referral($1) AS r', [code], anon).then((row) => row.r);
const myPro = (user) => one(user, 'SELECT get_my_pro() AS r').then((row) => row.r);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.uid', true), '')::uuid $$;
    CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT jsonb_build_object('is_anonymous', coalesce(nullif(current_setting('app.anon', true), ''), 'false')::boolean) $$;
    CREATE ROLE authenticated NOLOGIN; CREATE ROLE anon NOLOGIN;
    GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;
    GRANT EXECUTE ON FUNCTION auth.uid(), auth.jwt() TO authenticated, anon;
    -- pro.sql (and referral.sql's functions) target the language_dash schema: it must exist first, roles need
    -- USAGE on it (as in the live PostgREST exposure), and unqualified test queries resolve there before public.
    CREATE SCHEMA language_dash;
    GRANT USAGE ON SCHEMA language_dash TO authenticated, anon;
    SET search_path = language_dash, public;
  `);
  for (let i = 0; i < 2; i++) { // safe to run twice
    await db.exec(readFileSync('database/pro.sql', 'utf8'));
    await db.exec(readFileSync('database/referral.sql', 'utf8'));
  }
}, 60000);

describe('Language Dash referrals', () => {
  it('gives each account a stable 12 hex character code, different per account', async () => {
    const a1 = await myReferral(A);
    expect(a1.ok).toBe(true);
    expect(a1.code).toMatch(/^[0-9a-f]{12}$/);
    expect(a1).toMatchObject({ joined: 0, earned_days: 0 });
    const a2 = await myReferral(A);
    expect(a2.code).toBe(a1.code); // the same code for ever
    const b1 = await myReferral(B);
    expect(b1.code).toMatch(/^[0-9a-f]{12}$/);
    expect(b1.code).not.toBe(a1.code);
  });

  it('refuses signed-out callers and guests', async () => {
    expect((await myReferral(null)).ok).toBe(false);
    expect((await claim(null, 'abcdef012345')).ok).toBe(false);
    expect((await myReferral(A, true)).ok).toBe(false); // a guest with A's id shape still gets nothing
    expect((await claim(B, 'abcdef012345', true)).ok).toBe(false);
  });

  it('the app cannot read or write the tables, or see the owner view', async () => {
    expect(await rejects(A, 'SELECT * FROM referral_codes')).toBe(true);
    expect(await rejects(A, 'SELECT * FROM referrals')).toBe(true);
    expect(await rejects(A, 'SELECT * FROM referral_v_list')).toBe(true);
    expect(await rejects(A, "INSERT INTO referrals (referred_user_id, referrer_user_id, code) VALUES ('" + A + "', '" + B + "', 'abcdef012345')")).toBe(true);
  });

  it('a claim grants BOTH sides 30 days of Pro, from source referral', async () => {
    const codeA = (await myReferral(A)).code;
    // typed the way a person might: upper case, with spaces around it
    const r = await claim(B, '  ' + codeA.toUpperCase() + ' ');
    expect(r.ok).toBe(true);
    expect(r.days).toBe(30);
    for (const u of [A, B]) {
      const p = await myPro(u);
      expect(p.active).toBe(true);
      expect(p.source).toBe('referral');
      const days = (new Date(p.until).getTime() - Date.now()) / 86400000;
      expect(days).toBeGreaterThan(29);
      expect(days).toBeLessThan(31);
    }
    const after = await myReferral(A);
    expect(after).toMatchObject({ joined: 1, earned_days: 30 });
  });

  it('refuses your own code, a second claim, and an unknown code', async () => {
    const codeC = (await myReferral(C)).code;
    expect((await claim(C, codeC)).ok).toBe(false); // own code
    const codeA = (await myReferral(A)).code;
    expect((await claim(B, codeC)).ok).toBe(false); // B already joined through A
    expect((await claim(C, 'deadbeefdead')).ok).toBe(false); // no such code
    expect((await myPro(C)).active).toBe(false); // and none of it granted anything
    expect(codeA).toMatch(/^[0-9a-f]{12}$/);
  });

  it('stops guessing after ten failed tries in an hour', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await claim(D, 'deadbeefdead');
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/not valid/);
    }
    const blocked = await claim(D, (await myReferral(A)).code); // even a real code is refused now
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/Too many tries/);
  });

  it('forgetting a member removes their code and both sides of their referrals', async () => {
    const before = await myReferral(A);
    expect(before.joined).toBe(1);
    await db.query('SELECT pro_forget_user($1)', [A]);
    const after = await myReferral(A);
    expect(after.ok).toBe(true);
    expect(after.code).not.toBe(before.code); // a fresh code: the old one is gone
    expect(after).toMatchObject({ joined: 0, earned_days: 0 });
    const rows = (await db.query('SELECT count(*) AS n FROM referrals')).rows[0];
    expect(Number(rows.n)).toBe(0);
  });
});
