#!/bin/sh
# 2026-12-14T17:34Z Codex 01a27488. Translate Docker-style literal values to workerd's dotenv format.
# The files are read as data. Never source them, put values in argv or echo them on errors.
set -eu
umask 077
cfg=${1:?missing worker config}
mcp=${2:?missing MCP config}
token=${3:?missing token key}
vars=${4:?missing workerd env file}
for f in "$cfg" "$mcp" "$token"; do
  [ -s "$f" ] || { echo "missing or empty $f" >&2; exit 1; }
done
awk '
  function binding(k, v, quote) {
    # Backticks preserve #, quotes and whitespace. Escape literal dollars to suppress interpolation.
    quote="`"
    if (index(v, quote)) quote=sprintf("%c",39)
    if (index(v, quote)) quote="\""
    if (index(v, quote)) { print "cannot quote binding " k > "/dev/stderr"; exit 1 }
    gsub(/\$/, "\\$", v)
    print k "=" quote v quote
    if (length(v)) present[k]=1
  }
  { sub(/\r$/, "") }
  FILENAME==ARGV[1] && /^(APP_ORIGIN|CONTENT_ORIGIN|OWNER_LOGINS|OWNER_NAME|AGENT_TOKEN|(TRANSCRIBE|ASSEMBLYAI_)[A-Z_]*)=/ {
    i=index($0, "="); binding(substr($0,1,i-1),substr($0,i+1))
  }
  FILENAME==ARGV[2] { mcp=mcp $0 }
  FILENAME==ARGV[3] { token=token $0 }
  END {
    binding("MCP_SERVERS", mcp); binding("TOKEN_KEY", token)
    n=split("APP_ORIGIN CONTENT_ORIGIN OWNER_LOGINS AGENT_TOKEN TRANSCRIBER MCP_SERVERS TOKEN_KEY", required, " ")
    for (i=1;i<=n;i++) if (!(required[i] in present)) { print "missing " required[i] > "/dev/stderr"; exit 1 }
  }
' "$cfg" "$mcp" "$token" > "$vars"
