// Entry point of the whatwg-sites-credentials Worker. See ../../README.md
// ("Deploy credentials").

import { createRemoteJWKSet } from 'jose';
import config from '../repos.json' with { type: 'json' };
import { handle, ISSUER } from './credentials.mjs';

// Fetched on first use and cached for the isolate's lifetime; refetched when a
// token names a key ID it doesn't have.
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`));

export default {
  async fetch(request, env) {
    return handle(request, env, {
      repositories: config.repositories,
      jwks,
      fetch: (...args) => fetch(...args),
      log: entry => console.log(JSON.stringify(entry)),
    });
  },
};
