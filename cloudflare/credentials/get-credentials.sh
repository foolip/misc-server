#!/bin/bash
# Run by action.yml in a GitHub Actions job: exchanges the job's OIDC token for
# R2 credentials from the sts Worker, and writes them to $GITHUB_ENV for the
# job's later steps. Reads $STS_URL, and $HOSTS (whatwg.org only, globs
# expanded in the current directory).

set -o errexit -o nounset -o pipefail

# Must match AUDIENCE in wrangler.jsonc.
AUDIENCE=whatwg-sites

if [[ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]]; then
    echo "No OIDC token available: the job needs permissions: id-token: write" >&2
    exit 1
fi
OIDC_TOKEN=$(curl --silent --show-error --fail \
    --header "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$AUDIENCE" | jq --raw-output .value)
if [[ -z "$OIDC_TOKEN" || "$OIDC_TOKEN" == "null" ]]; then
    echo "Couldn't get an OIDC token from GitHub Actions" >&2
    exit 1
fi
echo "::add-mask::$OIDC_TOKEN"

BODY=""
if [[ -n "${HOSTS:-}" ]]; then
    # Word splitting and globbing on purpose; a glob that matches nothing is
    # dropped.
    shopt -s nullglob
    # shellcheck disable=SC2206
    HOST_LIST=($HOSTS)
    shopt -u nullglob
    if [[ ${#HOST_LIST[@]} -eq 0 ]]; then
        echo "hosts \"$HOSTS\" matches nothing" >&2
        exit 1
    fi
    BODY=$(jq --null-input --compact-output '{hosts: $ARGS.positional}' --args "${HOST_LIST[@]}")
fi

if ! CREDENTIALS=$(curl --silent --show-error --fail-with-body --request POST \
        --header "Authorization: Bearer $OIDC_TOKEN" --header "Content-Type: application/json" \
        --data "$BODY" "$STS_URL"); then
    echo "Couldn't get R2 credentials: $CREDENTIALS" >&2
    exit 1
fi

for FIELD in accessKeyId secretAccessKey sessionToken endpoint; do
    if [[ "$(jq --raw-output ".$FIELD // empty" <<<"$CREDENTIALS")" == "" ]]; then
        echo "The response has no $FIELD" >&2
        exit 1
    fi
done
SECRET_ACCESS_KEY=$(jq --raw-output .secretAccessKey <<<"$CREDENTIALS")
SESSION_TOKEN=$(jq --raw-output .sessionToken <<<"$CREDENTIALS")
echo "::add-mask::$SECRET_ACCESS_KEY"
echo "::add-mask::$SESSION_TOKEN"
{
    echo "AWS_ACCESS_KEY_ID=$(jq --raw-output .accessKeyId <<<"$CREDENTIALS")"
    echo "AWS_SECRET_ACCESS_KEY=$SECRET_ACCESS_KEY"
    echo "AWS_SESSION_TOKEN=$SESSION_TOKEN"
    echo "AWS_ENDPOINT_URL=$(jq --raw-output .endpoint <<<"$CREDENTIALS")"
} >> "$GITHUB_ENV"
echo "Got R2 credentials for $(jq --raw-output '.prefixes | join(" ")' <<<"$CREDENTIALS"), valid for $(jq --raw-output .expiresInSeconds <<<"$CREDENTIALS") seconds"
