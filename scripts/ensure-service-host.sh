#!/usr/bin/env bash
# Card #674 round 3: the app server's own name must be "localhost".
#
# Next's middleware always sees its own URL as "localhost" (NextURL turns 127.x.x.x and [::1] into
# localhost), but its router compares a rewrite with an origin on HOSTNAME. With HOSTNAME=127.0.0.1
# every schedule address became an EXTERNAL rewrite, proxied over https to our own plain-http port:
# a 500 for every signed-in schedule page. "localhost" makes both sides agree.
#
# On the server "localhost" resolves to ::1 first, so Node is also told to prefer IPv4: it keeps
# listening on 127.0.0.1, where the tunnel connects.
#
# Usage: ensure-service-host.sh <service env file>
# Changes only the HOSTNAME and NODE_OPTIONS lines; never prints the file (it holds secrets).
set -euo pipefail

FILE="${1:?usage: ensure-service-host.sh <env file>}"
[ -f "$FILE" ] || { echo "ABORT: service env file not found: $FILE" >&2; exit 1; }

IPV4="--dns-result-order=ipv4first"
TMP="$(mktemp "${FILE}.XXXXXX")"
trap 'rm -f -- "$TMP"' EXIT
chmod --reference="$FILE" "$TMP"

# NODE_OPTIONS is read as systemd reads it (card #676): the LAST assignment wins, and one pair of
# single or double quotes around the value is stripped. The file is read twice: the first pass finds
# that last line, the second writes it once, in its place, with IPv4-first added. A value this step
# cannot rewrite safely (a quote or backslash inside, an unmatched quote) stops the deploy.
awk -v ipv4="$IPV4" '
  NR == FNR { if ($0 ~ /^NODE_OPTIONS=/) { last = FNR; raw = substr($0, 14) } next }
  FNR == 1 && last {
    v = raw
    q = substr(v, 1, 1)
    if ((q == "\"" || q == "\047") && length(v) >= 2 && substr(v, length(v), 1) == q) v = substr(v, 2, length(v) - 2)
    if (v ~ /["\047\\]/) { print "ABORT: NODE_OPTIONS in the service env file has a quote or backslash this step cannot rewrite; fix it by hand" > "/dev/stderr"; bad = 1; exit 3 }
    if (index(" " v " ", " " ipv4 " ") == 0) v = (v == "" ? ipv4 : v " " ipv4)
  }
  /^HOSTNAME=/ { if (!host) print "HOSTNAME=localhost"; host = 1; next }
  /^NODE_OPTIONS=/ { if (FNR == last) print "NODE_OPTIONS=\"" v "\""; next }
  { print }
  END {
    if (bad) exit 3
    if (!host) print "HOSTNAME=localhost"
    if (!last) print "NODE_OPTIONS=\"" ipv4 "\""
  }
' "$FILE" "$FILE" > "$TMP"

if cmp -s "$FILE" "$TMP"; then
  echo "    service host already set"
else
  mv -- "$TMP" "$FILE"
  echo "    service host set: HOSTNAME=localhost, Node prefers IPv4"
fi
