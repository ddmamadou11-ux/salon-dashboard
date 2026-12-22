#!/bin/bash
# Runs every 5 minutes (editor-update.timer). Pulls the GitHub repo; when the editor-server
# folder changed, re-runs install.sh if it changed, then restarts the web service.
set -uo pipefail
exec 9>/var/lock/editor-update
flock -n 9 || exit 0
cd /opt/editor/repo || exit 0
git fetch -q origin main || exit 0
OLD=$(git rev-parse HEAD:editor-server 2>/dev/null || echo none)
NEW=$(git rev-parse origin/main:editor-server 2>/dev/null || echo none)
git reset -q --hard origin/main
if [ "$OLD" != "$NEW" ]; then
  echo "editor-server changed $(date -u +%FT%TZ)"
  if ! sha256sum -c --status /var/lib/editor/install.sha 2>/dev/null; then
    bash /opt/editor/repo/editor-server/install.sh >> /var/log/editor-install.log 2>&1
  fi
  systemctl restart editor-server
fi

# n8n (doc 265): install or update it when its folder changed, else keep its web address right.
N=/opt/editor/repo/n8n-server; S=/var/lib/n8n-setup
[ -f "$N/setup.sh" ] || exit 0
mkdir -p "$S"
WANT=$(git rev-parse HEAD:n8n-server)
if [ "$WANT" != "$(cat "$S/applied" 2>/dev/null)" ]; then
  # after 6 failed tries, only one try an hour
  T=$(cat "$S/tries" 2>/dev/null || echo 0)
  [ "$T" -ge 6 ] && [ -n "$(find "$S/tries" -mmin -60)" ] && [ "$WANT" = "$(cat "$S/tried" 2>/dev/null)" ] && exit 0
  [ "$WANT" = "$(cat "$S/tried" 2>/dev/null)" ] || T=0
  echo $((T+1)) > "$S/tries"; echo "$WANT" > "$S/tried"
  echo "n8n setup, try $((T+1)) $(date -u +%FT%TZ)"
  bash "$N/setup.sh" >> /var/log/n8n-setup.log 2>&1 && echo "$WANT" > "$S/applied"
else
  bash "$N/keep.sh" >> /var/log/n8n-setup.log 2>&1
fi
exit 0
