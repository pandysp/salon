# stack.sh, dev.sh and tests/support/env.mjs share one port map (L3).
# Shift every *.localtest.me port by CORE_PROXY_PORT - 8340. Relative to the proxy:
# +1 workerd, +2 test tailnet, +3 loop relay, +4 canary, +5 studio, +6 items,
# +7 rogue server, +8 unlisted origin, +9 transcription.
# Docker must resolve the fixture names to the host running the test servers.
# Sourcing renders config only. Call ensure_token_key only for a new store.
PX=${CORE_PROXY_PORT:-8340}; mkdir -p .run
render() { perl -pe "s/(\.localtest\.me:)(\d+)/\$1.(\$2 - 8340 + $PX)/ge" "$1"; }
LOCAL_ENV=.run/local-$PX.env; render infra/local.env > $LOCAL_ENV
MCP_CONFIG=.run/local-$PX.mcp.json; render infra/local.mcp.json > $MCP_CONFIG
ADD_HOSTS=$({ cat $MCP_CONFIG; grep -E '^(ASSEMBLYAI_DICTATION_ORIGIN|TRANSCRIBE_BASE_URL)=' $LOCAL_ENV; } | grep -oE '[a-z0-9-]+\.localtest\.me' | sort -u | sed 's/.*/--add-host &:host-gateway/' | tr '\n' ' ')
TOKEN_KEY_FILE=${CORE_TOKEN_KEY_FILE:-$PWD/.run/${CORE_STACK_NAME:-artifacts-local-app}-token-key}
ensure_token_key() { [ -f "$TOKEN_KEY_FILE" ] || { (umask 077; openssl rand -base64 32 > "$TOKEN_KEY_FILE"); echo "created token key $TOKEN_KEY_FILE"; }; }
