# marquee on Cloudflare

This directory replaces the "marquee" nginx droplet (`debian/marquee/`) with a
Cloudflare Worker in front of one R2 bucket. See
[whatwg/misc-server#107](https://github.com/whatwg/misc-server/issues/107).

This is phase 1 of the migration (see [Migration plan](#migration-plan)). No
host is served by the Worker yet.

## Architecture

```
            ┌──────────────────────────── Cloudflare ─────────────────────────────┐
 browser ──▶│ Always Use HTTPS ─▶ Worker whatwg-sites ───▶ R2 bucket whatwg-sites │
            │  (TLS, compression)  (src/, hosts.json)                             │
            └─────────────────────────────────────────────────────────────────────┘
```

- **One Worker**, `whatwg-sites` (the same name as the bucket), serves all 49 hosts in `debian/marquee/DOMAINS`.
  17 of them only redirect; the other 32 serve files.
- **One R2 bucket, `whatwg-sites`** (binding `BUCKET`), holds every host's
  files at `<host>/<path>`, mirroring marquee's `/var/www/<host>/<path>`:
  ```
  whatwg.org/index.html
  whatwg.org/404
  dom.spec.whatwg.org/index.html
  dom.spec.whatwg.org/commit-snapshots/<sha>/index.html
  dom.spec.whatwg.org/review-drafts/2024-06/index.html
  html.spec.whatwg.org/multipage/parsing.html
  forums.whatwg.org/bb3/viewtopic.php__f=3&p=8538
  ```
  The redirect-only hosts have no objects. R2 has no directories: a directory
  exists if any key starts with `<host>/<dir>/`.
- **Snapshots are write-once.** `config/lock-rules.json` has an R2
  [bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/)
  rule with indefinite retention for `<host>/commit-snapshots/` and
  `<host>/review-drafts/` of every host that serves files (64 rules; the limit
  is 1,000). Locked objects can't be overwritten or deleted. R2 can't lock
  individual objects, only prefixes, which is why there is one rule per host.
  See [Snapshot lock rules](#snapshot-lock-rules).
- **`config/hosts.json`** describes each host: redirects, `location` blocks,
  content types, error pages and headers. It is generated from the nginx
  config by `tools/nginx-to-json.js`.

Files:

| Path | What |
| --- | --- |
| `wrangler.jsonc` | Worker config: R2 binding and routes |
| `src/index.js` | Worker entry point; passes the bucket and cache to the handler |
| `src/handler.js` | Request handling (redirects, files, error pages, headers) |
| `src/locations.js` | nginx `location` matching |
| `src/path.js` | URI decoding/normalization, extensions, escaping |
| `src/listing.js` | fancyindex-style directory listings |
| `tools/nginx-to-json.js` | nginx → `config/hosts.json` converter |
| `config/hosts.json` | Generated config (committed) |
| `tools/lock-rules.js` | `config/hosts.json` → `config/lock-rules.json` |
| `config/lock-rules.json` | Generated R2 lock rules for snapshots (committed) |
| `tools/try-local.js` | Seed local R2 from production and compare (see below) |
| `vendor/mime.types` | The `mime.types` marquee uses (see below) |
| `credentials/` | The `sts` Worker (security token service): upload credentials for deploys (see [Deploy credentials](#deploy-credentials)) |
| `tools/standards.js` | whatwg/sg's `db.json` → `credentials/standards.json`, run by wrangler when building `credentials/` |
| `test/*.test.js` | Unit tests and the offline replay of `../test/` |

The handler takes the bucket and cache as arguments, so all of it runs under
Node in tests with in-memory fakes.

### Request handling

The Worker reproduces what nginx does on marquee:

1. **Host.** From the request URL, that is the `Host` header. An unknown host
   gets `421`.
2. **Server-level `return`** (the redirect-only hosts) runs before anything
   else, for any method. `$request_uri` and `$1`–`$9` are substituted
   (non-participating captures are empty), and relative targets are made
   absolute with the request's host, like nginx's `absolute_redirect on`.
3. **Path.** Percent-decoded (`%2F` counts as `/`), slashes merged, dot
   segments resolved. Invalid escapes and `..` above the root get `400`.
4. **Location matching**, exactly as nginx does it: `=` exact match; else the
   longest prefix, which wins if it's `^~`; else the first matching regex
   (`~`, `~*`) in config order; else the longest prefix. `whatwg.conf` is
   included at the top of each server block, so its locations (including
   `~* \.js$`) come before each site's own regexes.
5. **Location `return`**: redirect, or for `return 410;` and similar, the
   error handling in step 9.
6. Methods other than GET and HEAD get `405`.
7. **Files.** The R2 key is `<host><path>`. The query string is ignored,
   except on forums.whatwg.org (below).
   - A path ending in `/` tries the `index` files (default `index.html`) as an
     internal redirect, which goes through location matching again, as in
     nginx. With no index file, `fancyindex on` gives a directory listing.
   - A path without a trailing slash that has no object but has objects under
     `path/` gets `301` to `path/`, keeping the query string. To avoid R2 list
     calls (Class A, 12.5 times the price of a read), this first checks for
     `path/index.html` with a `head`; then, if the last segment has a file
     extension, answers `404` without listing; only otherwise lists `path/`.
     With roughly 11% of requests being 404s, this matters for cost.
   - `bucket.get(key, { onlyIf: request.headers, range: request.headers })`
     gives `304`, `412` and `206` responses. Unsatisfiable ranges get `416`.
   - HEAD gets the same headers and no body.
8. **Content-Type.** The lowercased extension of the last path segment is
   looked up in the `types` in effect, then `default_type`: location overrides
   server overrides http level (`application/octet-stream`). `charset utf-8`
   appends `; charset=utf-8` only to nginx's default `charset_types`
   (`text/html`, `text/xml`, `text/plain`, `text/vnd.wap.wml`,
   `application/javascript`, `application/rss+xml`) and never to a type that
   already has parameters. The R2 object's own content type is ignored.
9. **Errors.** If the location has an `error_page` for the status (html.spec
   `404 /404.html`; whatwg.org `404 /404` and `410 /410`; lists `404 /404`),
   that URI is served through the normal pipeline with the original status,
   once (no recursion, like `recursive_error_pages off`). Otherwise an
   nginx-style default page.
10. **Headers.** Every response, errors included, gets
    `Access-Control-Allow-Origin: *`,
    `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`
    and `X-Content-Type-Options: nosniff`. `cache.conf` is applied: content
    types matching `font` or `image/` get `Cache-Control: max-age=604800` and
    `Expires`, for statuses 200, 201, 204, 206, 301, 302, 303, 304, 307 and
    308 only. html.spec.whatwg.org/print.pdf also gets
    `Content-Disposition: inline; filename=html-standard.pdf`.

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

**forums.whatwg.org** has three special things, which the converter recognizes
exactly: `location / { index index.php; }`, `location = / { return 301 /bb3/; }`,
and `location ~ \.php` with an `if` that strips a trailing `&?sid=[a-z0-9]*`
from the query with a permanent redirect (feature `strip-sid` in hosts.json),
followed by `try_files "${uri}__${args}" $uri =404`.

**Directory listings** imitate `fancyindex` with
`fancyindex_css_href https://resources.whatwg.org/nginx-fancyindex-whatwg.css`
and `fancyindex_exact_size off`: directories first, dotfiles hidden, sort by
name by default, `/commit-snapshots` by date (newest first) and
`/review-drafts` by name descending; `?C=N|S|M&O=A|D` changes the sort. File
dates come from `customMetadata.mtime` (where rclone stores the original
mtime), falling back to `uploaded`. A subdirectory's date is the newest date
of anything in it, so a listing lists every object under its prefix (paginated,
at most `MAX_LIST_CALLS` = 200 calls of 1000 objects). The rendered page is
cached with the Cache API for 5 minutes.

## nginx is the source of truth (until cutover)

While marquee is live, `debian/marquee/` is the source of truth. After changing
any of these:

- `debian/marquee/DOMAINS`
- `debian/marquee/nginx/sites/*.conf`
- `debian/marquee/nginx/conf/whatwg.conf`, `whatwg-headers.conf`, `cache.conf`

run

```sh
cd cloudflare
npm run convert   # writes config/hosts.json and config/lock-rules.json
```

and commit the updated files. CI (`.github/workflows/cloudflare.yml`) runs
`npm run check-config` and fails if either is out of date.

The converter fails on any directive it doesn't know, so a config change that
the Worker can't reproduce is caught in CI rather than in production. It
ignores `listen`, `ssl_*` and `gzip*`, which Cloudflare handles.
`nginx/conf/http.conf` (port 80 and ACME challenges) is not converted:
Cloudflare's "Always Use HTTPS" replaces it, and certbot, dhparam and fdupes
aren't needed.

**After cutover**, delete `debian/marquee/`, `tools/nginx-to-json.js`,
`vendor/mime.types` and the converter tests, and edit `config/hosts.json`
directly. Keep `tools/lock-rules.js` and its check, generating the rules from
`hosts.json`.

### `vendor/mime.types`

marquee runs Debian's nginx 1.18 package, which installs `/etc/nginx/mime.types`
from Debian's own packaging (`debian/conf/mime.types`), not upstream's
`conf/mime.types`. They differ: Debian's maps `.woff` to `application/font-woff`
(which production serves; see `test/content-type.mjs`) and has no `woff2`
entry, while upstream nginx has used `font/woff` since 1.15.x, including
`release-1.18.0`.

The vendored file was extracted from
`http://archive.ubuntu.com/ubuntu/pool/main/n/nginx/nginx-common_1.18.0-6ubuntu14_all.deb`
(SHA-256 `1237fe9680d22fe95adc0983d82ebfe08fad637797ef19fc35d4cb6867658e5d`),
Ubuntu jammy's package based on Debian's `1.18.0-6`, because deb.debian.org and
salsa.debian.org aren't reachable from the environment this was built in.
Ubuntu focal's `nginx-common_1.18.0-0ubuntu1.7` ships an identical file.
Debian bullseye's `1.18.0-6.1` is expected to be the same but was not checked
directly; comparing with `/etc/nginx/mime.types` on marquee would settle it.

## Tests

```sh
cd cloudflare
npm test             # node --test: unit tests + offline replay
npm run check-config # hosts.json up to date?
npm run build        # bundle with wrangler (dry run; needs npm ci)
```

`npm test` and the tools only need Node.js 22 or later, no packages. The one
dependency is `wrangler` (a dev dependency, exact version in `package.json`,
kept current by Dependabot), needed for building, `wrangler dev` and deploying:
run `npm ci` first.

**Offline replay.** `test/replay.test.js` runs the production test suite
(`../test/{redirects,content-type,caching,cors,hsts,x-headers}.mjs`) against
the Worker without a network. It defines mocha's `describe`/`specify` on top of
`node:test` and replaces global `fetch` with a call into the Worker. The bucket
is a fake in which every key exists, except keys with a path segment named
`foo` (the 404 cases). Tests of `http:` URLs (handled by "Always Use HTTPS") and
of hosts marquee doesn't serve (blog, wiki, participate, build) are skipped, as
is `certs.mjs`. `../test/` is unchanged.

Result at the time of writing: 315 pass, 0 fail, 99 skipped (90 `http:`,
9 for other hosts).

## Trying it locally

`wrangler dev` runs the Worker in workerd with a local R2 bucket, so it can be
tried without a Cloudflare account. `tools/try-local.js` fills local R2 with a
sample of production and compares the two:

```sh
cd cloudflare
npm ci                 # install wrangler
npm run local:seed     # copy ~180 production files into local R2 (.wrangler/state)
npm run dev            # wrangler dev, on http://localhost:8787
# in another terminal:
npm run local:compare  # request ~600 URLs from production and locally, diff them
curl -i -H 'Host: dom.spec.whatwg.org' http://localhost:8787/commit-snapshots/
```

The sample is every `https:` URL in `../test/*.mjs` for a host the Worker
serves, the error pages, print.pdf, forums.whatwg.org/bb3/, and the three
newest commit snapshots and review drafts of dom and url. `local:compare` also
requests each URL with `/foo` appended, and compares the status and the
`Location`, `Content-Type`, `Cache-Control`, `Content-Disposition`, CORS, HSTS
and nosniff headers. Expect print.pdf to differ (see
[Differences from nginx](#differences-from-nginx)), and anything not in the
sample to be `404` locally. Local R2 has no rclone mtimes, so listing dates are
seeding times.

## Deploying

The Cloudflare account is `whatwg`, which should be in shared custody of the
people on admin@whatwg.org.

One-time setup (phase 2/4):

1. Create the R2 bucket `whatwg-sites` and apply the lock rules
   (`npm run lock-rules:apply`, see [Snapshot lock rules](#snapshot-lock-rules))
   before copying any snapshots into it.
2. In the whatwg.org zone, turn on **SSL/TLS → Edge Certificates → Always Use
   HTTPS** (the `http:` → `https:` 301s, replacing `http.conf`).
3. Create an API token for deploys (Workers Scripts: Edit, Workers Routes: Edit,
   Account: Workers R2 Storage: Read) if deploys run from CI.
4. Set up the [upload credentials exchange](#deploy-credentials).

```sh
npm ci   # once, installs wrangler
npm run deploy               # whatwg-sites, serving the sites
npm run deploy:credentials   # sts, see Deploy credentials
```

The production Worker has `workers_dev: false` and starts with **no routes**,
so deploying it serves nothing until hosts are added.

## Cutover (phase 5)

Hosts move one at a time, as Worker
[Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
Do html.spec.whatwg.org last.

For each host:

1. Make sure R2 has the host's files and that deploys are writing to both
   marquee and R2 (phase 3).
2. Test it locally with `npm run dev` and `curl -H 'Host: <host>'
   http://localhost:8787/…`. To read the real bucket instead of local R2,
   add `"remote": true` to the R2 binding in `wrangler.jsonc` while testing
   (not tried yet).
3. Add the host to `routes` in `wrangler.jsonc`:
   ```jsonc
   "routes": [
     { "pattern": "dom.spec.whatwg.org", "custom_domain": true }
   ]
   ```
   and deploy. Cloudflare creates the DNS record and certificate for a Custom
   Domain, replacing the DNS-only record that points at marquee. (If a DNS
   record for the host already exists, Cloudflare may ask for it to be deleted
   first.)
4. Run `npm test` in `../test/` against production.

**Rollback:** remove the entry from `routes` and deploy (or detach the Custom
Domain in the dashboard), then restore the DNS-only A/AAAA record pointing at
marquee. marquee keeps serving until phase 6.

## Deploy scripts (phase 3)

Today three places deploy to marquee with rsync over ssh using the `MARQUEE_*`
secrets. In phase 3 they write to R2 too, with `aws s3 sync` (preinstalled on
GitHub's runners) against the R2 endpoint. Each script uploads whenever the
standard AWS variables are set (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
`AWS_ENDPOINT_URL`, and `AWS_SESSION_TOKEN` for temporary credentials), and
doesn't care where they came from. In GitHub Actions a step before the deploy
sets them (see [Deploy credentials](#deploy-credentials)); by hand, an R2 API
token does the same:

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
       AWS_ENDPOINT_URL=https://<account ID>.r2.cloudflarestorage.com
make deploy   # in a standard's repository
```

The upload itself:

```sh
aws s3 sync out/ "s3://whatwg-sites/$HOST/" \
  --exclude 'commit-snapshots/*' --exclude 'review-drafts/*'   # add --delete where rsync has it
```

Most files change with every build, so re-uploading unchanged ones costs
little.

- **whatwg/whatwg.org `deploy.sh`** uses `rsync --delete` for whatwg.org and
  other sites, including lists.whatwg.org (~88k files) and forums.whatwg.org
  (~4k files). Equivalent: sync each host to `whatwg-sites/<host>/` with
  `--delete`.
- **`resources.whatwg.org/build/deploy.sh`** (every Bikeshed spec, via the
  spec-factory workflows) syncs without `--delete`, and adds
  `commit-snapshots/<sha>/` and `review-drafts/<name>/`. Equivalent: sync the
  spec to `whatwg-sites/<host>/` without `--delete`, and upload new snapshot
  directories as below.
- **whatwg/html's workflow** syncs with `--delete` but excludes
  `commit-snapshots` and `review-drafts`, then syncs those separately.
  Equivalent: the same. The excludes are now required: deleting a locked
  object fails, which would fail the sync.

**Snapshots.** `commit-snapshots/` and `review-drafts/` are locked, so any
attempt to overwrite an object there fails, even with identical content, and
`aws s3 sync` would try whenever the local file looks newer. Upload only the
new snapshot directory, and skip it if it already exists (a re-run deploy for
the same commit, or a review draft that is rebuilt on every deploy, which needs
checking in `deploy.sh`):

```sh
dest="s3://whatwg-sites/$HOST/commit-snapshots/$SHA/"
if [ -z "$(aws s3 ls "$dest")" ]; then
  aws s3 sync "out/commit-snapshots/$SHA/" "$dest"
fi
```

Never sync the whole `commit-snapshots/` or `review-drafts/` directory. If a
deploy fails half-way through a new snapshot, the files already uploaded are
locked; rerunning the same `sync` only uploads the missing ones as long as the
local files aren't newer, so a retry may need the lock rule disabled briefly.
For a stricter guard, upload with `aws s3api put-object --if-none-match '*'`
per file, which R2 supports
([conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)).

**Listing dates.** Directory listings use `customMetadata.mtime`, which
`aws s3 sync` doesn't set, so dates are upload times (the bulk copy from
marquee with rclone in phase 2 keeps the original mtimes). For commit
snapshots, upload time and build time are nearly the same.

### Rollout

The changes (each a branch `r2-upload`):

- **whatwg/whatwg.org**: `deploy.sh` (whatwg.org, resources, spec, idea,
  images, n, lists and forums, with `--delete`), the shared
  `resources.whatwg.org/build/deploy.sh` (every Bikeshed standard, no deletes,
  snapshots and review drafts uploaded once) and the workflow.
- **whatwg/spec-factory**: `build.yml.template` gives the job
  `id-token: write` and gets the credentials before `make deploy`.
  Regenerating the standards' repositories with `factory.py` then updates each
  `build.yml`.
- **whatwg/html**: getting the credentials and an "Upload to R2" step after the
  rsync.

The deploy scripts skip the upload when no credentials are set, but the
workflow step that gets them fails if `sts` refuses or can't be reached. So:

1. Protect `main` with rulesets: spec-factory's
   `factory.py --update-settings --all` for the standards; by hand for
   whatwg.org.
2. Deploy `sts`, see [Deploy credentials](#deploy-credentials), and merge
   this directory (the workflows use `credentials/action.yml` from misc-server's
   `main`).
3. Merge whatwg.org (it deploys the shared `deploy.sh` to resources.whatwg.org,
   which the standards download), html and spec-factory, and regenerate the
   standards.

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

Directories on marquee without a deploying repository, to copy once in phase 2:
books.idea, figures.idea, and whatever the inventory finds. hid and serial
deploy to marquee, and bluetooth, nfc and usb have directories there, but none
of the five is in `debian/marquee/DOMAINS`, so neither nginx nor the Worker
serves them until a site config is added (which `npm run convert` picks up,
lock rules included).

### Deploy credentials

No upload secrets are stored in GitHub. A job that deploys gets an OIDC token
from GitHub Actions (a JWT, signed by GitHub, saying which repository, branch,
event and workflow file the job runs), and exchanges it with a second Worker,
`sts` (a security token service) in [`credentials/`](credentials/), for R2
credentials that expire after an hour and can only write that repository's
hostnames in the bucket. The deploy scripts only see the resulting `AWS_*`
variables, the same as with an R2 API token by hand.

The exchange is a composite action, [`credentials/action.yml`](credentials/action.yml),
run as a step before the deploy:

```yaml
permissions:
  contents: read
  id-token: write
steps:
# ... checkout and build ...
- uses: whatwg/misc-server/cloudflare/credentials@main
  if: github.ref == 'refs/heads/main'
  # whatwg/whatwg.org only:
  # with:
  #   hosts: whatwg.org *.whatwg.org
- run: make deploy
```

`github.ref` is `refs/pull/…/merge` for pull requests, so they skip the step
and deploy nothing.

The Worker gives credentials only when all of these hold, by exact comparison
(see `credentials/src/credentials.js`):

- the token is signed by GitHub Actions' key, for the audience `whatwg-sites`,
  and is at most 15 minutes old;
- the repository's owner is `whatwg`, by name and by ID (so a future account
  with that name doesn't match);
- the repository is `whatwg.org`, or `<name>` where `<name>.spec.whatwg.org`
  is a standard in whatwg/sg's `db.json`;
- the ref is the branch `refs/heads/main`, and the event is `push`,
  `workflow_dispatch` or `repository_dispatch` (not `pull_request_target`,
  whose runs also have the ref `main`);
- the workflow is `.github/workflows/build.yml` from that repository's `main`;
- the runner is GitHub-hosted.

Every GitHub repository's jobs get tokens from the same issuer, so these checks
are what keeps everyone else out. `test/credentials.test.js` tries forged and
hostile tokens against them. Every issued and refused request is logged (in the
Worker's logs, with the repository and run ID).

What is trusted is `main` itself: anything merged there can deploy, so
protecting `main` (spec-factory's rulesets for the standards, by hand for
whatwg.org) is what makes "deployed" mean "reviewed".

The hostnames follow from the repository: a standard's `whatwg/<name>` can only
write `<name>.spec.whatwg.org/`. `whatwg/whatwg.org` writes `whatwg.org` and
one-level `*.whatwg.org` hosts, and names the ones it wants in the request (its
directory names, as R2 can't scope credentials to a wildcard), never
`*.spec.whatwg.org`.

The list of standards is read from whatwg/sg's `db.json` at build time:
wrangler runs `tools/standards.js` before building this Worker, which writes
`credentials/standards.json` (not committed). So a new standard can deploy once
it's in `db.json` and this Worker has been deployed again
(`npm run deploy:credentials`, or retrying the latest build in Workers Builds,
since a change to whatwg/sg doesn't trigger one). Nothing is needed in GitHub.

One-time setup, in the `whatwg` Cloudflare account:

1. Create an R2 API token with **Object Read & Write** on `whatwg-sites` only.
   This is the parent the temporary credentials are derived from: they can't
   exceed it, and revoking it revokes all of them. Only its access key ID is
   needed, not the secret access key.
2. Create a Cloudflare API token that can create R2 temporary credentials
   (Account: Workers R2 Storage: Edit, to be narrowed if Cloudflare documents
   a smaller permission). Whether the R2 token's own token value works here is
   untested.
3. Set the Worker's secrets and deploy it:

   ```sh
   npx wrangler secret put ACCOUNT_ID -c credentials/wrangler.jsonc
   npx wrangler secret put API_TOKEN -c credentials/wrangler.jsonc
   npx wrangler secret put PARENT_ACCESS_KEY_ID -c credentials/wrangler.jsonc
   npm run deploy:credentials
   ```

   It is served at `https://sts.whatwg.workers.dev/`, the default `url` of
   `credentials/action.yml`. Once the whatwg.org zone is on Cloudflare
   (phase 4), it moves to `https://sts.whatwg.org/`: add that as a Custom
   Domain in `credentials/wrangler.jsonc`, change the default `url` in
   `action.yml` (workflows use the action from `main`, so that's the only
   client change), then turn off `workers_dev`.

Only `main` may deploy this Worker. A version built from any other branch would
run with the real secrets, so if deploys go through Workers Builds, turn off
non-production branch builds. Both Workers also have `preview_urls: false`, so
a version that was uploaded but not deployed isn't reachable.

To be verified on the real account: that `aws s3 sync` and `aws s3 ls` work
with prefix-scoped credentials (they list the bucket with a prefix), and that
credentials scoped to `whatwg.org/` can't write `dom.spec.whatwg.org/`.

## Snapshot lock rules

`npm run lock-rules` (also run by `npm run convert`) writes
`config/lock-rules.json` from `config/hosts.json`: two rules per host that
serves files, for example

```json
{"id":"dom.spec.whatwg.org-commit-snapshots","enabled":true,"prefix":"dom.spec.whatwg.org/commit-snapshots/","condition":{"type":"Indefinite"}}
```

CI checks that the file is up to date, so adding a host to `DOMAINS` (or, after
cutover, to `hosts.json`) without regenerating the rules fails CI. Apply them
with

```sh
npm run lock-rules:apply   # wrangler r2 bucket lock set whatwg-sites --file config/lock-rules.json
```

which replaces all lock rules on the bucket, so the committed file is the
complete set. Run it whenever the file changes, before deploying snapshots for
a new host.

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

1. **print.pdf keeps the standard headers.** In nginx, an `add_header` in a
   location drops all inherited `add_header`s, so production serves
   html.spec.whatwg.org/print.pdf without CORS, HSTS or nosniff. The Worker
   adds the location's `Content-Disposition` on top of the standard headers.
2. **HTTP → HTTPS** is done by Cloudflare's "Always Use HTTPS", not by the
   Worker. TLS, HTTP/2/3 and compression are Cloudflare's, so TLS versions,
   ciphers and `Content-Encoding` differ.
3. **ETag** is R2's (an MD5 or multipart hash), not nginx's `"mtime-size"`.
   Every ETag changes once at cutover.
4. **Last-Modified** is the rclone mtime (else the upload time). R2 evaluates
   `If-Modified-Since` against the upload time, so a request with only
   `If-Modified-Since` usually gets `200` rather than `304`. `If-None-Match`
   works normally, and browsers send both.
5. **Multiple ranges** (`Range: bytes=0-1,5-6`) get the whole object with
   `200` instead of `multipart/byteranges`.
6. **Directory listings** imitate fancyindex's markup, not byte for byte.
   Directory dates are the newest date of anything inside (nginx shows the
   directory's mtime). Listings are cached for 5 minutes. A directory with
   more than 200,000 objects below it shows `-` for the dates of
   subdirectories past that point; they sort as oldest. Empty directories don't exist in R2, so they are `404`
   instead of an empty listing.
7. **Location headers and `$request_uri`.** `$request_uri` comes from the URL
   as Workers parsed it, which has dot segments resolved and some characters
   percent-encoded, where nginx uses the raw request line. Location values
   with spaces or non-ASCII are percent-encoded; nginx sends raw bytes.
8. **Directories with a period in their name** and no index file are `404`
   when requested without the trailing slash, instead of a `301` (see
   [Request handling](#request-handling)). No such directory exists on
   marquee.
9. **Paths with invalid UTF-8** (after decoding) can't name an R2 key, so they
   get `404`. nginx could serve such file names from disk.
10. **Methods.** nginx answers a POST to a missing file with `404` and to an
   existing one with `405`; the Worker answers `405` either way. Redirects
   apply to every method in both.
11. **Default error pages** end with `nginx` instead of `nginx/1.18.0`, and
    there is no `Server: nginx` header (Cloudflare sends `Server: cloudflare`).
12. **Unknown hosts** get `421`. With Custom Domains, only configured hosts
    reach the Worker.
13. **Deploys take up to a minute to show up.** Responses are cached for 60
    seconds per Cloudflare location (see [Response cache](#response-cache)),
    so a changed file can be served stale for that long; nginx serves the new
    file immediately. Browsers see the same `Cache-Control` as from nginx.

## Migration plan

- **Phase 0:** inventory marquee (logical size with hard links counted, file
  counts, traffic).
- **Phase 1 (this directory):** the Worker.
- **Phase 2:** create the bucket and apply `config/lock-rules.json` so
  snapshots are write-once. Bulk-copy with rclone, keeping mtimes. Check how
  rclone should treat symlinks and hard links on marquee.
- **Phase 3:** deploys write to both marquee and R2.
- **Phase 4:** move the whatwg.org DNS zone from DigitalOcean to Cloudflare
  with DNS-only records. Then move `sts` from `sts.whatwg.workers.dev` to
  `sts.whatwg.org` (see [Deploy credentials](#deploy-credentials)).
- **Phase 5:** cut over one host at a time, html.spec last.
- **Phase 6:** decommission marquee.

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
- Whether Debian bullseye's `mime.types` is identical to the vendored one
  (see above).
