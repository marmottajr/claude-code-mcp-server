#!/usr/bin/env bash
# Generates the local.claude-code-mcp-http LaunchAgent from deploy/launchd/ and
# prints the launchctl commands to load it. Does NOT run launchctl and does
# NOT read or print secrets (http_token, tunnel token, etc.).
#
# Usage:
#   deploy/install-launchagent.sh                 # writes to ~/Library/LaunchAgents/
#   deploy/install-launchagent.sh --stdout        # only prints the generated plist
#   deploy/install-launchagent.sh --output FILE   # writes to FILE
#
# Variables: NODE_BIN (default /opt/homebrew/bin/node).
set -euo pipefail

LABEL="local.claude-code-mcp-http"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/launchd/$LABEL.plist"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
OUT="$HOME/Library/LaunchAgents/$LABEL.plist"
TO_STDOUT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --stdout) TO_STDOUT=1; shift ;;
    --output) OUT="${2:?--output requires a path}"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -f "$TEMPLATE" ] || { echo "template not found: $TEMPLATE" >&2; exit 1; }
[ -x "$NODE_BIN" ] || echo "warning: node not found at $NODE_BIN (set NODE_BIN)" >&2

REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ "$REPO_DIR" != "$HOME/projetos/claude-code-mcp" ]; then
  echo "warning: the template assumes the repository is at $HOME/projetos/claude-code-mcp (current: $REPO_DIR)" >&2
fi

# Escapes sed special characters (\, & and the | delimiter) in the values.
esc() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

render() {
  sed -e '/^<!-- Template:/d' \
      -e "s|__HOME__|$(esc "$HOME")|g" -e "s|__NODE__|$(esc "$NODE_BIN")|g" "$TEMPLATE"
}

if [ "$TO_STDOUT" -eq 1 ]; then
  render
  exit 0
fi

mkdir -p "$(dirname "$OUT")"
TMP="$(mktemp "${OUT}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
render > "$TMP"
plutil -lint "$TMP" >/dev/null

if [ -f "$OUT" ] && cmp -s "$TMP" "$OUT"; then
  echo "no changes: $OUT"
else
  if [ -f "$OUT" ]; then
    BAK="$OUT.bak.$(date +%Y%m%d%H%M%S)"
    cp -p "$OUT" "$BAK"
    echo "backup of previous plist: $BAK"
  fi
  chmod 644 "$TMP"
  mv "$TMP" "$OUT"
  echo "written: $OUT"
fi
# LaunchAgent logs go to ~/.claude-code-mcp (created with mode 700 if missing).
[ -d "$HOME/.claude-code-mcp" ] || mkdir -m 700 "$HOME/.claude-code-mcp"

cat <<EOF

To load it (run this yourself; this script does not run launchctl):

  # if it is already loaded and you want to apply the new version:
  launchctl bootout gui/\$(id -u)/$LABEL 2>/dev/null || true
  launchctl bootstrap gui/\$(id -u) "$OUT"
  launchctl kickstart -k gui/\$(id -u)/$LABEL     # restarts (only if needed)

Verify:
  launchctl print gui/\$(id -u)/$LABEL | grep -E 'state|pid'
  curl -s http://127.0.0.1:8765/health
  tail -n 50 ~/.claude-code-mcp/http.stderr.log
EOF
