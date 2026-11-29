import { describe, it, expect, beforeEach, vi } from 'vitest';

// The friend calls report what the database really did: a delete that matched nothing, a request that is no longer waiting,
// a block check that failed, all say so; blocking clears every kind of request; the feed only falls back when the function is missing.

let log;
let reply;      // (table, ops) => { data, error }
let rpcReply;

function builder(table) {
  const ops = [];
  const b = new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return (ok, bad) => Promise.resolve(reply(table, ops.slice())).then(ok, bad);
      return (...args) => { ops.push([String(prop), ...args]); return b; };
    }
  });
  log.push({ table, ops });
  return b;
}

async function boot() {
  vi.resetModules();
  vi.stubEnv('VITE_SUPABASE_URL', 'https://x.supabase.co');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon');
  const client = {
    auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), getSession: async () => ({ data: { session: { user: { id: 'me', email: 'me@x.co' } } } }), signOut: async () => ({}) },
    rpc: (name, args) => Promise.resolve(rpcReply(name, args)),
    from: (t) => builder(t),
    functions: { invoke: async () => ({ data: { ok: true }, error: null }) },
    channel: () => { const ch = { on() { return ch; }, subscribe() { return ch; } }; return ch; }
  };
  window.supabase = { createClient: () => client };
  const { leaderboard } = await import('../../js/leaderboard.js');
  await leaderboard.init();
  await leaderboard.refreshMembership(true);
  return leaderboard;
}
const opNames = (entry) => entry.ops.map((o) => o[0]);

beforeEach(() => {
  log = [];
  rpcReply = (name) => (name === 'my_membership' ? { data: { member: true, joined_at: 'x' }, error: null } : { data: null, error: null });
  reply = () => ({ data: [], error: null });
});

describe('removing a friend', () => {
  it('only removes accepted friendships, in both directions, and reports how many rows went', async () => {
    const lb = await boot();
    reply = (t, ops) => ({ data: ops.some((o) => o[0] === 'eq' && o[1] === 'requester_id' && o[2] === 'me') ? [{ id: 1 }] : [], error: null });
    const r = await lb.removeFriend('f1');
    expect(r).toMatchObject({ success: true, removed: 1 });
    const dels = log.filter((e) => e.table === 'friends');
    expect(dels).toHaveLength(2);
    dels.forEach((e) => expect(e.ops.some((o) => o[0] === 'eq' && o[1] === 'status' && o[2] === 'accepted')).toBe(true));
  });
  it('reports a database error instead of success', async () => {
    const lb = await boot();
    reply = () => ({ data: null, error: { message: 'permission denied' } });
    expect((await lb.removeFriend('f1')).success).toBe(false);
  });
});

describe('blocking', () => {
  it('clears accepted, pending and declined requests in both directions before it blocks, and stops if that failed', async () => {
    const lb = await boot();
    reply = () => ({ data: [], error: null });
    expect((await lb.blockUser('f1')).success).toBe(true);
    log.filter((e) => e.table === 'friends').forEach((e) => expect(e.ops.some((o) => o[0] === 'eq' && o[1] === 'status')).toBe(false));   // no status filter: every kind
    log = [];
    reply = (t) => (t === 'friends' ? { data: null, error: { message: 'boom' } } : { data: [], error: null });
    const r = await lb.blockUser('f1');
    expect(r.success).toBe(false);
    expect(log.some((e) => e.table === 'friend_blocks')).toBe(false);   // never reached the block
  });
});

describe('sending a request', () => {
  it('checks for a block in both directions, and does not send when the check fails', async () => {
    const lb = await boot();
    let sent = false;
    reply = (t, ops) => {
      if (t === 'friend_blocks') return { data: null, error: { message: 'rls' } };
      if (ops.some((o) => o[0] === 'insert')) sent = true;
      return { data: [], error: null };
    };
    const r = await lb.sendFriendRequest('f1');
    expect(r.success).toBe(false);
    expect(sent).toBe(false);
    const check = log.find((e) => e.table === 'friend_blocks');
    expect(check.ops.find((o) => o[0] === 'or')[1]).toMatch(/blocker_id\.eq\.f1,blocked_id\.eq\.me.*blocker_id\.eq\.me,blocked_id\.eq\.f1/);
  });
  it('refuses when either side has blocked', async () => {
    const lb = await boot();
    reply = (t) => (t === 'friend_blocks' ? { data: [{ id: 9 }], error: null } : { data: [], error: null });
    expect((await lb.sendFriendRequest('f1')).error).toBe('Unable to send request');
  });
  it('sends a declined request again, and says already sent for any other duplicate', async () => {
    const lb = await boot();
    let revived = 0;
    reply = (t, ops) => {
      if (t === 'friend_blocks') return { data: [], error: null };
      if (ops.some((o) => o[0] === 'insert')) return { data: null, error: { code: '23505', message: 'dup' } };
      if (ops.some((o) => o[0] === 'update')) { revived++; return { data: [{ id: 5 }], error: null }; }
      return { data: [], error: null };
    };
    expect((await lb.sendFriendRequest('f1')).success).toBe(true);
    expect(revived).toBe(1);
    reply = (t, ops) => {
      if (t === 'friend_blocks') return { data: [], error: null };
      if (ops.some((o) => o[0] === 'insert')) return { data: null, error: { code: '23505', message: 'dup' } };
      return { data: [], error: null };    // the update matched nothing: it was not a declined request of mine
    };
    expect((await lb.sendFriendRequest('f1')).error).toBe('Request already sent');
  });
});

describe('answering a request', () => {
  it('accept and decline fail when no pending request matched, and succeed when one did', async () => {
    const lb = await boot();
    reply = () => ({ data: [], error: null });
    expect((await lb.acceptFriendRequest(7)).success).toBe(false);
    expect((await lb.declineFriendRequest(7)).error).toMatch(/no longer waiting/);
    reply = () => ({ data: [{ id: 7 }], error: null });
    expect((await lb.acceptFriendRequest(7)).success).toBe(true);
    expect((await lb.declineFriendRequest(7)).success).toBe(true);
  });
});

describe('the feed', () => {
  it('reads the table only when the function is missing, never on another error', async () => {
    const lb = await boot();
    reply = () => ({ data: [{ id: 'row' }], error: null });
    rpcReply = (name) => (name === 'my_membership' ? { data: { member: true }, error: null } : { data: null, error: { code: 'XX000', message: 'boom' } });
    expect(await lb.getFeed()).toEqual([]);
    expect(log.some((e) => e.table === 'activity_events')).toBe(false);
    rpcReply = (name) => (name === 'my_membership' ? { data: { member: true }, error: null } : { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
    expect(await lb.getFeed()).toEqual([{ id: 'row' }]);
    expect(log.some((e) => e.table === 'activity_events')).toBe(true);
  });
});

describe('linking an email', () => {
  it('never changes the email of a real login', async () => {
    const lb = await boot();
    const r = await lb.linkEmail('other@x.co');
    expect(r.success).toBe(false);
  });
});

import { isPrivateHost } from '../../js/publicurl.js';
import { reportToCsv } from '../../js/studyreport.js';

describe('small hardening fixes', () => {
  it('isPrivateHost covers link-local and trailing-dot hosts', () => {
    expect(isPrivateHost('169.254.169.254')).toBe(true);
    expect(isPrivateHost('localhost.')).toBe(true);
    expect(isPrivateHost('example.com')).toBe(false);
  });
  it('CSV cells starting with tab or CR are neutralised and CR is quoted', () => {
    const csv = reportToCsv({ subjects: [{ subject: '\t=1+1', correct: 1, wrong: 0, accuracy: 100, mastery: 'a\rb' }] });
    expect(csv).toContain("'\t=1+1");
    expect(csv).toContain('"a\rb"');
  });
});

import { isPaymentUrl } from '../../js/pro.js';
describe('payment redirects', () => {
  it('only follows Stripe or Stripe https addresses', () => {
    expect(isPaymentUrl('https://checkout.stripe.com/c/pay/x')).toBe(true);
    expect(isPaymentUrl('https://billing.stripe.com/p/session/y')).toBe(true);
    expect(isPaymentUrl('https://evil.example.com/stripe.com')).toBe(false);
    expect(isPaymentUrl('https://stripe.com.evil.io/')).toBe(false);
    expect(isPaymentUrl('http://checkout.stripe.com/')).toBe(false);
    expect(isPaymentUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('email links', () => {
  it('refuses a link that carries tokens instead of a code', async () => {
    const lb = await boot();
    const res = await lb.handleAuthLink('com.pathomnemonic.languagedash://auth#access_token=a.b&refresh_token=r&type=recovery');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/out of date/);
  });
});
