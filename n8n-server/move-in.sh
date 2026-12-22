#!/bin/bash
# For the move from n8n Cloud (doc 266). Started by keep.sh every 5 minutes; does nothing when the folder is empty.
# A helper workflow on this n8n puts files in the private folder /home/node/.n8n-files/move inside the n8n box:
#   credentials.<run>.json : boxes for keys. Only ids that do not exist yet are made; a filled one is never touched.
#   workflows.<run>.json   : workflows, same ids, all switched off. If one of them is already switched on here, nothing is imported.
# The answer goes back as result.<run>.json. Nothing of the content is written to the log.
set -uo pipefail
D=/home/node/.n8n-files/move
box() { n8nctl exec -T n8n "$@"; }
sql() { n8nctl exec -T db psql -U n8n -d n8n -qAt -c "$1"; }
FILES=$(box sh -c "mkdir -p $D && ls $D" 2>/dev/null | tr -d '\r' | grep -E '^(credentials|workflows)\.[A-Za-z0-9_-]+\.json$') || exit 0
T=$(mktemp -d); chmod 700 "$T"; trap 'rm -rf "$T"' EXIT

for F in $FILES; do
  KIND=${F%%.*}; RUN=${F#*.}; RUN=${RUN%.json}; OK=true; NOTE=
  box cat "$D/$F" > "$T/in.json" 2>/dev/null
  if ! jq -e 'type=="array" and length>0 and all(.[]; (.id|type=="string") and (.name|type=="string"))' "$T/in.json" >/dev/null 2>&1; then
    # maybe it is still being written: look again in 5 minutes, then give up
    if box sh -c "[ -n \"\$(find $D/$F -mmin +4)\" ]"; then OK=false; NOTE="the file is not readable"; else continue; fi
  fi
  if [ $OK = true ] && [ "$KIND" = credentials ]; then
    sql 'select id from credentials_entity' | jq -R . | jq -s . > "$T/have.json"
    jq --slurpfile h "$T/have.json" 'map(select(.id as $i | $h[0] | index($i) | not))' "$T/in.json" > "$T/new.json"
    N=$(jq length "$T/new.json"); NOTE="$N new, $(( $(jq length "$T/in.json") - N )) already here"
  elif [ $OK = true ]; then
    cp "$T/in.json" "$T/new.json"; N=$(jq length "$T/new.json")
    sql 'select id from workflow_entity where "activeVersionId" is not null' | jq -R . | jq -s . > "$T/on.json"
    ON=$(jq -r --slurpfile o "$T/on.json" '[.[] | select(.id as $i | $o[0] | index($i)) | .name] | join(", ")' "$T/in.json")
    if [ -n "$ON" ]; then OK=false; NOTE="already switched on here, nothing imported: $ON"; else NOTE="$N workflows"; fi
  fi
  if [ $OK = true ] && [ "$N" -gt 0 ]; then
    CMD=import:credentials; [ "$KIND" = workflows ] && CMD=import:workflow
    box sh -c 'umask 077; cat > /tmp/move-in.json' < "$T/new.json"
    box n8n $CMD --input=/tmp/move-in.json > "$T/out.txt" 2>&1 || true
    grep -q 'Successfully imported' "$T/out.txt" || { OK=false; NOTE="import failed: $(grep -iE 'error|invalid|cannot' "$T/out.txt" | head -2 | cut -c1-300 | tr '\n' ' ')"; }
    box rm -f /tmp/move-in.json
  fi
  if [ "$KIND" = workflows ]; then
    sql "select coalesce(json_agg(json_build_object('id',id,'nodes',json_array_length(nodes::json),'on',\"activeVersionId\" is not null)),'[]') from workflow_entity"
  else sql "select coalesce(json_agg(json_build_object('id',id,'name',name,'type',type)),'[]') from credentials_entity"; fi > "$T/now.json"
  jq -n --argjson ok $OK --arg n "$NOTE" --arg k "$KIND" --slurpfile now "$T/now.json" '{ok:$ok,kind:$k,note:$n,now:$now[0]}' > "$T/res.json"
  box sh -c "umask 077; cat > $D/result.$RUN.json.part && mv $D/result.$RUN.json.part $D/result.$RUN.json" < "$T/res.json"
  box rm -f "$D/$F"
  echo "move-in $KIND run $RUN: ok=$OK, $NOTE ($(date -u +%FT%TZ))"
done
# old answers go away after a day
box sh -c "find $D -name 'result.*' -mmin +1440 -exec rm -f {} +" 2>/dev/null || true
