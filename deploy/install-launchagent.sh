#!/usr/bin/env bash
# Gera o LaunchAgent local.claude-code-mcp-http a partir de deploy/launchd/ e
# imprime os comandos launchctl para carregá-lo. NÃO executa launchctl,
# NÃO lê nem imprime segredos (http_token, token do túnel etc.).
#
# Uso:
#   deploy/install-launchagent.sh                 # grava em ~/Library/LaunchAgents/
#   deploy/install-launchagent.sh --stdout        # só imprime o plist gerado
#   deploy/install-launchagent.sh --output FILE   # grava em FILE
#
# Variáveis: NODE_BIN (padrão /opt/homebrew/bin/node).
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
    --output) OUT="${2:?--output precisa de um caminho}"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "argumento desconhecido: $1" >&2; exit 2 ;;
  esac
done

[ -f "$TEMPLATE" ] || { echo "modelo não encontrado: $TEMPLATE" >&2; exit 1; }
[ -x "$NODE_BIN" ] || echo "aviso: node não encontrado em $NODE_BIN (defina NODE_BIN)" >&2

REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ "$REPO_DIR" != "$HOME/projetos/claude-code-mcp" ]; then
  echo "aviso: o modelo assume o repositório em $HOME/projetos/claude-code-mcp (atual: $REPO_DIR)" >&2
fi

# Escapa caracteres especiais do sed (\, & e o delimitador |) nos valores.
esc() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

render() {
  sed -e '/^<!-- Modelo:/d' \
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
  echo "sem mudanças: $OUT"
else
  if [ -f "$OUT" ]; then
    BAK="$OUT.bak.$(date +%Y%m%d%H%M%S)"
    cp -p "$OUT" "$BAK"
    echo "backup do plist anterior: $BAK"
  fi
  chmod 644 "$TMP"
  mv "$TMP" "$OUT"
  echo "gravado: $OUT"
fi
# Os logs do LaunchAgent ficam em ~/.claude-code-mcp (criado com 700 se não existir).
[ -d "$HOME/.claude-code-mcp" ] || mkdir -m 700 "$HOME/.claude-code-mcp"

cat <<EOF

Para carregar (rode você mesmo; este script não executa launchctl):

  # se já estiver carregado e você quiser aplicar a nova versão:
  launchctl bootout gui/\$(id -u)/$LABEL 2>/dev/null || true
  launchctl bootstrap gui/\$(id -u) "$OUT"
  launchctl kickstart -k gui/\$(id -u)/$LABEL     # reinicia (só se necessário)

Verificar:
  launchctl print gui/\$(id -u)/$LABEL | grep -E 'state|pid'
  curl -s http://127.0.0.1:8765/health
  tail -n 50 ~/.claude-code-mcp/http.stderr.log
EOF
