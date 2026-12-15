#!/bin/bash
# independent security review of main@ad7104c.
# Requests straight at celld of the LOCAL review stack (127.0.0.1:8401, no proxy): how it treats odd Cookie headers, large
# headers and dev-mode paths. Usage: review/celld-probes.sh > review/evidence/celld-probes.txt
H="app.localtest.me:8400"; U=http://127.0.0.1:8401
SID=$(curl -s -i -X POST -H "Host: $H" -H "Origin: https://$H" -H "Tailscale-User-Login: owner@test.example" $U/api/signin/owner | sed -nE 's/^set-cookie: __Host-session=([^;]+).*/\1/ip')
me() { curl -s -H "Host: $H" -H "Cookie: $1" $U/api/me; echo; }
echo "# /api/me with a valid owner session in differently spelled Cookie headers (expected: only the plain spelling is the owner)"
printf 'plain __Host-session                      -> '; me "__Host-session=$SID"
printf 'U+2000 before the name (UTF-8)            -> '; me "a=b; $(printf '\xe2\x80\x80')__Host-session=$SID"
printf 'U+00A0 before the name (UTF-8)            -> '; me "a=b; $(printf '\xc2\xa0')__Host-session=$SID"
printf 'U+3000 before the name (UTF-8)            -> '; me "a=b; $(printf '\xe3\x80\x80')__Host-session=$SID"
printf 'byte 0xA0 before the name                 -> '; me "a=b; $(printf '\xa0')__Host-session=$SID"
printf 'bogus __Host-session first, real second   -> '; me "__Host-session=bogus; __Host-session=$SID"
echo "# a valid session next to ANOTHER cookie that holds a non-ASCII byte (finding F5)"
printf 'x=caf<c3 a9> before the session           -> '; me "x=$(printf 'caf\xc3\xa9'); __Host-session=$SID"
printf 'x=<e2 80 80> after the session            -> '; me "__Host-session=$SID; x=$(printf '\xe2\x80\x80')"
echo "# request header size celld accepts (one Cookie header of n KB)"
for n in 64 128 256 512; do printf '%4s KB -> ' $n; curl -s -o /dev/null -w '%{http_code}\n' -H "Host: $H" -H "Cookie: x=$(head -c $((n*1024)) /dev/zero | tr '\0' a)" $U/api/me; done
echo "# dev-mode / internal paths: app host, then an unknown host (expected 404 and 421: only the Worker answers)"
for p in /cdn-cgi/ /cdn-cgi/handler/scheduled /__scheduled /__celld /_celld/ /__inspect /debug /metrics /.dev.vars /worker.js /.celld/; do
  printf '%-28s -> %s %s\n' $p "$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $H" $U$p)" "$(curl -s -o /dev/null -w '%{http_code}' -H "Host: other.example" $U$p)"; done
