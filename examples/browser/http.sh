#!/bin/sh
# Public GETs with no account, user configuration, cookie jar or redirects.
set -eu
origin=$(printf '%s' "$1" | sed 's:/*$::')
for route in system/status system/capabilities auth/me; do
  printf '\nGET /api/v1/%s\n' "$route"
  curl -q --fail --silent --show-error --max-time 20 --proto '=http,https' \
    --header 'Accept: application/json' "$origin/api/v1/$route"
  printf '\n'
done
