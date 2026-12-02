#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
ROOT_DIR="$(pwd)"
WORK_DIR="$(mktemp -d /tmp/skc-install.XXXXXX)"
TMP_WORK_DIR="$WORK_DIR/tmp"
mkdir -p "$TMP_WORK_DIR"
export TMPDIR="$TMP_WORK_DIR"
trap 'rm -rf "$WORK_DIR"' EXIT

section() {
	echo ""
	echo "=== $1 ==="
}

smoke_cli() {
	local skc_bin="$1"
	local runtime_dir
	runtime_dir="$(mktemp -d "$WORK_DIR/compiled-runtime.XXXXXX")"
	XDG_DATA_HOME="$runtime_dir/xdg" HOME="$runtime_dir/home" "$skc_bin" --version
	XDG_DATA_HOME="$runtime_dir/xdg" HOME="$runtime_dir/home" "$skc_bin" --help >/dev/null
	XDG_DATA_HOME="$runtime_dir/xdg" HOME="$runtime_dir/home" "$skc_bin" stats --help >/dev/null
	# Spawns the stats sync worker via `new Worker(...)` and waits for a pong.
	# Regression probe for #1011 (browser tab worker) and #1027 (stats sync
	# worker) — both broke silently in compiled binaries because the `with
	# { type: "file" }` import pattern only copies the worker as a raw asset
	# without bundling its imports. `stats --summary` doesn't catch this on a
	# fresh install (no session files = no Worker spawn).
	XDG_DATA_HOME="$runtime_dir/xdg" HOME="$runtime_dir/home" "$skc_bin" --smoke-test
}

find_tarball() {
	local pattern="$1"
	local matches=()
	shopt -s nullglob
	matches=("$pattern")
	shopt -u nullglob

	if [ "${#matches[@]}" -ne 1 ]; then
		echo "Expected exactly one tarball matching: $pattern"
		exit 1
	fi

	echo "${matches[0]}"
}

if [[ "${1:-}" != "--tarball-only" ]]; then
	section "Binary install smoke"
	bun --cwd=packages/natives run build
	bun --cwd=packages/coding-agent run build

	BINARY_DIR="$WORK_DIR/binary-bin"
	mkdir -p "$BINARY_DIR"
	cp packages/coding-agent/dist/skc "$BINARY_DIR/skc"
	smoke_cli "$BINARY_DIR/skc"

	section "Source install smoke"
	SOURCE_BUN_HOME="$WORK_DIR/bun-source"
	(
		export BUN_INSTALL="$SOURCE_BUN_HOME"
		export PATH="$BUN_INSTALL/bin:$PATH"
		bun --cwd="$ROOT_DIR/packages/coding-agent" link
		smoke_cli "$BUN_INSTALL/bin/skc"
	)
fi

stage_linux_x64_optional_package() {
	local target_dir="packages/natives-linux-x64/native"
	rm -rf "$target_dir"
	mkdir -p "$target_dir"
	cp packages/natives/native/pi_natives.linux-x64*.node "$target_dir"/
}

section "Tarball install smoke"
TARBALL_DIR="$WORK_DIR/tarballs"
mkdir -p "$TARBALL_DIR"
if [[ "$(uname -s)" == "Linux" ]]; then
	stage_linux_x64_optional_package
fi
for pkg in utils natives-linux-x64 natives ai agent bridge-client tui stats coding-agent sayknow-cli; do
	(
		cd "$ROOT_DIR/packages/$pkg"
		bun pm pack --destination "$TARBALL_DIR" --quiet >/dev/null
	)
done

utils_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-utils-*.tgz)"
bridge_client_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-bridge-client-*.tgz)"
natives_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-natives-[0-9]*.tgz)"
natives_linux_x64_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-natives-linux-x64-*.tgz)"
ai_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-ai-*.tgz)"
agent_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-agent-core-*.tgz)"
tui_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-tui-*.tgz)"
stats_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-stats-*.tgz)"
coding_agent_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-coding-agent-*.tgz)"
wrapper_tgz="$(find_tarball "$TARBALL_DIR"/sayknow-cli-[0-9]*.tgz)"

TARBALL_HOME="$WORK_DIR/tarball-home"
TARBALL_BUN_HOME="$TARBALL_HOME/.bun"
TARBALL_GLOBAL_DIR="$TARBALL_BUN_HOME/install/global"
TARBALL_CWD="$WORK_DIR/tarball-cwd"
TMUX_SOCKET_DIR="$WORK_DIR/tmux"
mkdir -p "$TARBALL_GLOBAL_DIR" "$TARBALL_CWD" "$TMUX_SOCKET_DIR"
# Keep the isolated server and failed panes available for startup diagnostics.
cat > "$TARBALL_HOME/.tmux.conf" <<'EOF'
set -s exit-empty off
set -g remain-on-exit on
EOF
trap 'TMUX= TMUX_TMPDIR="$TMUX_SOCKET_DIR" tmux kill-server 2>/dev/null || true; rm -rf "$WORK_DIR"' EXIT

# Resolve unpublished packages from their tarballs only when required by the
# wrapper's dependency graph. Installing them directly masks missing dependencies.
cat > "$TARBALL_GLOBAL_DIR/package.json" <<EOF
{
  "overrides": {
    "@sayknow-cli/utils": "$utils_tgz",
    "@sayknow-cli/natives": "$natives_tgz",
    "@sayknow-cli/natives-linux-x64": "$natives_linux_x64_tgz",
    "@sayknow-cli/ai": "$ai_tgz",
    "@sayknow-cli/agent-core": "$agent_tgz",
    "@sayknow-cli/bridge-client": "$bridge_client_tgz",
    "@sayknow-cli/tui": "$tui_tgz",
    "@sayknow-cli/stats": "$stats_tgz",
    "@sayknow-cli/coding-agent": "$coding_agent_tgz"
  }
}
EOF

(
	cd "$TARBALL_CWD"
	clean_env=(env -i HOME="$TARBALL_HOME" BUN_INSTALL="$TARBALL_BUN_HOME"
		PATH="$TARBALL_BUN_HOME/bin:$PATH" TMPDIR="$TMPDIR" TMUX_TMPDIR="$TMUX_SOCKET_DIR"
		TERM=xterm-256color LANG=en_US.UTF-8 SHELL=/bin/sh)
	"${clean_env[@]}" bun add --global "$wrapper_tgz"
	skc_bin="$TARBALL_BUN_HOME/bin/skc"
	"${clean_env[@]}" "$skc_bin" --version
	"${clean_env[@]}" "$skc_bin" --help >/dev/null
	"${clean_env[@]}" "$skc_bin" stats --help >/dev/null
	"${clean_env[@]}" "$skc_bin" --smoke-test
	# Avoid leaving a detached SDK broker after the PTY closes.
	"${clean_env[@]}" SKC_SDK_DISABLE=1 bun "$ROOT_DIR/scripts/install-tests/interactive-startup.ts" "$skc_bin"
	"${clean_env[@]}" SKC_SDK_DISABLE=1 tmux start-server
	"${clean_env[@]}" SKC_SDK_DISABLE=1 bun "$ROOT_DIR/scripts/install-tests/interactive-startup.ts" "$skc_bin" --tmux
)

echo ""
echo "All install method smoke tests passed"
