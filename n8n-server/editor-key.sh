#!/bin/bash
# Puts the video editor's password in the n8n key box "Editor Server key" (doc 266). Started by keep.sh every 5 minutes.
# The password already lives on this server, in /etc/editor/env, so nobody has to find or copy it.
# Only an EMPTY box is filled. A filled box is never touched. The password is never written to the log or to another file.
# Once the box works, a marker file is made and this script does nothing any more.
set -uo pipefail
STATE=${N8N_STATE:-/var/lib/n8n-setup}
ENVFILE=${EDITOR_ENV:-/etc/editor/env}
URL=${EDITOR_URL:-http://127.0.0.1:8080}
ID=wst1c7rOI9nhb3k5
DONE=$STATE/editor-key.done; TRIES=$STATE/editor-key.tries
[ -f "$DONE" ] && exit 0
# after 6 failed tries, only one try an hour
N=$(cat "$TRIES" 2>/dev/null || echo 0)
[ "$N" -ge 6 ] && [ -n "$(find "$TRIES" -mmin -60 2>/dev/null)" ] && exit 0
say() { echo "editor-key: $1 ($(date -u +%FT%TZ))"; }
stop() { echo $((N+1)) > "$TRIES"; say "$1"; exit 0; }
finish() { touch "$DONE"; say "$1"; exit 0; }
box() { n8nctl exec -T n8n "$@"; }

KEY=$(sed -n 's/^EDITOR_KEY=//p' "$ENVFILE" 2>/dev/null | tail -1 | tr -d ' \r\n"'"'")
grep -qE '^[A-Za-z0-9]{24,}$' <<< "$KEY" || stop "no password in the editor's file"

read_box() {  # the box as it is now, readable, kept in memory only
  BOX=$(box n8n export:credentials --id=$ID --decrypted 2>/dev/null < /dev/null | sed -n '/^\[/,$p')
  jq -e --arg i "$ID" 'type=="array" and length==1 and .[0].id==$i and .[0].type=="httpHeaderAuth" and (.[0].data|type=="object")' <<< "$BOX" >/dev/null 2>&1
}
value() { jq -r '.[0].data.value // ""' <<< "$BOX"; }
works() {  # does the video editor accept what is in the box? (the header goes through a pipe, not the command line)
  [ "$(jq -r '.[0].data | "\(.name): \(.value)"' <<< "$BOX" | curl -s -m 60 -o /dev/null -w '%{http_code}' -H @- "$URL/health")" = 200 ]
}

read_box || stop "the box is not there or not readable"
if [ -n "$(value)" ]; then
  works && finish "already filled, and it works"
  [ "$(value)" = "$KEY" ] && stop "filled, but the editor did not answer yes yet"
  finish "filled by hand with something the editor does not accept: not touched"
fi
OUT=$(jq --rawfile k <(printf %s "$KEY") 'map({id,name,type,data:{name:"x-editor-key",value:$k}})' <<< "$BOX" \
  | box n8n import:credentials --input=/dev/stdin 2>&1)
grep -q 'Successfully imported' <<< "$OUT" || stop "n8n did not take it"
read_box && [ "$(value)" = "$KEY" ] || stop "the box is still not right"
works || stop "filled, but the editor did not answer yes yet"
finish "filled, and the editor accepts it"
