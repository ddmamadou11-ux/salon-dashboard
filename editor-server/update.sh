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
[ "$OLD" = "$NEW" ] && exit 0
echo "editor-server changed $(date -u +%FT%TZ)"
if ! sha256sum -c --status /var/lib/editor/install.sha 2>/dev/null; then
  bash /opt/editor/repo/editor-server/install.sh >> /var/log/editor-install.log 2>&1
fi
systemctl restart editor-server
