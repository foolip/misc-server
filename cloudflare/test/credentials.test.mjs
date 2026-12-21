import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
import config from '../credentials/repos.json' with { type: 'json' };
import hosts from '../config/hosts.json' with { type: 'json' };
import { handle, prefixesFor, Refused, ISSUER } from '../credentials/src/credentials.mjs';

const ENV = {
  ACCOUNT_ID: 'acct',
  API_TOKEN: 'api-token',
  PARENT_ACCESS_KEY_ID: 'parent',
  BUCKET: 'whatwg-sites',
  AUDIENCE: 'whatwg-sites',
  TTL_SECONDS: '900',
};

// Claims as GitHub sets them for a push to main in whatwg/fullscreen.
function claims(overrides = {}) {
  const repository = overrides.repository ?? 'whatwg/fullscreen';
  return {
    repository,
    repository_owner: 'whatwg',
    repository_owner_id: '2226336',
    repository_id: '12345',
    ref: 'refs/heads/main',
    ref_type: 'branch',
    event_name: 'push',
    workflow_ref: `${repository}/.github/workflows/build.yml@refs/heads/main`,
    runner_environment: 'github-hosted',
    run_id: '1',
    run_attempt: '1',
    sha: 'abc',
    actor: 'foolip',
    ...overrides,
  };
}

let key, otherKey, jwks;
before(async () => {
  key = await generateKeyPair('RS256');
  otherKey = await generateKeyPair('RS256');
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(key.publicKey)), kid: 'k1', alg: 'RS256' }] });
});

async function sign(payload, { signingKey = key.privateKey, issuer = ISSUER, audience = 'whatwg-sites',
                                iat = Math.floor(Date.now() / 1000), exp = iat + 300, alg = 'RS256' } = {}) {
  let jwt = new SignJWT(payload).setProtectedHeader({ alg, kid: 'k1' }).setIssuedAt(iat).setExpirationTime(exp);
  if (issuer) jwt = jwt.setIssuer(issuer);
  if (audience) jwt = jwt.setAudience(audience);
  return jwt.sign(signingKey);
}

function setup(apiResponse = { success: true, result: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' } },
               apiStatus = 200) {
  const calls = [];
  const logs = [];
  const deps = {
    repositories: config.repositories,
    jwks,
    fetch: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(apiResponse), { status: apiStatus });
    },
    log: entry => logs.push(entry),
  };
  const request = (token, init = {}) => handle(new Request('https://x/', {
    method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, ...init,
  }), ENV, deps);
  return { calls, logs, request };
}

describe('issues credentials', () => {
  test('for a push to main, scoped to the repository\'s prefixes', async () => {
    const { calls, logs, request } = setup();
    const response = await request(await sign(claims()));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'whatwg-sites',
      prefixes: ['fullscreen.spec.whatwg.org/'],
      expiresInSeconds: 900,
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      sessionToken: 'ST',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acct/r2/temp-access-credentials');
    assert.equal(calls[0].init.headers.authorization, 'Bearer api-token');
    assert.deepEqual(calls[0].body, {
      bucket: 'whatwg-sites',
      parentAccessKeyId: 'parent',
      permission: 'object-read-write',
      prefixes: ['fullscreen.spec.whatwg.org/'],
      ttlSeconds: 900,
    });
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0].issued, ['fullscreen.spec.whatwg.org/']);
    assert.ok(!JSON.stringify(logs).includes('SK'), 'secrets are not logged');
  });

  test('whatwg.org gets its hosts, but not the standards\'', async () => {
    const { request } = setup();
    const body = await (await request(await sign(claims({ repository: 'whatwg/whatwg.org' })))).json();
    assert.ok(body.prefixes.includes('whatwg.org/'));
    assert.ok(body.prefixes.includes('resources.whatwg.org/'));
    assert.ok(!body.prefixes.some(p => p.endsWith('.spec.whatwg.org/')));
  });

  for (const event of ['workflow_dispatch', 'repository_dispatch']) {
    test(`for ${event} on main`, async () => {
      const { request } = setup();
      assert.equal((await request(await sign(claims({ event_name: event })))).status, 200);
    });
  }
});

describe('refuses', () => {
  const refused = {
    'another owner': { repository: 'evil/fullscreen', repository_owner: 'evil', repository_owner_id: '666' },
    'a renamed or recreated "whatwg" account': { repository_owner_id: '666' },
    'an owner ID as a number': { repository_owner_id: 2226336 },
    'a whatwg repository not in repos.json': { repository: 'whatwg/sg' },
    'a repository named like an object property': { repository: 'whatwg/__proto__' },
    'a repository named like another one\'s prefix': { repository: 'whatwg/fullscreen.spec.whatwg.org' },
    'a nested name': { repository: 'whatwg/fullscreen/x' },
    'a missing repository': { repository: undefined },
    'another branch': { ref: 'refs/heads/evil' },
    'a branch named like main': { ref: 'refs/heads/main2' },
    'a tag named main': { ref: 'refs/tags/main', ref_type: 'tag' },
    'a pull request': { ref: 'refs/pull/1/merge', event_name: 'pull_request' },
    'pull_request_target (ref is main)': { event_name: 'pull_request_target' },
    'schedule': { event_name: 'schedule' },
    'another workflow file': { workflow_ref: 'whatwg/fullscreen/.github/workflows/evil.yml@refs/heads/main' },
    'a workflow from another branch': { workflow_ref: 'whatwg/fullscreen/.github/workflows/build.yml@refs/heads/evil' },
    'a reusable workflow from another repository': { workflow_ref: 'evil/x/.github/workflows/build.yml@refs/heads/main' },
    'a self-hosted runner': { runner_environment: 'self-hosted' },
  };
  for (const [name, overrides] of Object.entries(refused)) {
    test(name, async () => {
      const { calls, logs, request } = setup();
      const response = await request(await sign(claims(overrides)));
      assert.equal(response.status, 403);
      assert.equal(calls.length, 0);
      assert.equal(logs.length, 1);
      assert.ok(logs[0].refused);
    });
  }

  const invalid = {
    'a token signed by another key': { signingKey: () => otherKey.privateKey },
    'another issuer': { issuer: 'https://evil.example' },
    'no issuer': { issuer: null },
    'another audience': { audience: 'sts.amazonaws.com' },
    'no audience': { audience: null },
    'an expired token': { iat: Math.floor(Date.now() / 1000) - 600, exp: Math.floor(Date.now() / 1000) - 300 },
    'an old token': { iat: Math.floor(Date.now() / 1000) - 3600, exp: Math.floor(Date.now() / 1000) + 300 },
  };
  for (const [name, options] of Object.entries(invalid)) {
    test(name, async () => {
      const { calls, request } = setup();
      const opts = { ...options };
      if (typeof opts.signingKey === 'function') opts.signingKey = opts.signingKey();
      const response = await request(await sign(claims(), opts));
      assert.equal(response.status, 401);
      assert.equal(calls.length, 0);
    });
  }

  test('an unsigned token (alg none)', async () => {
    const { calls, request } = setup();
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = `${b64({ alg: 'none' })}.${b64({ ...claims(), iss: ISSUER, aud: 'whatwg-sites', iat: now, exp: now + 300 })}.`;
    assert.equal((await request(token)).status, 401);
    assert.equal(calls.length, 0);
  });

  test('a token with its claims changed after signing', async () => {
    const { calls, request } = setup();
    const [header, , signature] = (await sign(claims({ repository: 'evil/x', repository_owner: 'evil' }))).split('.');
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ ...claims(), iss: ISSUER, aud: 'whatwg-sites', iat: now, exp: now + 300 })).toString('base64url');
    assert.equal((await request(`${header}.${payload}.${signature}`)).status, 401);
    assert.equal(calls.length, 0);
  });

  test('no token', async () => {
    const { calls, request } = setup();
    assert.equal((await request(null)).status, 401);
    assert.equal(calls.length, 0);
  });

  test('GET', async () => {
    const { calls, request } = setup();
    assert.equal((await request(await sign(claims()), { method: 'GET' })).status, 405);
    assert.equal(calls.length, 0);
  });
});

describe('failures', () => {
  test('the Cloudflare API refusing gives 502, without credentials', async () => {
    const { request } = setup({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403);
    const response = await request(await sign(claims()));
    assert.equal(response.status, 502);
    assert.equal((await response.json()).accessKeyId, undefined);
  });

  test('a missing secret gives 500, without calling the API', async () => {
    const { calls } = setup();
    const response = await handle(new Request('https://x/', { method: 'POST' }), { ...ENV, API_TOKEN: '' },
      { repositories: config.repositories, jwks, fetch: async () => assert.fail(), log: () => {} });
    assert.equal(response.status, 500);
    assert.equal(calls.length, 0);
  });

  test('bad prefixes in repos.json are an error, not a scope', () => {
    for (const prefixes of [[], [''], ['*'], ['whatwg.org'], ['/'], 'whatwg.org/', ['a.whatwg.org/../']]) {
      assert.throws(() => prefixesFor(claims(), { fullscreen: prefixes }), e => !(e instanceof Refused));
    }
  });
});

describe('repos.json', () => {
  test('every prefix is a hostname followed by /', () => {
    for (const [repo, prefixes] of Object.entries(config.repositories)) {
      assert.ok(prefixes.length > 0, repo);
      for (const p of prefixes) assert.match(p, /^([a-z0-9-]+\.)+[a-z]+\/$/, repo);
    }
  });

  test('no prefix is given to two repositories', () => {
    const seen = new Map();
    for (const [repo, prefixes] of Object.entries(config.repositories)) {
      for (const p of prefixes) {
        assert.ok(!seen.has(p), `${p} in ${repo} and ${seen.get(p)}`);
        seen.set(p, repo);
      }
    }
  });

  test('the Worker serves every prefix that is already configured', () => {
    // Hosts not served yet (hid, serial, ...) are allowed, but a typo in a
    // served one would show up as a host that isn't in hosts.json.
    const served = new Set(Object.keys(hosts.hosts));
    const unserved = Object.values(config.repositories).flat().map(p => p.slice(0, -1)).filter(h => !served.has(h));
    assert.deepEqual(unserved.sort(), ['bluetooth.spec.whatwg.org', 'hid.spec.whatwg.org', 'serial.spec.whatwg.org',
                                        'usb.spec.whatwg.org']);
  });
});
