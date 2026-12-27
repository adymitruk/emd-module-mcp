#!/usr/bin/env bash
# Event Modeling (eventmodeling.ai) <-> Local Hermes one-command bridge.
# Installs/updates emd-mcp into ~/.local/share/emd-mcp, installs & enables the
# portable Hermes plugin (~/.hermes/plugins/eventmodeling), and starts the
# loopback bridge on 127.0.0.1:4789.
set -euo pipefail

REPO_TARBALL="${EMD_MCP_TARBALL:-https://github.com/adymitruk/emd-module-mcp/archive/refs/heads/main.tar.gz}"
INSTALL_DIR="${EMD_MCP_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/emd-mcp}"
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  # Fall back to Hermes Desktop's bundled Node runtime if present
  local bundled
  bundled="$(ls -d "$HERMES_HOME"/tools/node-*/bin/node 2>/dev/null | sort -r | head -n 1 || true)"
  if [ -n "$bundled" ] && [ -x "$bundled" ]; then
    echo "$bundled"
    return 0
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[emd-mcp] Error: Node.js v20+ is required (not found on PATH or in $HERMES_HOME/tools)." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "[emd-mcp] Downloading latest emd-mcp bridge..." >&2
curl -fsSL "$REPO_TARBALL" | tar -xz -C "$TMP_DIR"
SRC_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
if [ -z "$SRC_DIR" ] || [ ! -f "$SRC_DIR/server.mjs" ]; then
  echo "[emd-mcp] Error: Downloaded archive did not contain server.mjs." >&2
  exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")"
rm -rf "${INSTALL_DIR}.new"
mv "$SRC_DIR" "${INSTALL_DIR}.new"
rm -rf "$INSTALL_DIR"
mv "${INSTALL_DIR}.new" "$INSTALL_DIR"
chmod +x "$INSTALL_DIR/server.mjs"

# Install a convenient `emd-mcp` shim in ~/.local/bin if writable
if [ -d "$HOME/.local/bin" ] && [ -w "$HOME/.local/bin" ]; then
  cat > "$HOME/.local/bin/emd-mcp" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$INSTALL_DIR/server.mjs" "\$@"
EOF
  chmod +x "$HOME/.local/bin/emd-mcp"
fi

exec "$NODE_BIN" "$INSTALL_DIR/server.mjs" hermes "$@" </dev/null
