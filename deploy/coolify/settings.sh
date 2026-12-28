#!/usr/bin/env bash
# Writes the settings of demo-drive and centrifugo into files of their own,
# taken from ../.env, so that each container gets only what it needs. Run it
# again after a change of those settings. It prints names only, never values.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
umask 077
[ -r ../.env ] || { echo "no ../.env here" >&2; exit 1; }

take() { # $1: name in ../.env, $2: name in the new file; the last line wins, as in Compose
  local line
  line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:]" ../.env | tail -n 1) || return 0
  line=$(sed -E 's/^[^=:]*[=:][[:space:]]*//' <<<"$line")
  case "$line" in ""|"''"|'""'|"#"*) return 0 ;; esac # empty: the default counts, as in Compose
  # Coolify would not find the other setting.
  if [[ "$line" != "'"* && "$line" =~ (^|[^\\])\$[{A-Za-z_] ]]; then
    echo "error: $1 in ../.env refers to another setting: write its value there, or put it in single quotes" >&2
    exit 1
  fi
  printf '%s=%s\n' "$2" "$line"
}
write() { # $1: file, $2: its content
  printf '%s\n' "$2" > "$1.new"
  mv -f "$1.new" "$1"
  echo "$1: $(cut -d= -f1 "$1" | tr '\n' ' ')"
}

# Both are complete before anything is written: an error changes no file.
demo=$({
  take DATABASE_URL DATABASE_URL
  echo "ENGINE_URL=http://engine:8080"
  echo "DEMO_OPERATORS=yamabuki-driving-school,hotel-asagi-kobe"
  echo "DEMO_INTERVAL_SECONDS=5"
  echo "DEMO_RELOAD_SECONDS=1800"
  for name in DEMO_OPERATORS DEMO_INTERVAL_SECONDS DEMO_RELOAD_SECONDS; do take "$name" "$name"; done
} | awk -F= '{ if (!($1 in line)) order[++n] = $1; line[$1] = $0 } END { for (i = 1; i <= n; i++) print line[order[i]] }')
centrifugo=$(
  take CENTRIFUGO_API_KEY CENTRIFUGO_HTTP_API_KEY
  take CENTRIFUGO_TOKEN_SECRET CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY
)
write demo.env "$demo"
write centrifugo.env "$centrifugo"
grep -q '^DATABASE_URL=.' demo.env || { echo "warning: no DATABASE_URL in ../.env" >&2; }
[ "$(grep -c = centrifugo.env)" -eq 2 ] || echo "note: the two Centrifugo settings are not both in ../.env; leave the centrifugo service out" >&2
