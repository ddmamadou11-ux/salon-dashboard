#!/bin/bash
# Nightly backup of n8n: workflows, credentials (locked with our key), users, settings, and the key file itself.
# The history of old runs is left out (it is big and not needed to start again). Keeps the last 14.
set -uo pipefail
DIR=${N8N_BACKUPS:-/var/backups/n8n}; ETC=${N8N_ETC:-/etc/n8n}; APP=${N8N_APP:-/opt/n8n}; STATE=${N8N_STATE:-/var/lib/n8n-setup}
umask 077; mkdir -p "$DIR"
T=$(mktemp -d "$DIR/.work.XXXXXX"); trap 'rm -rf "$T"' EXIT
OUT=$DIR/n8n-$(date -u +%Y%m%d-%H%M%S).tar.gz
say() { jq -n --argjson ok "$1" --arg d "$2" --arg a "$(date -u +%FT%TZ)" '{ok:$ok,detail:$d,at:$a}' > "$STATE/backup.json"; echo "$2"; }
n8nctl exec -T db pg_dump -U n8n -d n8n -Fc --exclude-table-data=execution_entity --exclude-table-data=execution_data --exclude-table-data=execution_metadata --exclude-table-data=execution_annotations --exclude-table-data=execution_annotation_tags --exclude-table-data=test_case_execution --exclude-table-data=chat_hub_messages --exclude-table-data=agent_background_job --exclude-table-data=execution_ledger --exclude-table-data=execution_ledger_parked > "$T/n8n.dump" || { say false "backup failed: database not copied"; exit 1; }
# read it back before trusting it
N=$(n8nctl exec -T db pg_restore --list < "$T/n8n.dump" | grep -c 'TABLE DATA')
[ "${N:-0}" -ge 20 ] || { say false "backup failed: the copy is not complete"; exit 1; }
cp "$ETC/env" "$T/env"; cp "$APP/compose.yml" "$T/compose.yml"
tar -czf "$OUT.part" -C "$T" n8n.dump env compose.yml && mv "$OUT.part" "$OUT" || { say false "backup failed: disk problem"; exit 1; }
ls -1t "$DIR"/n8n-*.tar.gz | tail -n +15 | xargs -r rm -f
say true "backup ok: $(basename "$OUT") ($(du -h "$OUT" | cut -f1))"
