#!/bin/bash
# Puts a backup back:  /opt/n8n/restore.sh /var/backups/n8n/n8n-….tar.gz
# Saves the present state first. On a new server: run setup.sh once, then this.
set -uo pipefail
ETC=${N8N_ETC:-/etc/n8n}; APP=${N8N_APP:-/opt/n8n}
F=${1:-}; [ -f "$F" ] || { echo "usage: restore.sh <backup file>"; ls -1t /var/backups/n8n/*.tar.gz 2>/dev/null; exit 1; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; chmod 700 "$T"
tar -xzf "$F" -C "$T" && [ -s "$T/n8n.dump" ] && [ -s "$T/env" ] || { echo "not a good backup file"; exit 1; }
"$APP/backup.sh" || echo "(could not save the present state)"
n8nctl stop runners n8n
# the key that locks the credentials comes back with the data; the database password of this server stays
K=$(sed -n 's/^ENCRYPTION_KEY=//p' "$T/env"); [ -n "$K" ] || { echo "no key in the backup"; exit 1; }
sed -i "s/^ENCRYPTION_KEY=.*/ENCRYPTION_KEY=$K/" "$ETC/env"
n8nctl exec -T db psql -q -U n8n -d postgres -c 'drop database if exists n8n with (force)' -c 'create database n8n owner n8n' || exit 1
n8nctl exec -T db pg_restore -U n8n -d n8n --no-owner --exit-on-error < "$T/n8n.dump" || { echo "restore failed"; exit 1; }
n8nctl run --rm --no-deps -T --entrypoint rm n8n -f /home/node/.n8n/config
n8nctl up -d && echo "restored from $(basename "$F")"
