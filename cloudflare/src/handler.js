// Request handling for the standards' sites, served from R2 the way marquee's
// nginx serves them: files, directory listings in the style of ngx-fancyindex,
// and the same headers.
//
// Everything that touches the outside world is passed in, so this runs both
// in the Workers runtime and under Node in tests:
//
//   handle(request, {
//     hosts,           // the hosts to serve (config/standards.json)
//     bucket,          // R2 bucket (or fake) with all files, keyed <host><path>
//     listingCache,    // optional Cache API object for rendered listings
//     responseCache,   // optional Cache API object for whole responses
//     waitUntil,       // optional ctx.waitUntil
//   })

import { BadRequest, parseTarget, escapePath, escapeHeaderValue, extension } from './path.js';
import { collectEntries, sortEntries, sortFromQuery, renderListing, objectDate } from './listing.js';
import { contentType, withCharset, maxAge } from './types.js';

export const LISTING_CACHE_SECONDS = 300;
// How long a response is reused, per URL and Cloudflare location, before R2
// is asked again. A deploy shows up everywhere within this time.
export const RESPONSE_CACHE_SECONDS = 60;
const CACHEABLE_STATUSES = new Set([200, 301, 302, 303, 307, 308, 404, 410]);
// The response's own Cache-Control, while the cached copy carries ours.
const ORIGINAL_CACHE_CONTROL = 'X-Whatwg-Original-Cache-Control';

// Statuses for which nginx applies `expires`.
const SAFE_STATUSES = new Set([200, 201, 204, 206, 301, 302, 303, 304, 307, 308]);

// On every response, whatever the status.
const HEADERS = [
  ['Access-Control-Allow-Origin', '*'],
  ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload'],
  ['X-Content-Type-Options', 'nosniff'],
];

const LISTING_CSS = 'https://resources.whatwg.org/nginx-fancyindex-whatwg.css';

// The default sort of listings, by path prefix; otherwise by name.
const LISTING_SORTS = [
  ['/commit-snapshots', 'date_desc'],
  ['/review-drafts', 'name_desc'],
];

const REASONS = {
  301: 'Moved Permanently',
  400: 'Bad Request',
  404: 'Not Found',
  405: 'Not Allowed',
  412: 'Precondition Failed',
  416: 'Requested Range Not Satisfiable',
};

export async function handle(request, deps) {
  const url = new URL(request.url);
  // The host from the request URL, i.e. the Host header.
  const host = url.hostname.toLowerCase();
  if (!deps.hosts.includes(host)) {
    return new Response(`Unknown host ${host}\n`, {
      status: 421,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // The response cache: whole GET responses per URL, for
  // RESPONSE_CACHE_SECONDS. HEAD and conditional requests are answered from
  // the cached GET response; range requests always go to R2.
  const cache = deps.responseCache;
  const method = request.method;
  if (!cache || (method !== 'GET' && method !== 'HEAD') || request.headers.has('range')) {
    return handleUncached(request, deps, url, host);
  }
  const key = new Request(`https://${host}${url.pathname}${url.search}`);
  const hit = await cache.match(key);
  if (hit) return fromCache(hit, request);
  const response = await handleUncached(request, deps, url, host);
  if (method === 'GET' && CACHEABLE_STATUSES.has(response.status)) {
    const put = cache.put(key, toCacheEntry(response.clone()));
    if (deps.waitUntil) deps.waitUntil(put);
    else await put;
  }
  return response;
}

function toCacheEntry(response) {
  const headers = new Headers(response.headers);
  headers.set(ORIGINAL_CACHE_CONTROL, response.headers.get('cache-control') ?? '');
  headers.set('Cache-Control', `max-age=${RESPONSE_CACHE_SECONDS}`);
  return new Response(response.body, { status: response.status, headers });
}

async function fromCache(hit, request) {
  const headers = new Headers(hit.headers);
  const original = headers.get(ORIGINAL_CACHE_CONTROL);
  headers.delete(ORIGINAL_CACHE_CONTROL);
  if (original) headers.set('Cache-Control', original);
  else headers.delete('Cache-Control');
  let status = hit.status;
  if (status === 200 && notModified(request.headers, headers)) status = 304;
  if (status === 304 || request.method === 'HEAD') {
    // Not awaited: cancelling one branch of a teed (cloned) body only
    // settles once every branch is cancelled.
    hit.body?.cancel().catch(() => {});
    return new Response(null, { status, headers });
  }
  return new Response(hit.body, { status, headers });
}

// If-None-Match (weak comparison), else If-Modified-Since, as in RFC 9110.
function notModified(requestHeaders, headers) {
  const inm = requestHeaders.get('if-none-match');
  const etag = headers.get('etag');
  if (inm !== null) {
    if (!etag) return false;
    const strip = t => t.trim().replace(/^W\//, '');
    return inm.split(',').some(t => t.trim() === '*' || strip(t) === strip(etag));
  }
  const ims = Date.parse(requestHeaders.get('if-modified-since') ?? '');
  const lastModified = Date.parse(headers.get('last-modified') ?? '');
  return Number.isFinite(ims) && Number.isFinite(lastModified) && lastModified <= ims;
}

async function handleUncached(request, deps, url, host) {
  const ctx = { deps, host, request, method: request.method, args: url.search.slice(1) };
  let uri;
  try {
    uri = parseTarget(url.pathname, ctx.args).uri;
  } catch (e) {
    if (e instanceof BadRequest) return specialResponse(ctx, 400);
    throw e;
  }
  if (ctx.method !== 'GET' && ctx.method !== 'HEAD') return specialResponse(ctx, 405);
  if (!uri.endsWith('/')) return serveFile(ctx, uri);
  if (await deps.bucket.head(keyFor(ctx, uri + 'index.html'))) return serveFile(ctx, uri + 'index.html');
  return listing(ctx, uri);
}

function keyFor(ctx, uri) {
  return ctx.host + uri;
}

function redirect(ctx, target) {
  // Relative targets get the scheme and host, as nginx's absolute_redirect.
  return specialResponse(ctx, 301, { Location: escapeHeaderValue(`https://${ctx.host}${target}`) });
}

// nginx's built-in page for a status.
function specialResponse(ctx, status, extraHeaders = {}) {
  const title = `${status} ${REASONS[status]}`;
  const body = `<html>\r\n<head><title>${title}</title></head>\r\n<body>\r\n` +
    `<center><h1>${title}</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n`;
  // nginx's charset filter skips 301 responses.
  const type = status === 301 ? 'text/html' : withCharset('text/html');
  return finish(ctx, status, type, body, extraHeaders);
}

// Adds the headers, and drops the body for HEAD.
function finish(ctx, status, type, body, extraHeaders = {}) {
  const headers = new Headers({ 'Content-Type': type, ...extraHeaders });
  applyHeaders(status, type, headers);
  return new Response(ctx.method === 'HEAD' || status === 304 ? null : body, { status, headers });
}

function applyHeaders(status, type, headers) {
  for (const [name, value] of HEADERS) headers.append(name, value);
  const seconds = SAFE_STATUSES.has(status) ? maxAge(type) : null;
  if (seconds !== null) {
    headers.set('Expires', new Date(Date.now() + seconds * 1000).toUTCString());
    headers.set('Cache-Control', `max-age=${seconds}`);
  }
}

// Serves the object for `uri`.
async function serveFile(ctx, uri) {
  const bucket = ctx.deps.bucket;
  const key = keyFor(ctx, uri);
  const request = ctx.request;
  // Only a single byte range is passed on to R2. Malformed and multi-range
  // requests get the whole object (nginx would send multipart/byteranges).
  const range = parseSingleRange(request.headers.get('range'));
  let obj;
  try {
    obj = await bucket.get(key, { onlyIf: request.headers, range: range ? request.headers : undefined });
  } catch (e) {
    if (!range) throw e;
    obj = await bucket.get(key, { onlyIf: request.headers });
    if (obj && 'body' in obj) {
      await obj.body.cancel();
      return specialResponse(ctx, 416, { 'Content-Range': `bytes */${obj.size}` });
    }
  }
  if (obj && 'body' in obj && range && !rangeSatisfiable(range, obj.size)) {
    await obj.body.cancel();
    return specialResponse(ctx, 416, { 'Content-Range': `bytes */${obj.size}` });
  }

  if (!obj) {
    // A directory without the trailing slash gets a redirect, keeping the
    // query. R2 has no directories, so check as cheaply as possible:
    if (await isDirectory(ctx, uri)) {
      return redirect(ctx, escapePath(uri) + '/' + (ctx.args ? `?${ctx.args}` : ''));
    }
    return specialResponse(ctx, 404);
  }

  const type = contentType(uri);
  const headers = new Headers();
  headers.set('Content-Type', type);
  const date = objectDate(obj);
  if (date) headers.set('Last-Modified', date.toUTCString());
  if (obj.httpEtag) headers.set('ETag', obj.httpEtag);

  let status = 200;
  let body = 'body' in obj ? obj.body : null;

  if (!('body' in obj)) {
    // A precondition failed.
    const h = request.headers;
    status = h.has('if-none-match') || h.has('if-modified-since') ? 304 : 412;
    if (status === 412) return specialResponse(ctx, 412);
  } else {
    headers.set('Accept-Ranges', 'bytes');
    if (range && obj.range) {
      const { offset, length } = resolveRange(obj.range, obj.size);
      status = 206;
      headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
      if (ctx.method === 'HEAD') headers.set('Content-Length', String(length));
    } else if (ctx.method === 'HEAD') {
      headers.set('Content-Length', String(obj.size));
    }
  }

  applyHeaders(status, type, headers);

  if (ctx.method === 'HEAD' || status === 304) {
    await body?.cancel?.();
    body = null;
  }
  return new Response(body, { status, headers });
}

function parseSingleRange(header) {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] !== '' && m[2] !== '' && Number(m[2]) < Number(m[1])) return null;
  return { start: m[1] === '' ? null : Number(m[1]), end: m[2] === '' ? null : Number(m[2]) };
}

function rangeSatisfiable(range, size) {
  if (range.start === null) return range.end > 0 && size > 0;
  return range.start < size;
}

// Whether `uri` (no trailing slash, no object of its own) is a directory,
// i.e. whether any key starts with `uri/`:
// 1. If it has an index file, yes. This is a head (a Class B operation, like
//    reads) and covers most directories.
// 2. If its last segment has an extension, assume not. No directory on
//    marquee has a period in its name, and this answers most 404s without a
//    list (a Class A operation, 12.5 times the price).
// 3. Otherwise list, for directories without an index file.
async function isDirectory(ctx, uri) {
  const bucket = ctx.deps.bucket;
  if (await bucket.head(keyFor(ctx, `${uri}/index.html`))) return true;
  if (extension(uri) !== '') return false;
  const children = await bucket.list({ prefix: keyFor(ctx, uri) + '/', limit: 1 });
  return children.objects.length > 0 || (children.delimitedPrefixes?.length ?? 0) > 0;
}

function resolveRange(range, size) {
  if ('suffix' in range && range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = range.offset ?? 0;
  const length = range.length ?? size - offset;
  return { offset, length };
}

async function listing(ctx, uri) {
  const defaultSort = LISTING_SORTS.find(([prefix]) => uri.startsWith(prefix))?.[1];
  const sort = sortFromQuery(ctx.args, defaultSort);
  const cache = ctx.deps.listingCache;
  const cacheKey = new Request(`https://${ctx.host}${escapePath(uri)}?fancyindex-sort=${sort}`);
  let html = null;
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) html = await hit.text();
  }
  if (html === null) {
    const entries = await collectEntries(ctx.deps.bucket, keyFor(ctx, uri));
    if (!entries) return specialResponse(ctx, 404);
    html = renderListing(uri, sortEntries(entries, sort), { cssHref: LISTING_CSS, exactSize: false });
    if (cache) {
      const put = cache.put(cacheKey, new Response(html, {
        headers: { 'Cache-Control': `max-age=${LISTING_CACHE_SECONDS}` },
      }));
      if (ctx.deps.waitUntil) ctx.deps.waitUntil(put);
      else await put;
    }
  }
  return finish(ctx, 200, withCharset('text/html'), html);
}
