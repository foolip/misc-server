import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
import { handle, prefixesFor, standardHosts, ISSUER } from '../credentials/src/credentials.js';

// A db.json as whatwg/sg has it, reduced to what standardHosts() reads.
const DB = { workstreams: [
  { standards: [{ href: 'https://dom.spec.whatwg.org/' }, { href: 'https://fullscreen.spec.whatwg.org/' }] },
  { standards: [{ href: 'https://html.spec.whatwg.org/multipage/' }] },
  { standards: [{ href: 'https://new-thing.spec.whatwg.org/' }] },
] };
const STANDARDS = standardHosts(DB);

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
    jwks,
    standards: STANDARDS,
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

  test('a standard may also name its host', async () => {
    const { calls, request } = setup();
    const response = await request(await sign(claims()), { body: '{"hosts": ["fullscreen.spec.whatwg.org"]}' });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].body.prefixes, ['fullscreen.spec.whatwg.org/']);
  });

  test('a standard only needs to be in db.json', async () => {
    const { calls, request } = setup();
    assert.equal((await request(await sign(claims({ repository: 'whatwg/new-thing' })))).status, 200);
    assert.deepEqual(calls[0].body.prefixes, ['new-thing.spec.whatwg.org/']);
  });

  test('whatwg.org gets the hosts it names (its directories)', async () => {
    const { calls, request } = setup();
    const hosts = ['whatwg.org', 'forums.whatwg.org', 'idea.whatwg.org', 'images.whatwg.org', 'lists.whatwg.org',
                   'n.whatwg.org', 'resources.whatwg.org', 'spec.whatwg.org'];
    const response = await request(await sign(claims({ repository: 'whatwg/whatwg.org' })),
                                   { body: JSON.stringify({ hosts }) });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].body.prefixes, hosts.map(h => `${h}/`));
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
    'a whatwg repository that isn\'t a standard in db.json': { repository: 'whatwg/sg' },
    'a repository name with a dot (not a standard)': { repository: 'whatwg/participate.whatwg.org' },
    'a repository name with an underscore': { repository: 'whatwg/__proto__' },
    'a repository name with uppercase': { repository: 'whatwg/DOM' },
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

  const badHosts = {
    'a standard naming another standard': ['whatwg/fullscreen', { hosts: ['dom.spec.whatwg.org'] }],
    'a standard naming its host and another': ['whatwg/fullscreen', { hosts: ['fullscreen.spec.whatwg.org', 'whatwg.org'] }],
    'a standard naming no hosts': ['whatwg/fullscreen', { hosts: [] }],
    'whatwg.org naming nothing': ['whatwg/whatwg.org', undefined],
    'whatwg.org naming no hosts': ['whatwg/whatwg.org', { hosts: [] }],
    'whatwg.org naming a standard': ['whatwg/whatwg.org', { hosts: ['whatwg.org', 'dom.spec.whatwg.org'] }],
    'whatwg.org naming two levels down': ['whatwg/whatwg.org', { hosts: ['books.idea.whatwg.org'] }],
    'whatwg.org naming another domain': ['whatwg/whatwg.org', { hosts: ['whatwg.org.evil.example'] }],
    'whatwg.org naming a lookalike': ['whatwg/whatwg.org', { hosts: ['evilwhatwg.org'] }],
    'whatwg.org naming a path': ['whatwg/whatwg.org', { hosts: ['whatwg.org/x'] }],
    'whatwg.org naming with a slash': ['whatwg/whatwg.org', { hosts: ['whatwg.org/'] }],
    'whatwg.org naming an empty host': ['whatwg/whatwg.org', { hosts: [''] }],
    'whatwg.org naming uppercase': ['whatwg/whatwg.org', { hosts: ['WHATWG.org'] }],
    'whatwg.org naming a host twice': ['whatwg/whatwg.org', { hosts: ['whatwg.org', 'whatwg.org'] }],
    'whatwg.org naming a non-string': ['whatwg/whatwg.org', { hosts: [1] }],
    'whatwg.org naming too many hosts': ['whatwg/whatwg.org', { hosts: Array.from({ length: 21 }, (_, i) => `h${i}.whatwg.org`) }],
    'a body that isn\'t JSON': ['whatwg/whatwg.org', 'whatwg.org'],
    'a body with other keys': ['whatwg/whatwg.org', { hosts: ['whatwg.org'], prefixes: [''] }],
    'a body that is an array': ['whatwg/whatwg.org', ['whatwg.org']],
  };
  for (const [name, [repository, body]] of Object.entries(badHosts)) {
    test(name, async () => {
      const { calls, request } = setup();
      const init = body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) };
      const response = await request(await sign(claims({ repository })), init);
      assert.equal(response.status, 403);
      assert.equal(calls.length, 0);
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
      { jwks, standards: STANDARDS, fetch: async () => assert.fail(), log: () => {} });
    assert.equal(response.status, 500);
    assert.equal(calls.length, 0);
  });
});

describe('prefixesFor', () => {
  test('only gives prefixes ending in a hostname and /', () => {
    for (const [repository, hosts] of [['whatwg/dom', undefined], ['whatwg/whatwg.org', ['whatwg.org', 'n.whatwg.org']]]) {
      for (const p of prefixesFor(claims({ repository }), hosts, STANDARDS)) {
        assert.match(p, /^([a-z0-9-]+\.)+[a-z]+\/$/);
      }
    }
  });
});

describe('standardHosts', () => {
  test('reads each standard\'s hostname, including html\'s /multipage/ href', () => {
    assert.deepEqual([...STANDARDS].sort(), ['dom.spec.whatwg.org', 'fullscreen.spec.whatwg.org',
                                             'html.spec.whatwg.org', 'new-thing.spec.whatwg.org']);
  });

  test('ignores hrefs that aren\'t https://*.spec.whatwg.org', () => {
    const hosts = standardHosts({ workstreams: [{ standards: [
      { href: 'https://dom.spec.whatwg.org/' }, { href: 'http://x.spec.whatwg.org/' },
      { href: 'https://whatwg.org/' }, { href: 'https://evil.example/x.spec.whatwg.org' },
      { href: 'https://x.spec.whatwg.org.evil.example/' },
    ] }] });
    assert.deepEqual([...hosts], ['dom.spec.whatwg.org']);
  });

  test('throws for a db.json without standards', () => {
    for (const db of [{}, { workstreams: [] }, { workstreams: [{}] }, { workstreams: [{ standards: [{}] }] }]) {
      assert.throws(() => standardHosts(db));
    }
  });
});
