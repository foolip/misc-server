// Exchanges a GitHub Actions OIDC token for short-lived R2 credentials that
// can only write the key prefixes of the repository the job runs in. See
// ../../README.md ("Deploy credentials").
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
const PREFIX = /^([a-z0-9-]+\.)+[a-z]+\/$/;

export class Refused extends Error {}

// Returns the key prefixes the token's job may write, or throws Refused.
export function prefixesFor(claims, repositories) {
  if (claims.repository_owner !== OWNER || claims.repository_owner_id !== OWNER_ID) {
    throw new Refused(`${claims.repository} isn't a ${OWNER} repository`);
  }
  const name = typeof claims.repository === 'string' && claims.repository.startsWith(`${OWNER}/`)
    ? claims.repository.slice(OWNER.length + 1) : null;
  if (name === null || !Object.hasOwn(repositories, name)) {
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
  const prefixes = repositories[name];
  if (!Array.isArray(prefixes) || prefixes.length === 0 ||
      !prefixes.every(p => typeof p === 'string' && PREFIX.test(p))) {
    throw new Error(`bad prefixes for ${name} in repos.json`);
  }
  return prefixes;
}

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// deps: { repositories, jwks, fetch, log }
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
    prefixes = prefixesFor(claims, deps.repositories);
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
