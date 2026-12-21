// C2 (docs/collision-c2.md): every database client in the ld-* functions is built through the pin-or-fail factory.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pinnedClient, APP_SCHEMA, KNOWN_SCHEMAS } from '../../supabase/functions/_shared/billing.js';

const root = resolve(__dirname, '../..');
const make = (url, key, opts) => ({ url, key, opts });

describe('pinnedClient: pin or fail', () => {
  it('builds a client for this app\'s schema and keeps the other options', () => {
    const c = pinnedClient(make, 'u', 'k', 'language_dash', { auth: { persistSession: false }, global: { headers: { A: 'b' } } });
    expect(c.opts.db).toEqual({ schema: 'language_dash' });
    expect(c.opts.auth).toEqual({ persistSession: false });
    expect(c.opts.global).toEqual({ headers: { A: 'b' } });
  });
  it('cannot be talked out of the schema through options', () => {
    expect(pinnedClient(make, 'u', 'k', 'language_dash', { db: { schema: 'public' } }).opts.db).toEqual({ schema: 'language_dash' });
  });
  it('throws when the schema is missing', () => {
    expect(() => pinnedClient(make, 'u', 'k')).toThrow(/explicitly/);
    expect(() => pinnedClient(make, 'u', 'k', '')).toThrow(/explicitly/);
  });
  it('throws for the other app\'s schema and for an unknown one', () => {
    expect(() => pinnedClient(make, 'u', 'k', 'public')).toThrow(/refuses/);
    expect(() => pinnedClient(make, 'u', 'k', 'somewhere_else')).toThrow(/unknown schema/);
  });
  it('this repo\'s copy is language_dash and both known values are listed', () => {
    expect(APP_SCHEMA).toBe('language_dash');
    expect(KNOWN_SCHEMAS).toEqual(['public', 'language_dash']);
  });
});

describe('the functions only make clients through the factory', () => {
  const dirs = readdirSync(join(root, 'supabase/functions'), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name);
  it('no function calls createClient directly, and every ld-* function imports pinnedClient', () => {
    const direct = [];
    const missing = [];
    for (const d of dirs) {
      const src = readFileSync(join(root, 'supabase/functions', d, 'index.js'), 'utf8').split('\n');
      src.forEach((line, i) => { if (/(^|[^\w.])createClient\(/.test(line) && !/^\s*(\/\/|\*)/.test(line)) direct.push(d + ':' + (i + 1)); });
      if (d.startsWith('ld-') && !/import \{[^}]*\bpinnedClient\b[^}]*\} from '\.\.\/_shared\/billing\.js'/.test(src.join('\n'))) missing.push(d);
    }
    expect(direct).toEqual([]);
    expect(missing).toEqual([]);
  });
  it('no client is pinned by hand to a schema any more', () => {
    for (const d of dirs) expect(readFileSync(join(root, 'supabase/functions', d, 'index.js'), 'utf8')).not.toMatch(/db:\s*\{\s*schema:/);
  });
});

describe('shared helpers', () => {
  it('no _shared module builds a client of its own', () => {
    for (const f of readdirSync(join(root, 'supabase/functions/_shared'))) {
      const code = readFileSync(join(root, 'supabase/functions/_shared', f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      expect(code.replace(/pinnedClient[^]*?\n\}/, '')).not.toMatch(/\bcreateClient\(/);
    }
  });
});

describe('the watchdog is read only', () => {
  it('contains select statements and no write or DDL', () => {
    const sql = readFileSync(join(root, 'supabase/watchdog/cross-write-watchdog.sql'), 'utf8').replace(/--.*$/gm, '');
    expect(sql).toMatch(/intersect/i);
    expect(sql).not.toMatch(/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i);
  });
});
