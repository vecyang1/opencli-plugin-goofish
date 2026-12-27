#!/usr/bin/env bash
# Install non-login-shell-safe launcher wrappers for `xy-chat` and `xy-chat-mcp`.
# Deliberately does NOT claim the `goofish` binary name so this repo coexists
# cleanly alongside PyPI `fancyboi999/goofish-cli`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_DIR="${LOCAL_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$DEST_DIR"

write_wrapper() {
  local name="$1"
  local script_rel="$2"
  local target="$DEST_DIR/$name"

  # Refuse to clobber an unrelated binary/file; replace symlinks or our own wrappers.
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    if ! grep -q "opencli-plugin-goofish launcher" "$target" 2>/dev/null; then
      echo "FAIL: $target already exists and is not managed by opencli-plugin-goofish" >&2
      exit 1
    fi
  fi

  rm -f "$target"
  cat > "$target" <<EOF
#!/usr/bin/env sh
# opencli-plugin-goofish launcher (resolves node/fnm cleanly in non-login shells)
set -eu

resolve_node() {
  if [ -n "\${NODE_BIN:-}" ] && [ -x "\$NODE_BIN" ]; then
    printf '%s\n' "\$NODE_BIN"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    "\$HOME/.local/share/fnm/aliases/default/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"; do
    if [ -x "\$candidate" ]; then
      printf '%s\n' "\$candidate"
      return 0
    fi
  done
  for candidate in \$(ls -1d "\$HOME/.local/share/fnm/node-versions"/*/installation/bin/node 2>/dev/null | sort -Vr); do
    if [ -x "\$candidate" ]; then
      printf '%s\n' "\$candidate"
      return 0
    fi
  done
  return 1
}

NODE_EXE="\$(resolve_node || true)"
if [ -z "\$NODE_EXE" ]; then
  echo "ERROR: node executable not found (checked PATH, fnm default, Homebrew, /usr/local/bin)" >&2
  exit 127
fi

NODE_DIR="\$(dirname "\$NODE_EXE")"
case ":\${PATH:-}:" in
  *":\$NODE_DIR:"*) ;;
  *) PATH="\$NODE_DIR:\${PATH:-}" ;;
esac
export PATH

exec "\$NODE_EXE" "$ROOT/$script_rel" "\$@"
EOF
  chmod +x "$target"
  echo "installed wrapper: $target -> $ROOT/$script_rel"
}

write_wrapper "xy-chat" "bin/xy-chat.js"
write_wrapper "xy-chat-mcp" "bin/xy-chat-mcp.js"
