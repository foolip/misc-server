import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import hosts from '../config/standards.json' with { type: 'json' };
import { lockRules } from '../tools/lock-rules.js';

test('config/standards.json lists standards\' hosts, sorted, once each', () => {
  assert.ok(Array.isArray(hosts) && hosts.length > 0);
  for (const host of hosts) assert.match(host, /^[a-z0-9]+(-[a-z0-9]+)*\.spec\.whatwg\.org$/);
  assert.deepEqual(hosts, [...new Set(hosts)].sort());
});

test('wrangler.jsonc only routes listed hosts', () => {
  // wrangler.jsonc is JSON with comments, none of them inside strings.
  const text = fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const { routes } = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
  for (const route of routes) {
    assert.ok(route.custom_domain && hosts.includes(route.pattern), JSON.stringify(route));
  }
});

test('lock rules make each host\'s commit-snapshots/ and review-drafts/ write-once', () => {
  assert.deepEqual(lockRules(['b.spec.whatwg.org', 'a.spec.whatwg.org']).rules.map(rule => rule.prefix), [
    'a.spec.whatwg.org/commit-snapshots/', 'a.spec.whatwg.org/review-drafts/',
    'b.spec.whatwg.org/commit-snapshots/', 'b.spec.whatwg.org/review-drafts/',
  ]);
  assert.deepEqual(lockRules(hosts).rules[0], {
    id: `${hosts[0]}-commit-snapshots`, enabled: true, prefix: `${hosts[0]}/commit-snapshots/`,
    condition: { type: 'Indefinite' },
  });
});
