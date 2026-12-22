#!/bin/bash
# Installs n8n next to the video editor (doc 265). Started by editor-server/update.sh when this folder changes.
# Safe to run again: it never replaces the passwords, the database or the files.
set -uo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get() { command apt-get -o DPkg::Lock::Timeout=600 "$@"; }

N8N_VERSION=2.50.16                         # the version n8n Cloud ran on 22 Dec 2026
# One-time door code for the very first visit (doc 265). Only its bcrypt hash is here; keep.sh removes the door
# as soon as the owner account exists.
DOOR_HASH='$2a$14$J8BjrGbA0j95ly9KKq7xM.6eDxR1SUY8xkYFQ/Oy8E1Sdcmh6nUde'

SRC=$(cd "$(dirname "$0")" && pwd)
APP=${N8N_APP:-/opt/n8n}
ETC=${N8N_ETC:-/etc/n8n}
STATE=${N8N_STATE:-/var/lib/n8n-setup}
ENVF=$ETC/env
mkdir -p "$APP" "$STATE" /var/backups/n8n
install -d -m 700 "$ETC"; chmod 700 /var/backups/n8n

status() { jq -n --arg s "$1" --arg l "$2" --arg v "$N8N_VERSION" --arg a "$(date -u +%FT%TZ)" \
  '{state:$s,label:$l,version:$v,at:$a}' > "$STATE/status.tmp" && mv "$STATE/status.tmp" "$STATE/status.json"; }
step() { echo "== $1 ($(date -u +%T))"; status running "$1"; }
fail() { echo "!! $1"; status failed "$1"; exit 1; }

# ------------------------------------------------------------ 1. docker
step "docker"
if [ ! -f /etc/docker/daemon.json ]; then
  mkdir -p /etc/docker
  printf '{\n  "live-restore": true,\n  "log-driver": "json-file",\n  "log-opts": { "max-size": "20m", "max-file": "3" }\n}\n' > /etc/docker/daemon.json
fi
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  apt-get update -y && apt-get install -y docker.io docker-compose-v2 || fail "docker install failed"
fi
docker info >/dev/null 2>&1 || systemctl enable --now docker >/dev/null 2>&1
for _ in $(seq 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
docker info >/dev/null 2>&1 || fail "docker does not run"

# ------------------------------------------------------------ 2. passwords, made here once
step "passwords"
HOST_LINE=$(cat /etc/editor/host 2>/dev/null)
[ -n "$HOST_LINE" ] || fail "no server address in /etc/editor/host"
if [ ! -s "$ENVF" ]; then
  # an old database with a new key = every saved credential lost. Stop instead.
  docker volume inspect n8n_db_data >/dev/null 2>&1 && fail "the database exists but its password file is gone: restore /etc/n8n/env from a backup"
  umask 077
  { echo "SITE_HOST="
    echo "HOOKS_HOST="
    echo "ENCRYPTION_KEY=$(openssl rand -hex 32)"
    echo "DB_PASSWORD=$(openssl rand -hex 24)"
    echo "RUNNERS_TOKEN=$(openssl rand -hex 24)"
    echo "N8N_VERSION=$N8N_VERSION"; } > "$ENVF.tmp" && mv "$ENVF.tmp" "$ENVF"
  umask 022
fi
sed -i "s/^N8N_VERSION=.*/N8N_VERSION=$N8N_VERSION/" "$ENVF"
chmod 600 "$ENVF"
# Two addresses (doc 265). The n8n screen: made from the server's number, only for us.
# The hooks address: our own domain, from the file "hooks-address". It is the one given to Square, Zernio, Supabase and
# the dashboard, and it has no login page on it (Chrome flagged the first name we used, which had one behind it).
SITE_HOST=n8n.$HOST_LINE
HOOKS_HOST=$(tr -d ' \r\n' < "$SRC/hooks-address" 2>/dev/null)
echo "$HOOKS_HOST" | grep -qE '^[a-z0-9-]+(\.[a-z0-9-]+)+$' || HOOKS_HOST=$SITE_HOST
grep -q '^HOOKS_HOST=' "$ENVF" || echo "HOOKS_HOST=" >> "$ENVF"
sed -i "s/^SITE_HOST=.*/SITE_HOST=$SITE_HOST/; s/^HOOKS_HOST=.*/HOOKS_HOST=$HOOKS_HOST/" "$ENVF"

# ------------------------------------------------------------ 3. files
step "files"
install -m 644 "$SRC/compose.yml" "$APP/compose.yml"
install -m 755 "$SRC/backup.sh" "$APP/backup.sh"
install -m 755 "$SRC/restore.sh" "$APP/restore.sh"
cat > /usr/local/bin/n8nctl <<EOS
#!/bin/bash
# short name for: docker compose, with the n8n files
exec docker compose -f $APP/compose.yml --env-file $ENVF "\$@"
EOS
chmod 755 /usr/local/bin/n8nctl
n8nctl config -q || fail "compose file is not valid"

# ------------------------------------------------------------ 4. backup first when there is already something to lose
if [ -f "$STATE/installed" ]; then      # written at the end of the first good install
  step "backup before update"
  "$APP/backup.sh" || fail "backup before update failed, nothing was changed"
fi

# ------------------------------------------------------------ 5. start
step "download n8n"
if [ "${N8N_SKIP_PULL:-}" != 1 ]; then
  n8nctl pull -q || { sleep 20; n8nctl pull -q; } || fail "n8n download failed"
fi
step "start n8n"
n8nctl up -d --remove-orphans || fail "n8n did not start"
OK=
for _ in $(seq 100); do curl -fs -m 5 http://127.0.0.1:5678/healthz/readiness >/dev/null && { OK=1; break; }; sleep 3; done
[ -n "$OK" ] || { n8nctl logs --tail 40 n8n; fail "n8n does not answer"; }

# ------------------------------------------------------------ 6. web address
step "web address"
printf '%s\n' "$DOOR_HASH" > "$STATE/door.hash"
printf '%s\n' "$SITE_HOST" > "$STATE/host"
if [ "$HOOKS_HOST" = "$SITE_HOST" ]; then rm -f "$STATE/hooks"; else printf '%s\n' "$HOOKS_HOST" > "$STATE/hooks"; fi
bash "$SRC/keep.sh" || fail "web address failed"

# ------------------------------------------------------------ 7. nightly backup
step "nightly backup"
install -m 644 "$SRC/n8n-backup.service" /etc/systemd/system/n8n-backup.service
install -m 644 "$SRC/n8n-backup.timer"   /etc/systemd/system/n8n-backup.timer
systemctl daemon-reload && systemctl enable --now n8n-backup.timer >/dev/null 2>&1 || fail "backup timer failed"

touch "$STATE/installed"
status done "finished"
echo "== finished $(date -u +%T)"
