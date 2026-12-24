# The standards on Cloudflare

This directory serves the WHATWG standards' sites from a Cloudflare Worker in
front of one R2 bucket, replacing the "marquee" nginx droplet
(`debian/marquee/`) one standard at a time. See
[whatwg/misc-server#107](https://github.com/whatwg/misc-server/issues/107).

The standards it serves are listed in `config/standards.json`, which starts
with fullscreen.spec.whatwg.org and grows as standards move over. Everything
else (whatwg.org, html.spec.whatwg.org's redirects, the other sites) stays on
marquee for now; it will need more than the one behavior described here.

## Architecture

```
            ┌──────────────────────────── Cloudflare ────────────────────────────┐
 browser ──▶│ Always Use HTTPS ─▶ Worker whatwg-sites ──▶ R2 bucket whatwg-sites │
            │  (TLS, compression)       (src/)                                    │
            └────────────────────────────────────────────────────────────────────┘
```

- **One Worker**, `whatwg-sites` (the same name as the bucket), serves every
  host routed to it the same way, from the bucket. The routes (Custom
  Domains) are the hosts in `config/standards.json`.
- **One R2 bucket, `whatwg-sites`** (binding `BUCKET`), holds each site's
  files at `<host>/<path>`, mirroring marquee's `/var/www/<host>/<path>`:
  ```
  fullscreen.spec.whatwg.org/index.html
  fullscreen.spec.whatwg.org/commit-snapshots/<sha>/index.html
  fullscreen.spec.whatwg.org/review-drafts/2024-06/index.html
  ```
  R2 has no directories: a directory exists if any key starts with
  `<host>/<dir>/`. Deploys write it with whatwg/deploy (see
  [Deploys](#deploys-phase-3)).
- **Snapshots are write-once**: R2
  [bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/)
  rules with indefinite retention for each listed host's `commit-snapshots/`
  and `review-drafts/`. See [Snapshot lock rules](#snapshot-lock-rules).

Files:

| Path | What |
| --- | --- |
| `config/standards.json` | The standards the Worker serves |
| `wrangler.jsonc` | Worker config: R2 binding and routes |
| `src/index.js` | Worker entry point; passes the bucket and caches to the handler |
| `src/handler.js` | Request handling: files, listings, errors, headers, caching |
| `src/types.js` | Content types |
| `src/path.js` | URI decoding/normalization, extensions, escaping |
| `src/listing.js` | fancyindex-style directory listings |
| `tools/lock-rules.js` | The lock rules for the listed hosts |
| `tools/try-local.js` | Seed local R2 from production and compare (see below) |
| `test/*.test.js` | Unit tests and the offline replay of `../test/` |

The handler takes the bucket and caches as arguments, so all of it runs
under Node in tests with in-memory fakes.

### Request handling

The Worker serves the standards the way marquee's nginx does:

1. **Host.** From the request URL, that is the `Host` header. Only hosts with
   a Custom Domain reach the Worker.
2. **Path.** Percent-decoded (`%2F` counts as `/`), slashes merged, dot
   segments resolved. Invalid escapes and `..` above the root get `400`.
3. Methods other than GET and HEAD get `405`.
4. **Files.** The R2 key is `<host><path>`; the query string is ignored.
   - A path ending in `/` serves its `index.html`, or else a directory
     listing.
   - A path without a trailing slash that has no object but has objects under
     `path/` gets `301` to `path/`, keeping the query string. To avoid R2 list
     calls (Class A, 12.5 times the price of a read), this first checks for
     `path/index.html` with a `head`; then, if the last segment has a file
     extension, answers `404` without listing; only otherwise lists `path/`.
     With roughly 11% of requests being 404s, this matters for cost.
   - `bucket.get(key, { onlyIf: request.headers, range: request.headers })`
     gives `304`, `412` and `206` responses. Unsatisfiable ranges get `416`.
   - HEAD gets the same headers and no body.
5. **Content-Type** comes from the lowercased extension of the last path
   segment (`src/types.js`: the types marquee uses, Debian's nginx
   `mime.types` plus whatwg.conf's), else `application/octet-stream`; `.js`
   is always `text/javascript; charset=utf-8`. `text/html`, `text/xml`,
   `text/plain`, `text/vnd.wap.wml`, `application/javascript` and
   `application/rss+xml` get `; charset=utf-8`. The R2 object's own content
   type is ignored.
6. **Errors** get an nginx-style default page.
7. **Headers.** Every response, errors included, gets
   `Access-Control-Allow-Origin: *`,
   `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`
   and `X-Content-Type-Options: nosniff`. Fonts and images get
   `Cache-Control: max-age=604800` and `Expires`, for statuses 200, 201, 204,
   206, 301, 302, 303, 304, 307 and 308 only.

### Response cache

The Worker runs in front of Cloudflare's cache, so it caches responses itself
with the Cache API (a cache named `responses`), to avoid reading R2 (in one
region) for every request:

- Whole `GET` responses with status 200, 301, 302, 303, 307, 308, 404 or 410
  are cached per URL (host, path and query) for `RESPONSE_CACHE_SECONDS` = 60
  seconds, in each Cloudflare location separately.
- `HEAD` requests and conditional requests (`If-None-Match`,
  `If-Modified-Since`) are answered from the cached `GET` response, with `304`
  where it applies. Requests with `Range`, and other methods, always go to R2.
- The cached copy carries `Cache-Control: max-age=60` for the Cache API; the
  response's own `Cache-Control` (or its absence) is restored when serving it,
  so browsers see the same headers either way.
- There is no purge on deploy: a changed file can be served stale for up to 60
  seconds.
- Rendered directory listings have a separate cache (`listings`, 5 minutes),
  so a listing can be up to about 6 minutes old.

**Directory listings** imitate `fancyindex` with
`fancyindex_css_href https://resources.whatwg.org/nginx-fancyindex-whatwg.css`
and `fancyindex_exact_size off`: directories first, dotfiles hidden, sort by
name by default, `/commit-snapshots` by date (newest first) and
`/review-drafts` by name descending; `?C=N|S|M&O=A|D` changes the sort. File
dates come from `customMetadata.mtime` (where rclone stores the original
mtime), falling back to `uploaded`. A subdirectory's date is the newest date
of anything in it, so a listing lists every object under its prefix (paginated,
at most `MAX_LIST_CALLS` = 200 calls of 1000 objects).

## Tests

```sh
cd cloudflare
npm test             # node --test: unit tests + offline replay
npm run build        # bundle with wrangler (dry run; needs npm ci)
```

`npm test` and the tools only need Node.js 22 or later, no packages. The one
dependency is `wrangler` (a dev dependency, exact version in `package.json`,
kept current by Dependabot), needed for building, `wrangler dev` and deploying:
run `npm ci` first.

**Offline replay.** `test/replay.test.js` runs the production test suite
(`../test/{redirects,content-type,caching,cors,hsts,x-headers}.mjs`) against
the Worker without a network, for the listed hosts. It defines mocha's
`describe`/`specify` on top of `node:test` and replaces global `fetch` with a
call into the Worker. The bucket is a fake in which every key exists, except
keys with a path segment named `foo` (the 404 cases). Tests of `http:` URLs
(handled by "Always Use HTTPS") and of other hosts are skipped. The suite has
no fullscreen.spec.whatwg.org tests yet, so for now everything is skipped.

## Trying it locally

`wrangler dev` runs the Worker in workerd with a local R2 bucket, so it can be
tried without a Cloudflare account. `tools/try-local.js` fills local R2 with a
sample of production and compares the two:

```sh
cd cloudflare
npm ci                 # install wrangler
npm run local:seed     # copy a sample of production into local R2 (.wrangler/state)
npm run dev            # wrangler dev, on http://localhost:8787
# in another terminal:
npm run local:compare  # request the same URLs from production and locally, diff them
curl -i -H 'Host: fullscreen.spec.whatwg.org' http://localhost:8787/commit-snapshots/
```

The sample is every `https:` URL in `../test/*.mjs` for a listed host, each
listed host's front page, and its three newest commit snapshots and review
drafts. `local:compare` also requests each URL with `/foo` appended, and
compares the status and the `Location`, `Content-Type`, `Cache-Control`,
CORS, HSTS and nosniff headers. Expect anything not in the sample to be `404`
locally. Local R2 has no rclone mtimes, so listing dates are seeding times.

## Deploying

The Cloudflare account is `whatwg`, which should be in shared custody of the
people on admin@whatwg.org.

One-time setup (phase 2/4):

1. Create the R2 bucket `whatwg-sites` and apply the lock rules
   (`npm run lock-rules:apply`, see [Snapshot lock rules](#snapshot-lock-rules))
   before copying any snapshots into it.
2. In the whatwg.org zone, turn on **SSL/TLS → Edge Certificates → Always Use
   HTTPS** (the `http:` → `https:` 301s, replacing `http.conf`).
3. Connect whatwg/misc-server to the Worker with **Workers Builds**
   (Cloudflare's Git integration: Workers & Pages → whatwg-sites → Settings →
   Builds), so that every merge to `main` that touches `cloudflare/` deploys
   it. No Cloudflare token is stored in GitHub; Cloudflare's GitHub app reads
   the repository, and should be installed for misc-server and whatwg/deploy
   only.
   - Production branch: `main`. Non-production branch builds: **off**, so
     nothing but `main` is ever built with the account's settings.
   - Root directory: `cloudflare`. Build watch paths: `cloudflare/*`.
   - Build command: `npm ci && npm test`, so a failing test stops the
     deploy. Deploy command: `npx wrangler deploy`.
4. Set up [whatwg/deploy](https://github.com/whatwg/deploy), whose `sts`
   Worker gives deploys their upload credentials, the same way.

By hand, which Workers Builds makes unnecessary but which works the same:

```sh
npm ci   # once, installs wrangler
npm run deploy
```

The production Worker has `workers_dev: false`, and its `routes` in
`wrangler.jsonc` are its complete set of Custom Domains: wrangler replaces the
Worker's Custom Domains with them on every deploy (`override_scope`), so
don't add any in the dashboard. Without a terminal, as in Workers Builds, it
also replaces a host's existing DNS record without asking, so merging a new
route is that host's cutover. A Custom Domain needs the whatwg.org zone on
Cloudflare (phase 4); until then, deploys can't create
fullscreen.spec.whatwg.org's.

## Moving a standard over (phase 5)

Standards move one at a time, as Worker
[Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/),
once the whatwg.org zone is on Cloudflare (phase 4).

For each standard:

1. Add its host to `config/standards.json`, and once that's merged, apply the
   lock rules (`npm run lock-rules:apply`), so its snapshots are write-once.
2. Copy its files from marquee into R2 (rclone, keeping mtimes) and make sure
   its deploys write to R2 as well as marquee (phase 3).
3. Test it locally with `npm run dev` and `curl -H 'Host: <host>'
   http://localhost:8787/…`. To read the real bucket instead of local R2,
   add `"remote": true` to the R2 binding in `wrangler.jsonc` while testing
   (not tried yet).
4. Add the host to `routes` in `wrangler.jsonc` (a test checks that every
   route is listed):
   ```jsonc
   "routes": [
     { "pattern": "fullscreen.spec.whatwg.org", "custom_domain": true }
   ]
   ```
   and deploy. Cloudflare creates the DNS record and certificate for a Custom
   Domain, replacing the DNS-only record that points at marquee. (If a DNS
   record for the host already exists, Cloudflare may ask for it to be deleted
   first.)
5. Run `npm test` in `../test/` against production.

**Rollback:** remove the entry from `routes` and deploy (or detach the Custom
Domain in the dashboard), then restore the DNS-only A/AAAA record pointing at
marquee. marquee keeps serving until phase 6.

## Deploys (phase 3)

Today three places deploy to marquee with rsync over ssh using the `MARQUEE_*`
secrets: whatwg/whatwg.org's `deploy.sh`, the standards' shared
`resources.whatwg.org/build/deploy.sh` (through the spec-factory workflows),
and whatwg/html's workflow. In phase 3 each workflow also gets a deploy job,
after the build job, which uploads the build to R2 with
[whatwg/deploy](https://github.com/whatwg/deploy)'s action:

```yaml
jobs:
  build:
    permissions:
      contents: read
    steps:
    # ... build (and rsync to marquee, until phase 6), then:
    - uses: actions/upload-artifact@v7
      if: github.event_name == 'push' && github.ref == 'refs/heads/main'
      with: { name: site, path: dom.spec.whatwg.org, include-hidden-files: true, retention-days: 1 }
  deploy:
    needs: build
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    environment: production   # main only, and a reviewer approves each deploy
    permissions:
      id-token: write
    steps:
    - uses: whatwg/deploy@main
```

The action downloads the artifact, gets short-lived R2 credentials for the
repository's sites from the `sts` Worker in whatwg/deploy, in exchange for the
job's OIDC token, and runs its `upload.sh` with them. No upload secrets are
stored in GitHub, and the credentials never leave the action. The deploy job
is separate from the build job so that none of the build's tools and
dependencies (Bikeshed, npm packages, other actions) run while the credentials
exist, or can ask for an OIDC token: only the build job has the source and its
tools, and only the deploy job has `id-token: write`.

What a repository may deploy comes from its `site` custom property, which
only organization owners can set: a standard's host (e.g.
`fullscreen.spec.whatwg.org`), or `whatwg.org` for whatwg.org's sites
(whatwg.org, resources, spec, idea, images, n, lists and forums, a fixed list
in whatwg/deploy). A standard's artifact is its site, and whatwg.org's has a
directory per site, named after its host. Only a job in the `production`
environment, from `build.yml` on `main` of a repository with a `site`, gets
credentials. The environment allows only `main` and
requires a reviewer's approval for each deploy; spec-factory's
`factory.py --update-settings` sets it up for the standards (with their
editors as reviewers, who may approve their own deploys), and whatwg.org's
is set up by hand (with the organization's admins as reviewers, none of whom
may approve a deploy they triggered). See whatwg/deploy
for the details, the security checks and its setup.

Every site is synced with deletes: what the build no longer produces is
removed from R2, as whatwg.org's and html's rsync already do on marquee. The
standards' rsync never deleted, so their directories on marquee may hold
files their builds no longer produce, which the copy from marquee brings
along and their first R2 deploy deletes (see the rollout). Only new and changed files
are uploaded: `upload.sh` compares each file's MD5 with R2's ETag, which is
the MD5 for objects uploaded in one part (rclone's copy from marquee
included, below its 200 MiB multipart cutoff).

By hand, `upload.sh` from whatwg/deploy only needs an R2 API token in the
standard AWS variables:

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
       AWS_ENDPOINT_URL=https://<account ID>.r2.cloudflarestorage.com
make deploy                                   # in a standard: builds dom.spec.whatwg.org/
bash ../deploy/upload.sh --delete --dry-run dom.spec.whatwg.org   # what it would do
bash ../deploy/upload.sh --delete dom.spec.whatwg.org
```

**Snapshots.** `commit-snapshots/` and `review-drafts/` are locked, so any
attempt to overwrite an object there fails, even with identical content. A
rebuilt snapshot or review draft isn't always byte-for-byte the same, so
`upload.sh` uploads a file there only if its key isn't in R2 yet, whatever its
content, and never deletes there. A re-run deploy uploads nothing again, and
one that failed half-way through a new snapshot completes it. Never upload to
those directories another way (e.g. `aws s3 sync`), which can try to overwrite.

**Listing dates.** Directory listings use `customMetadata.mtime`, which
`upload.sh` doesn't set, so a file's date is when it was last uploaded: when
it last changed, since unchanged files aren't uploaded again, or its original
mtime from the copy from marquee with rclone, if it hasn't changed since. For commit snapshots, upload time and build time are nearly
the same.

### Rollout

The changes (each a branch `r2-upload`): the workflows of whatwg/whatwg.org
and whatwg/html, and spec-factory's `build.yml.template` (regenerating the
standards' repositories with `factory.py` then updates each `build.yml`).
Nothing else in those repositories changes. The deploy jobs fail if `sts`
refuses or can't be reached, so:

1. Create the bucket and apply the lock rules (phase 2).
2. In GitHub: rulesets protecting `main` and the `production` environment
   (spec-factory's `factory.py --update-settings --all` for the standards; by
   hand for whatwg.org: selected branch `main`, the organization's admins as
   required reviewers, "Prevent self-review" on, and "Allow administrators to
   bypass configured protection rules" off), and the
   `site` custom property (a string only editable by organization actors,
   included in OIDC tokens, set on each standard to its host and on
   whatwg.org to `whatwg.org`).
3. whatwg/deploy exists, with `main` protected and only the organization's
   admins with write access, and the `sts` Worker is deployed from it with
   Workers Builds.
4. For each standard, as it moves over (see
   [Moving a standard over](#moving-a-standard-over-phase-5)): copy its files
   from marquee into the bucket, check what its first deploy would delete
   with `upload.sh --delete --dry-run` of its latest build, and merge its
   workflow change.

Repositories that deploy to marquee today (from a code search for
`MARQUEE_DEPLOY_KEY` in whatwg):

```
whatwg/whatwg.org whatwg/html
whatwg/compat whatwg/compression whatwg/console whatwg/cookiestore whatwg/dom
whatwg/encoding whatwg/fetch whatwg/fs whatwg/fullscreen whatwg/hid
whatwg/infra whatwg/mimesniff whatwg/notifications whatwg/quirks whatwg/serial
whatwg/storage whatwg/streams whatwg/testutils whatwg/url whatwg/urlpattern
whatwg/webidl whatwg/websockets whatwg/xhr
```

Directories on marquee without a deploying repository, to copy once when
their sites move: books.idea, figures.idea, and whatever the inventory finds.

### Phase 6

Decommissioning marquee removes the rsync: from `resources.whatwg.org/build/deploy.sh`
and whatwg.org's `deploy.sh` (with their `SERVER*` variables), html's "Deploy"
step, and the `MARQUEE_*` secrets in the workflows and the repositories'
settings. `deploy.sh` then only builds, and could become `build.sh` (and
`make deploy` `make build` in spec-factory's Makefile template). Nothing
R2-related is on resources.whatwg.org, so nothing there needs removing.

## Snapshot lock rules

`tools/lock-rules.js` makes two rules per host in `config/standards.json`,
for example

```json
{"id":"fullscreen.spec.whatwg.org-commit-snapshots","enabled":true,"prefix":"fullscreen.spec.whatwg.org/commit-snapshots/","condition":{"type":"Indefinite"}}
```

R2 can't lock individual objects, only literal prefixes, which is why each
host needs its own (the limit is 1,000 rules). Apply them with

```sh
npm run lock-rules:apply   # writes dist/lock-rules.json, then wrangler r2 bucket lock set
```

which replaces all lock rules on the bucket with the ones for the listed
hosts. Run it whenever the list changes.

Things to know about the locks:

- They apply to existing objects as well as new ones, and take precedence over
  lifecycle rules.
- A bad snapshot can't be fixed or removed until someone with admin access
  disables its rule. The rules are not a compliance lock: an account admin can
  remove them. Deploys use temporary credentials with object read/write
  permission, derived from an R2 object read/write token, which (to be
  verified on the real account) can't change bucket settings.
- A bucket with lock rules can't be emptied.

## Differences from nginx

Intentional or unavoidable differences:

1. **HTTP → HTTPS** is done by Cloudflare's "Always Use HTTPS", not by the
   Worker. TLS, HTTP/2/3 and compression are Cloudflare's, so TLS versions,
   ciphers and `Content-Encoding` differ.
2. **ETag** is R2's (an MD5 or multipart hash), not nginx's `"mtime-size"`.
   Every ETag changes once at cutover.
3. **Last-Modified** is the rclone mtime (else the upload time). R2 evaluates
   `If-Modified-Since` against the upload time, so a request with only
   `If-Modified-Since` usually gets `200` rather than `304`. `If-None-Match`
   works normally, and browsers send both.
4. **Multiple ranges** (`Range: bytes=0-1,5-6`) get the whole object with
   `200` instead of `multipart/byteranges`.
5. **Directory listings** imitate fancyindex's markup, not byte for byte.
   Directory dates are the newest date of anything inside (nginx shows the
   directory's mtime). Listings are cached for 5 minutes. A directory with
   more than 200,000 objects below it shows `-` for the dates of
   subdirectories past that point; they sort as oldest. Empty directories don't exist in R2, so they are `404`
   instead of an empty listing.
6. **Location headers** of directory redirects come from the URL as Workers
   parsed it, with characters outside visible ASCII percent-encoded; nginx
   sends raw bytes.
7. **Directories with a period in their name** and no index file are `404`
   when requested without the trailing slash, instead of a `301` (see
   [Request handling](#request-handling)). No such directory exists on
   marquee.
8. **Paths with invalid UTF-8** (after decoding) can't name an R2 key, so they
   get `404`. nginx could serve such file names from disk.
9. **Methods.** nginx answers a POST to a missing file with `404` and to an
   existing one with `405`; the Worker answers `405` either way.
10. **Default error pages** end with `nginx` instead of `nginx/1.18.0`, and
    there is no `Server: nginx` header (Cloudflare sends `Server: cloudflare`).
11. **Deploys take up to a minute to show up.** Responses are cached for 60
    seconds per Cloudflare location (see [Response cache](#response-cache)),
    so a changed file can be served stale for that long; nginx serves the new
    file immediately. Browsers see the same `Cache-Control` as from nginx.

## Migration plan

- **Phase 0:** inventory marquee (logical size with hard links counted, file
  counts, traffic).
- **Phase 1 (this directory):** the Worker.
- **Phase 2:** create the bucket and apply the lock rules
  (`npm run lock-rules:apply`) so snapshots are write-once.
- **Phase 3:** deploys write to both marquee and R2.
- **Phase 4:** move the whatwg.org DNS zone from DigitalOcean to Cloudflare
  with DNS-only records. Then move `sts` from `sts.whatwg.workers.dev` to
  `sts.whatwg.org` (see whatwg/deploy).
- **Phase 5:** move standards over one at a time (see
  [Moving a standard over](#moving-a-standard-over-phase-5)), copying each one's
  files from marquee with rclone, keeping mtimes. The other sites follow
  later, with what they need beyond the standard behavior.
- **Phase 6:** decommission marquee (see [Phase 6](#phase-6)).

## Open questions

- Certificates for hostnames two levels deep like `dom.spec.whatwg.org`.
  Universal SSL only covers `whatwg.org` and `*.whatwg.org`, but Cloudflare's
  [Custom Domains docs](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
  say each Custom Domain gets its own certificate, which covers multi-level
  subdomains without Advanced Certificate Manager. Confirm with the first
  host cut over (fullscreen.spec.whatwg.org is a good candidate).
- The Cloudflare account (`whatwg`) exists. It should be in shared custody of
  the people on admin@whatwg.org. DigitalOcean (current DNS) and registrar
  access exist, so the zone move in phase 4 isn't blocked on access.
- Per-request limits on R2 operations for large listings
  (`/commit-snapshots/` on html.spec.whatwg.org has thousands of snapshot
  directories). `MAX_LIST_CALLS` may need tuning, or listings could be
  precomputed at deploy time.
- Whether R2 lock rules accept these rule IDs (host name plus directory, up
  to 46 characters) and whether `wrangler dev`'s local R2 enforces locks
  (probably not, so locks can only be tested on the real account).
- Backups (deferred). R2 has no object versioning or replication, so an
  overwritten or deleted object is gone, and lock rules only protect
  snapshots. The plan: a copy outside Cloudflare, so that losing the account
  doesn't lose the sites, in object storage that enforces versioning and a
  retention lock itself (e.g. AWS S3 with Object Lock), so that the copying job
  can only add versions. A scheduled GitHub Actions workflow runs
  `rclone sync` from R2; with AWS S3 or Google Cloud Storage it can write using
  GitHub OIDC, with no stored secret, and reading needs little protection
  (everything in the bucket is published). A lifecycle rule expires old
  versions after e.g. 90 days. Sizing waits for the phase 0 inventory.
