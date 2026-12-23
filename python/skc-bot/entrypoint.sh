#!/usr/bin/env bash
# skc-bot container entrypoint. No per-boot pip installs — everything is baked
# into the image; we only sanity-check the runtime mount and create state dirs.
#
# Used by both the orchestrator (CMD: `python -m skc_bot serve`) and the
# sibling gh-proxy (compose command: `python -m skc_bot.proxy serve`). The
# proxy role does NOT need a $SKC_ROOT pi checkout — it never runs skc.
set -euo pipefail

# Shared git metadata under /data/workspaces/_pool is intentionally group
# writable by the `skc` group so interrupted work can resume on a different
# slot user. Keep new files and directories compatible with that model.
umask 0002

# Detect the proxy role by inspecting the command. Compose passes `command:`
# as $@ here (after tini --), so $1=python, $2=-m, $3=skc_bot.proxy is the
# canonical shape; we also accept a single concatenated arg for safety.
is_proxy_role=0
if [ "${1:-}" = "python" ] && [ "${2:-}" = "-m" ] && [[ "${3:-}" == skc_bot.proxy* ]]; then
    is_proxy_role=1
elif [[ "${1:-}" == *"skc_bot.proxy"* ]]; then
    is_proxy_role=1
fi

# The agent subprocess can read every world-readable file in this container, so
# never start with a `.env` in reach: one in a mounted package, one from the
# checkout root if the mount was widened, or one baked into /pi by a base image
# built before `Dockerfile.dockerignore` excluded it. node_modules holds
# published packages, not the operator's files, so it is not searched.
if [ "$is_proxy_role" -eq 0 ]; then
    for root in "${SKC_ROOT:-/work/skc}" /pi; do
        [ -d "$root" ] || continue
        env_files="$(find -H "$root" -name node_modules -prune -o -name '.env*' ! -name .env.example ! -type d -print)"
        if [ -n "$env_files" ]; then
            echo "skc-bot: refusing to start: the agent could read the secrets in:" >&2
            echo "$env_files" >&2
            echo "skc-bot: move these files out of the checkout, or rebuild the base image (bun run skc:image) if they are under /pi." >&2
            exit 1
        fi
    done
fi

/usr/sbin/groupadd -f -g 2000 skc
max_slots="${SKC_BOT_MAX_CONCURRENCY:-8}"
for i in $(seq 1 "$max_slots"); do
    user="skc-$i"
    slot_group="skc-$i"
    slot_id=$((2000 + i))
    /usr/sbin/groupadd -f -g "$slot_id" "$slot_group"
    id -u "$user" >/dev/null 2>&1 || /usr/sbin/useradd -u "$slot_id" -g "$slot_group" -G skc -M -N -s /usr/sbin/nologin "$user"
    /usr/sbin/usermod -g "$slot_group" -a -G skc "$user"
done

if [ "$is_proxy_role" -eq 1 ]; then
    exec "$@"
fi

: "${SKC_ROOT:=/work/skc}"
if [ ! -d "$SKC_ROOT/packages/coding-agent" ]; then
    echo "skc-bot: SKC_ROOT=$SKC_ROOT does not look like a pi checkout (no packages/coding-agent/)" >&2
    exit 1
fi

mkdir -p /data/workspaces /data/workspaces/_pool /data/logs
# Persistent build caches under the /data volume. CARGO_HOME,
# CARGO_TARGET_DIR, and RUSTUP_HOME are pinned to these paths in the image ENV
# so every per-issue worktree shares one cargo target/toolchain. Bun install
# cache is workspace-private; a shared cache is unsafe across slot users
# because bun may chmod/chown its cache root to the first writer.
mkdir -p /data/cache/cargo /data/cache/cargo-target /data/cache/rustup /data/cache/skc-natives
chown -R root:skc /data/cache /data/workspaces/_pool
find /data/cache /data/workspaces/_pool -type d -exec chmod 2770 {} +
find /data/cache /data/workspaces/_pool -type f -perm /111 -exec chmod 0770 {} +
find /data/cache /data/workspaces/_pool -type f ! -perm /111 -exec chmod 0660 {} +
chmod 0700 /data/logs


rm -rf /srv/agent-home/.agent /srv/agent-home/.skc/agent
mkdir -p /srv/agent-home/.agent /srv/agent-home/.skc/agent
if [ -e /srv/agent-home-stage/.agent ]; then
    cp -a /srv/agent-home-stage/.agent/. /srv/agent-home/.agent/
fi
if [ -e /srv/agent-home-stage/.skc/agent ]; then
    cp -a /srv/agent-home-stage/.skc/agent/. /srv/agent-home/.skc/agent/
fi
chown -R root:root /srv/agent-home || true
find /srv/agent-home -type d -exec chmod 0755 {} +
find /srv/agent-home -type f -exec chmod 0644 {} +

touch /data/skc_bot.sqlite
chown root:root /data/skc_bot.sqlite
chmod 0600 /data/skc_bot.sqlite
for db_file in /data/skc_bot.sqlite-wal /data/skc_bot.sqlite-shm; do
    if [ -e "$db_file" ]; then
        chown root:root "$db_file"
        chmod 0600 "$db_file"
    fi
done

exec "$@"
