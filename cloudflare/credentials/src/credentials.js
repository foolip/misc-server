// Exchanges a GitHub Actions OIDC token for short-lived R2 credentials that
// can only write the hostnames of the repository the job runs in. See
// ../../README.md ("Deploy credentials").
//
// A standard's repository whatwg/<name> writes <name>.spec.whatwg.org, if
// that is a standard in whatwg/sg's db.json when the Worker was deployed (see
// tools/standards.js).
// whatwg/whatwg.org writes whatwg.org and other one-level *.whatwg.org hosts,
// which it names in the request (its directory names), as R2 can't scope
// credentials to a wildcard.
//
// Every GitHub repository's jobs get tokens signed by the same issuer, so the
// claim checks below are all that keeps anyone else out. They are exact
// comparisons against fixed values, and anything unexpected is refused.

import { jwtVerify } from 'jose';

export const ISSUER = 'https://token.actions.githubusercontent.com';
export const OWNER = 'whatwg';
// The organization's ID doesn't change if an account with the name "whatwg"
// is ever created again.
export const OWNER_ID = '2226336';
export const BRANCH = 'refs/heads/main';
export const WORKFLOW = '.github/workflows/build.yml';
// pull_request_target is deliberately absent: its runs have ref main too, but
// are triggered by pull requests.
export const EVENTS = ['push', 'workflow_dispatch', 'repository_dispatch'];
export const PERMISSION = 'object-read-write';
export const SITE_REPOSITORY = 'whatwg.org';
const STANDARD_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SITE_HOST = /^([a-z0-9]+(-[a-z0-9]+)*\.)?whatwg\.org$/;
const MAX_HOSTS = 20;
export const DB_URL = 'https://raw.githubusercontent.com/whatwg/sg/main/db.json';

export class Refused extends Error {}

// The hostnames of the standards in whatwg/sg's db.json, like
// "dom.spec.whatwg.org". Throws if db.json doesn't look as expected.
export function standardHosts(db) {
  const hosts = new Set();
  for (const workstream of db.workstreams) {
    for (const standard of workstream.standards) {
      const url = new URL(standard.href);
      if (url.protocol === 'https:' && url.hostname.endsWith('.spec.whatwg.org')) hosts.add(url.hostname);
    }
  }
  if (hosts.size === 0) throw new Error('no standards in db.json');
  return hosts;
}

// Returns the key prefixes the token's job may write, or throws Refused.
// `hosts` is what the request asked for, if anything; `standards` is the
// standards' hostnames, from standardHosts().
export function prefixesFor(claims, hosts, standards) {
  if (claims.repository_owner !== OWNER || claims.repository_owner_id !== OWNER_ID) {
    throw new Refused(`${claims.repository} isn't a ${OWNER} repository`);
  }
  const name = typeof claims.repository === 'string' && claims.repository.startsWith(`${OWNER}/`)
    ? claims.repository.slice(OWNER.length + 1) : null;
  if (name === null || (name !== SITE_REPOSITORY && !STANDARD_NAME.test(name))) {
    throw new Refused(`${claims.repository} doesn't deploy to whatwg-sites`);
  }
  if (claims.ref !== BRANCH || claims.ref_type !== 'branch') {
    throw new Refused(`only ${BRANCH} deploys, not ${claims.ref}`);
  }
  if (!EVENTS.includes(claims.event_name)) {
    throw new Refused(`${claims.event_name} events don't deploy`);
  }
  if (claims.workflow_ref !== `${claims.repository}/${WORKFLOW}@${BRANCH}`) {
    throw new Refused(`only ${WORKFLOW} deploys, not ${claims.workflow_ref}`);
  }
  if (claims.runner_environment !== 'github-hosted') {
    throw new Refused('only GitHub-hosted runners deploy');
  }
  if (name !== SITE_REPOSITORY) {
    const host = `${name}.spec.whatwg.org`;
    if (!standards.has(host)) {
      throw new Refused(`${host} isn't a standard in whatwg/sg's db.json`);
    }
    if (hosts !== undefined && !(hosts.length === 1 && hosts[0] === host)) {
      throw new Refused(`${claims.repository} can only write ${host}`);
    }
    return [`${host}/`];
  }
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_HOSTS ||
      new Set(hosts).size !== hosts.length) {
    throw new Refused(`${claims.repository} must name 1 to ${MAX_HOSTS} distinct hosts`);
  }
  for (const host of hosts) {
    if (typeof host !== 'string' || !SITE_HOST.test(host)) {
      throw new Refused(`${claims.repository} can't write ${host}`);
    }
  }
  return hosts.map(host => `${host}/`);
}

// The optional JSON body: {"hosts": ["whatwg.org", ...]}. Returns undefined
// for an empty body, or throws Refused.
async function requestedHosts(request) {
  const text = await request.text();
  if (text.trim() === '') return undefined;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refused('the body isn\'t JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => k !== 'hosts') || !Array.isArray(body.hosts)) {
    throw new Refused('the body must be {"hosts": [...]}');
  }
  return body.hosts;
}

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// deps: { jwks, standards, fetch, log }
// env: { ACCOUNT_ID, API_TOKEN, PARENT_ACCESS_KEY_ID, BUCKET, AUDIENCE, TTL_SECONDS }
export async function handle(request, env, deps) {
  if (request.method !== 'POST') {
    return json(405, { error: 'POST a GitHub Actions OIDC token as Authorization: Bearer <token>' });
  }
  for (const key of ['ACCOUNT_ID', 'API_TOKEN', 'PARENT_ACCESS_KEY_ID', 'BUCKET', 'AUDIENCE', 'TTL_SECONDS']) {
    if (!env[key]) {
      deps.log({ error: `${key} isn't set` });
      return json(500, { error: 'misconfigured' });
    }
  }

  const match = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match) return json(401, { error: 'no bearer token' });

  let claims;
  try {
    ({ payload: claims } = await jwtVerify(match[1], deps.jwks, {
      issuer: ISSUER,
      audience: env.AUDIENCE,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat'],
      maxTokenAge: '15m',
      clockTolerance: 30,
    }));
  } catch (e) {
    deps.log({ refused: 'invalid token', reason: e.code ?? e.message });
    return json(401, { error: `invalid token (${e.code ?? 'unknown'})` });
  }

  let prefixes;
  try {
    prefixes = prefixesFor(claims, await requestedHosts(request), deps.standards);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    deps.log({ refused: e.message, repository: claims.repository, run_id: claims.run_id, workflow_ref: claims.workflow_ref });
    return json(403, { error: e.message });
  }

  const ttlSeconds = Number(env.TTL_SECONDS);
  const response = await deps.fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/r2/temp-access-credentials`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.API_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        bucket: env.BUCKET,
        parentAccessKeyId: env.PARENT_ACCESS_KEY_ID,
        permission: PERMISSION,
        prefixes,
        ttlSeconds,
      }),
    });
  const result = await response.json().catch(() => null);
  const credentials = result?.result;
  if (!response.ok || !result?.success || !credentials?.accessKeyId || !credentials?.secretAccessKey ||
      !credentials?.sessionToken) {
    deps.log({ error: 'temp-access-credentials failed', status: response.status, errors: result?.errors });
    return json(502, { error: 'couldn\'t create credentials' });
  }

  deps.log({
    issued: prefixes, repository: claims.repository, run_id: claims.run_id,
    run_attempt: claims.run_attempt, sha: claims.sha, event: claims.event_name, actor: claims.actor,
  });
  return json(200, {
    endpoint: `https://${env.ACCOUNT_ID}.r2.cloudflarestorage.com`,
    bucket: env.BUCKET,
    prefixes,
    expiresInSeconds: ttlSeconds,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
  });
}
