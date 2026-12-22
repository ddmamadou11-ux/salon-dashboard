#!/bin/bash
# Editor server installer. Runs as root. Safe to run again (it skips what is already there).
# Started by the setup script at first boot, and again by update.sh when this file changes.
set -uo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get() { command apt-get -o DPkg::Lock::Timeout=600 "$@"; }   # wait if the system is updating itself

REPO=/opt/editor/repo
APP=$REPO/editor-server
STATE=/var/lib/editor
TOOLS=/opt/editor/tools
VENV=/opt/editor/venv
EH=/home/editor
TOTAL=10
N=0
LABEL="starting"

mkdir -p "$STATE" "$TOOLS" /opt/editor/work /etc/editor
: > "$STATE/errors.txt"

prog() {  # prog <state>
  printf '{"state":"%s","step":%d,"of":%d,"label":"%s","at":"%s"}\n' \
    "$1" "$N" "$TOTAL" "$LABEL" "$(date -u +%FT%TZ)" > "$STATE/progress.tmp" \
    && mv "$STATE/progress.tmp" "$STATE/progress.json"
}
step() { N=$((N+1)); LABEL="$1"; prog running; echo "== [$N/$TOTAL] $1 ($(date -u +%T))"; }
fail() { echo "step $N ($LABEL): $1" >> "$STATE/errors.txt"; echo "!! $1"; }
as_editor() { sudo -u editor -H env PATH="$EH/.local/bin:/usr/local/bin:/usr/bin:/bin" bash -lc "$1"; }

# ---------------------------------------------------------------- 1
step "base tools"
apt-get update -y || fail "apt update failed"
apt-get install -y git curl jq ca-certificates gnupg sudo ufw fail2ban unzip xz-utils \
  ffmpeg python3-venv python3-pip python3-dev build-essential libsndfile1 libgl1 libglib2.0-0 \
  fontconfig fonts-dejavu fonts-noto-core fonts-noto-color-emoji \
  debian-keyring debian-archive-keyring apt-transport-https \
  || fail "apt install failed"
id editor >/dev/null 2>&1 || useradd -m -s /bin/bash editor
chown editor:editor /opt/editor/work "$TOOLS"
printf 'd /opt/editor/work 0755 editor editor 3d\n' > /etc/tmpfiles.d/editor.conf   # old job files cleaned after 3 days

# ---------------------------------------------------------------- 2
step "node 22"
if ! node -v 2>/dev/null | grep -q '^v22\.'; then
  case "$(uname -m)" in x86_64) NA=x64 ;; aarch64) NA=arm64 ;; *) NA=x64 ;; esac
  D=$(mktemp -d)
  if curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$D/SUMS"; then
    F=$(grep -oE "node-v22\.[0-9.]+-linux-$NA\.tar\.xz" "$D/SUMS" | head -1)
    if [ -n "$F" ] && curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" -o "$D/$F" \
       && (cd "$D" && grep " $F\$" SUMS | sha256sum -c --status); then
      tar -xJf "$D/$F" -C /usr/local --strip-components=1 || fail "node unpack failed"
    else fail "node download or checksum failed"; fi
  else fail "node checksum list download failed"; fi
  rm -rf "$D"
fi

# ---------------------------------------------------------------- 3
step "web service"
mkdir -p "$STATE"; chmod 755 "$STATE"
IP=$(curl -fs -m 5 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address || true)
echo "$IP" | grep -qE '^[0-9]+(\.[0-9]+){3}$' || IP=$(hostname -I | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | grep -vE '^(10|127|172\.(1[6-9]|2[0-9]|3[01])|192\.168)\.' | head -1)
HOST="$(echo "$IP" | tr . -).sslip.io"
echo "$HOST" > /etc/editor/host
if ! command -v caddy >/dev/null; then
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg \
  && curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list \
  && apt-get update -y && apt-get install -y caddy \
  || { rm -f /etc/apt/sources.list.d/caddy-stable.list; apt-get update -y; apt-get install -y caddy; } \
  || fail "caddy install failed"
fi
mkdir -p /etc/caddy
mkdir -p /etc/caddy/sites                                    # n8n-server/keep.sh puts the n8n address there (doc 265)
printf '%s {\n\treverse_proxy 127.0.0.1:8080\n}\n\nimport /etc/caddy/sites/*.caddy\n' "$HOST" > "$STATE/Caddyfile.new"
systemctl enable caddy >/dev/null 2>&1
if cmp -s "$STATE/Caddyfile.new" /etc/caddy/Caddyfile && systemctl is-active -q caddy; then :
else cp "$STATE/Caddyfile.new" /etc/caddy/Caddyfile; systemctl reload-or-restart caddy || fail "caddy did not start"; fi
rm -f "$STATE/Caddyfile.new"
install -m 644 "$APP/editor-server.service" /etc/systemd/system/editor-server.service
install -m 644 "$APP/editor-update.service" /etc/systemd/system/editor-update.service
install -m 644 "$APP/editor-update.timer"   /etc/systemd/system/editor-update.timer
[ -f /etc/editor/env ] || { echo 'EDITOR_KEY=' > /etc/editor/env; fail "no password file: setup script did not run"; }
chmod 600 /etc/editor/env
systemctl daemon-reload
systemctl enable editor-server editor-update.timer >/dev/null 2>&1
systemctl restart editor-server || fail "web service did not start"
systemctl start editor-update.timer

# ---------------------------------------------------------------- 4
step "firewall"
ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null || fail "firewall failed"
systemctl enable --now fail2ban >/dev/null 2>&1 || fail "fail2ban failed"

# ---------------------------------------------------------------- 5
step "python tools"
[ -x "$VENV/bin/python" ] || { python3 -m venv "$VENV" && chown -R editor:editor "$VENV"; } || fail "python venv failed"
as_editor "$VENV/bin/pip install -q --upgrade pip && $VENV/bin/pip install -q faster-whisper librosa scenedetect opencv-python-headless numpy soundfile" \
  || fail "python packages failed"

# ---------------------------------------------------------------- 6
step "beat-synced-edit"
B=$TOOLS/beat-synced-edit
if [ -d "$B/.git" ]; then as_editor "git -C $B pull -q" || fail "beat-synced-edit update failed"
else as_editor "git clone -q --depth 1 https://github.com/ZiadAbdelkarim/beat-synced-edit $B" || fail "beat-synced-edit download failed"; fi
[ -f "$B/requirements.txt" ] && { as_editor "$VENV/bin/pip install -q -r $B/requirements.txt" || fail "beat-synced-edit packages failed"; }
# opencv-python (with screen libraries) may come back from requirements; keep the headless one working
as_editor "$VENV/bin/python -c 'import cv2'" || as_editor "$VENV/bin/pip install -q --force-reinstall opencv-python-headless" || true

# ---------------------------------------------------------------- 7
step "claude code"
if [ ! -x "$EH/.local/bin/claude" ]; then
  as_editor "curl -fsSL https://claude.ai/install.sh | bash" || fail "claude code install failed"
fi
grep -q '.local/bin' "$EH/.profile" 2>/dev/null || echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$EH/.profile"

# ---------------------------------------------------------------- 8
step "skills"
as_editor "mkdir -p ~/.claude/skills"
as_editor "cd ~ && timeout 600 npx -y ffmpeg-skill setup --no-ffmpeg </dev/null" || fail "ffmpeg-skill setup failed"
if [ -d "$B/.claude/skills" ]; then as_editor "cp -r $B/.claude/skills/. ~/.claude/skills/" || fail "beat-sync skill copy failed"; fi
as_editor "cd ~ && timeout 120 npx -y ffmpeg-skill doctor </dev/null" > "$STATE/ffmpeg-skill-doctor.txt" 2>&1 || true

# ---------------------------------------------------------------- 9
step "speech model"
as_editor "$VENV/bin/python -c \"from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8')\"" \
  || fail "speech model download failed"

# ---------------------------------------------------------------- 10
step "video link tools"
# 🔗 doc 260: yt-dlp gets public TikTok / Instagram / YouTube videos from a link, free. curl_cffi makes the request look like Chrome
# (Instagram's logged-out page needs it). Deno lets yt-dlp read YouTube's player. The server updates yt-dlp by itself every day.
as_editor "$VENV/bin/pip install -q --disable-pip-version-check -U 'yt-dlp[default,curl-cffi]'" || fail "yt-dlp install failed"
if ! command -v deno >/dev/null; then
  case "$(uname -m)" in aarch64) DA=aarch64 ;; *) DA=x86_64 ;; esac
  DZ="deno-$DA-unknown-linux-gnu.zip"
  D=$(mktemp -d)
  if curl -fsSL "https://github.com/denoland/deno/releases/latest/download/$DZ" -o "$D/$DZ" \
     && curl -fsSL "https://github.com/denoland/deno/releases/latest/download/$DZ.sha256sum" -o "$D/sum" \
     && [ "$(grep -oiE '[0-9a-f]{64}' "$D/sum" | head -1 | tr A-F a-f)" = "$(sha256sum "$D/$DZ" | cut -d' ' -f1)" ]; then
    unzip -o -q "$D/$DZ" -d /usr/local/bin && chmod 755 /usr/local/bin/deno || fail "deno unpack failed (YouTube links may not work)"
  else fail "deno download or checksum failed (YouTube links may not work)"; fi
  rm -rf "$D"
fi

# ---------------------------------------------------------------- done
sha256sum "$APP/install.sh" > "$STATE/install.sha"
LABEL="finished"
if [ -s "$STATE/errors.txt" ]; then prog "done_with_errors"; else prog "done"; fi
systemctl restart editor-server
echo "== finished $(date -u +%T)"
