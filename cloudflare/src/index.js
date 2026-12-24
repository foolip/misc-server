// Cloudflare Worker entry point for the standards' sites. See ../README.md.

import hosts from '../config/standards.json' with { type: 'json' };
import { handle } from './handler.js';

export default {
  async fetch(request, env, ctx) {
    return handle(request, {
      hosts,
      bucket: env.BUCKET,
      listingCache: await caches.open('listings'),
      responseCache: await caches.open('responses'),
      waitUntil: p => ctx.waitUntil(p),
    });
  },
};
