// Cloudflare Worker entry point for the standards' sites. See ../README.md.

import { handle } from './handler.js';

export default {
  async fetch(request, env, ctx) {
    return handle(request, {
      bucket: env.BUCKET,
      listingCache: await caches.open('listings'),
      responseCache: await caches.open('responses'),
      waitUntil: p => ctx.waitUntil(p),
    });
  },
};
