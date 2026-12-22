#!/bin/bash
# Runs every 5 minutes (from editor-server/update.sh). Keeps the n8n web address in Caddy.
# While n8n has no owner account, the address asks for the one-time door code, so nobody else can take the new n8n.
# As soon as the account exists, the door is removed and the address is a normal n8n address.
set -uo pipefail
STATE=${N8N_STATE:-/var/lib/n8n-setup}
CADDY=${N8N_CADDY:-/etc/caddy}
HOST=$(cat "$STATE/host" 2>/dev/null) || exit 0
HASH=$(cat "$STATE/door.hash" 2>/dev/null) || exit 0
SITE=$CADDY/sites/n8n.caddy
mkdir -p "$CADDY/sites"

NEW=$(curl -fs -m 8 http://127.0.0.1:5678/rest/settings | jq -r '.data.userManagement.showSetupOnFirstLoad' 2>/dev/null)
case "$NEW" in
  true) DOOR=1 ;;
  false) DOOR= ;;
  *) [ -f "$SITE" ] && ! grep -q 'one-time door' "$SITE" && DOOR= || DOOR=1 ;;   # n8n is busy: keep what is there
esac

write() {  # write <name of the caddy directive>
  echo "$HOST {"
  if [ -n "$DOOR" ]; then
    printf '\t# one-time door until the owner account exists\n\t%s {\n\t\tsetup %s\n\t}\n' "$1" "$HASH"
    printf '\treverse_proxy 127.0.0.1:5678 {\n\t\theader_up -Authorization\n\t}\n'
  else
    printf '\treverse_proxy 127.0.0.1:5678\n'
  fi
  echo "}"
}
CHANGED=
if ! grep -q '^import .*sites/\*\.caddy' "$CADDY/Caddyfile" 2>/dev/null; then
  printf '\nimport %s/sites/*.caddy\n' "$CADDY" >> "$CADDY/Caddyfile"; CHANGED=1
fi
D=basic_auth; dpkg --compare-versions "$(caddy version | grep -oE '[0-9]+(\.[0-9]+)+' | head -1)" lt 2.8 && D=basicauth
if [ "$(write $D)" != "$(cat "$SITE" 2>/dev/null)" ]; then
  cp -f "$SITE" "$STATE/site.before" 2>/dev/null || rm -f "$STATE/site.before"
  write $D > "$SITE"; CHANGED=1
fi
[ -n "$CHANGED" ] || exit 0
if caddy validate --config "$CADDY/Caddyfile" --adapter caddyfile >/dev/null 2>&1; then
  ${N8N_CADDY_RELOAD:-systemctl reload-or-restart caddy}
else
  echo "!! the n8n address file was refused by Caddy, put back"
  if [ -f "$STATE/site.before" ]; then cp -f "$STATE/site.before" "$SITE"; else rm -f "$SITE"; fi
  exit 1
fi
