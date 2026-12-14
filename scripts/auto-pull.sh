#!/usr/bin/env bash
# ============================================================
# Total Recall — Auto-Pull & Verified Restart (any host)
#
# Runs on a timer on every host that serves a brain from a git checkout
# (install with `total-recall update --install-autopull`). It fast-forwards the
# checkout to origin/main, installs dependencies and rebuilds the dashboard when
# they changed, restarts the brain, and reports success only when /health shows
# the checked-out version.
#
# Environment (all optional):
#   TR_REPO_DIR            checkout to update (default: the repo holding this script)
#   TR_PORT                port the brain serves /health on (default 3000)
#   TR_HOST                host for a brain started here (default 127.0.0.1)
#   TR_AUTOPULL_NO_BUILD=1 never build the dashboard here (laptops — heavy builds
#                          belong on the test host); a changed frontend is logged
# ============================================================

set -euo pipefail

# git pull can rewrite this file while bash is still reading it, so run from a
# private copy of whichever version started.
if [ -z "${TR_AUTOPULL_REEXEC:-}" ]; then
  self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  tmp="$(mktemp "${TMPDIR:-/tmp}/tr-auto-pull.XXXXXX")"
  cp "$0" "$tmp"
  TR_AUTOPULL_SELF="$self" TR_AUTOPULL_REEXEC="$tmp" exec bash "$tmp" "$@"
fi
trap 'rm -f "$TR_AUTOPULL_REEXEC"' EXIT

# Standard paths so every binary resolves under cron or launchd.
NVM_NODE_BIN="$(ls -1d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | tail -n 1 || true)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin${NVM_NODE_BIN:+:$NVM_NODE_BIN}:${PATH:-}"

AGENT_HOME="$HOME/.agent"
LOG_FILE="$AGENT_HOME/logs/auto-pull.log"
SERVER_LOG="$AGENT_HOME/logs/server.log"
mkdir -p "$(dirname "$LOG_FILE")"

log() {
  echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] $1" | tee -a "$LOG_FILE"
}

# Host-local environment (TR_PORT and friends). The brain reads the secrets
# password from this file itself; sourcing it here keeps older installs working.
ENV_FILE="${TR_ENV_FILE:-$AGENT_HOME/tr.env}"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi

# The checkout: explicit, else the repo this script lives in, else the path
# the original droplet install used (/root/auto-pull.sh outside any repo).
if [ -n "${TR_REPO_DIR:-}" ]; then
  REPO_DIR="$TR_REPO_DIR"
elif [ -f "$(dirname "$TR_AUTOPULL_SELF")/../package.json" ]; then
  REPO_DIR="$(cd "$(dirname "$TR_AUTOPULL_SELF")/.." && pwd)"
else
  REPO_DIR="/root/total-recall"
fi
if [ ! -d "$REPO_DIR/.git" ]; then
  log "❌ $REPO_DIR is not a git checkout."
  exit 1
fi
cd "$REPO_DIR"

NODE_BIN="$(command -v node || echo node)"
SERVER_PORT="${TR_PORT:-3000}"
SERVER_HOST="${TR_HOST:-127.0.0.1}"

checkout_version() {
  "$NODE_BIN" -p "require('$REPO_DIR/package.json').version"
}

# The version the RUNNING server reports, or nothing when it is down. A pulled
# checkout proves nothing until the server serving it has restarted.
probe_version() {
  curl -s -m 5 "http://127.0.0.1:$SERVER_PORT/health" 2>/dev/null \
    | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).version||"")}catch{}})' \
    || true
}
# One slow /health answer is not a dead server: a busy brain missed the 5-second probe and the
# old single probe called that "nothing", which triggered a reinstall and restart every few minutes.
running_version() {
  local got="" attempt
  for attempt in 1 2 3; do
    got="$(probe_version)"
    [ -n "$got" ] && break
    [ "$attempt" -lt 3 ] && sleep 5
  done
  printf '%s' "$got"
}

port_in_use() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltn "sport = :$SERVER_PORT" 2>/dev/null | grep -q LISTEN
  else
    lsof -nP -iTCP:"$SERVER_PORT" -sTCP:LISTEN >/dev/null 2>&1
  fi
}

# PIDs of this checkout's brain processes. On macOS they run with relative
# paths (cwd = checkout), so the working directory decides, not the args.
repo_pids() {
  local pid cwd
  for pid in $(pgrep -f "src/server/index.mjs|src/core/daemon-loop.mjs|src/core/dream.mjs|bin/total-recall.mjs start" || true); do
    if [ -d "/proc/$pid" ]; then
      cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
    else
      cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
    fi
    if [ "$cwd" = "$REPO_DIR" ] || ps -o args= -p "$pid" 2>/dev/null | grep -qF "$REPO_DIR/"; then
      echo "$pid"
    fi
  done
  return 0
}

# True only when the process listening on SERVER_PORT executes code from THIS
# checkout. When the server is a global install (e.g.
# /opt/homebrew/lib/node_modules/total-recall-brain), restarting the
# checkout-backed LaunchAgents cannot change what /health reports — so the
# version comparison can never converge and every cycle killed the daemon for
# nothing. See the guard in the "up to date but not serving" branch below.
server_runs_from_checkout() {
  local pid cwd
  pid="$(lsof -nP -iTCP:"$SERVER_PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1)"
  [ -n "$pid" ] || return 1
  cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
  [ "$cwd" = "$REPO_DIR" ] && return 0
  ps -o args= -p "$pid" 2>/dev/null | grep -qF "$REPO_DIR/" && return 0
  return 1
}

# macOS: the LaunchAgents that run this checkout (KeepAlive jobs whose program
# or working directory is the repo).
launch_agent_labels() {
  [ "$(uname)" = "Darwin" ] || return 0
  local plist
  for plist in "$HOME"/Library/LaunchAgents/*.plist; do
    [ -f "$plist" ] || continue
    [ "$(basename "$plist")" = "com.totalrecall.autopull.plist" ] && continue
    if /usr/libexec/PlistBuddy -c "Print :WorkingDirectory" "$plist" 2>/dev/null | grep -qx "$REPO_DIR" \
      || /usr/libexec/PlistBuddy -c "Print :ProgramArguments" "$plist" 2>/dev/null | grep -qF "$REPO_DIR/"; then
      /usr/libexec/PlistBuddy -c "Print :Label" "$plist" 2>/dev/null || true
    fi
  done
  return 0
}

# Use the same disk admission policy as Core's automatic updates. Resolve the
# helper relative to the original script, not the temporary self-copy or cwd.
check_install_space() {
  local helper
  helper="$(dirname "$TR_AUTOPULL_SELF")/../src/core/update-disk-pressure.mjs"
  [ -f "$helper" ] || helper="$REPO_DIR/src/core/update-disk-pressure.mjs"
  "$NODE_BIN" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    import path from "node:path";
    const { updateDiskPressure } = await import(pathToFileURL(path.resolve(process.argv[1])).href);
    const pressure = updateDiskPressure(process.argv[2], {operation:"source-stage"});
    if (pressure) { console.error(JSON.stringify(pressure)); process.exitCode = 1; }
  ' "$helper" "$REPO_DIR"
}

build_frontend() {
  [ -f "$REPO_DIR/frontend/package.json" ] || return 0
  if [ "${TR_AUTOPULL_NO_BUILD:-}" = "1" ]; then
    log "⚠️ Dashboard not rebuilt here (TR_AUTOPULL_NO_BUILD=1); the served dist may be stale."
    return 0
  fi
  log "Building frontend (vite)..."
  (
    cd "$REPO_DIR/frontend"
    # The frontend is an npm workspace: dependencies are installed once at the root and hoisted.
    VITE_JS="$REPO_DIR/node_modules/vite/bin/vite.js"
    if [ ! -f "$VITE_JS" ] && [ ! -f ./node_modules/vite/bin/vite.js ]; then
      check_install_space || { log "❌ Dependency restoration deferred: insufficient verified disk space."; exit 1; }
      install_deps || exit $?
    fi
    [ -f "$VITE_JS" ] || VITE_JS=./node_modules/vite/bin/vite.js
    if "$NODE_BIN" "$VITE_JS" build >> "$LOG_FILE" 2>&1; then
      log "✅ Frontend vite build complete."
    else
      log "⚠️ Frontend build failed — serving the previous dist if present."
    fi
  ) || { log "❌ Frontend dependency restoration failed; not restarting."; return 1; }
}

restart_brain() {
  local labels pid want got=""
  labels="$(launch_agent_labels)"
  local mode_status=0
  check_automatic_release_mode || mode_status=$?
  if [ "$mode_status" != 0 ]; then
    log "Restart deferred: restricted or unverifiable daemon restart configuration."
    return 1
  fi

  log "Stopping existing processes..."
  # The daemon the server spawns is not a launchd job: kill it first or it
  # survives the restart as an orphan running old code.
  for pid in $(repo_pids); do kill "$pid" 2>/dev/null || true; done

  if [ -n "$labels" ]; then
    for label in $labels; do
      log "Restarting LaunchAgent $label"
      launchctl kickstart -k "gui/$(id -u)/$label" || log "⚠️ kickstart $label failed"
    done
  else
    for _ in $(seq 1 20); do port_in_use || break; sleep 1; done
    for pid in $(repo_pids); do kill -9 "$pid" 2>/dev/null || true; done
    if port_in_use; then
      log "❌ Port $SERVER_PORT is still held by another process; not starting a second server."
      exit 1
    fi
    # The index.mjs watchdog starts the daemon.
    log "Starting the standalone server on $SERVER_HOST:$SERVER_PORT..."
    # Append, never truncate: the daemon's log policy trims this file in place,
    # and a non-append writer would keep its old offset and leave a sparse file.
    nohup "$NODE_BIN" "$REPO_DIR/bin/total-recall.mjs" start --port "$SERVER_PORT" --host "$SERVER_HOST" >> "$SERVER_LOG" 2>&1 &
  fi

  want="$(checkout_version)"
  for _ in $(seq 1 60); do
    got="$(running_version)"
    [ "$got" = "$want" ] && break
    sleep 2
  done
  if [ "$got" != "$want" ]; then
    log "❌ Restart failed: /health on port $SERVER_PORT reports '${got:-nothing}', checkout is $want."
    [ -f "$SERVER_LOG" ] && tail -20 "$SERVER_LOG" | tee -a "$LOG_FILE"
    exit 1
  fi
  log "✅ Brain is serving $got on port $SERVER_PORT."
}

# Return 3 when a known or unreadable live runtime holds this checkout. No
# restart or destructive installer is allowed on that path.
staged_source_install() {
  local helper status=0
  helper="$(dirname "$TR_AUTOPULL_SELF")/../src/core/source-checkout-install.mjs"
  [ -f "$helper" ] || helper="$REPO_DIR/src/core/source-checkout-install.mjs"
  "$NODE_BIN" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    import path from "node:path";
    const { installSourceDependencies } = await import(pathToFileURL(path.resolve(process.argv[1])).href);
    const result = installSourceDependencies(process.argv[2], { commit: process.argv[3] || undefined });
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : result.serving ? 3 : 1;
  ' "$helper" "$REPO_DIR" "${1:-}" >> "$LOG_FILE" 2>&1 || status=$?
  return "$status"
}

install_deps() {
  local status=0
  check_install_space || { log "❌ Dependency restoration deferred: insufficient verified disk space."; return 1; }
  log "Preparing and verifying staged npm dependencies..."
  staged_source_install "${1:-}" || status=$?
  if [ "$status" = 3 ]; then
    log "Dependency update deferred: a live or unreadable runtime may use the checkout."
    return 3
  elif [ "$status" != 0 ]; then
    log "❌ Staged dependency update failed; not restarting."
    return 1
  fi
  lock_hash > "$LOCK_STAMP" 2>/dev/null || true
}

# npm ci deletes node_modules before reinstalling, so every total-recall command that runs
# meanwhile fails (a deploy broke mid-upload this way). Reinstall only when the lockfile
# changed since the last successful install.
LOCK_STAMP="$REPO_DIR/node_modules/.tr-auto-pull-lock.sha256"
lock_hash() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$REPO_DIR/package-lock.json"; else sha256sum "$REPO_DIR/package-lock.json"; fi | cut -d' ' -f1
}
deps_current() {
  local pending
  pending="$(git -C "$REPO_DIR" rev-parse --git-path tr-dependency-publication-pending.json 2>/dev/null || true)"
  if [ -n "$pending" ]; then
    case "$pending" in /*) ;; *) pending="$REPO_DIR/$pending" ;; esac
    [ ! -f "$pending" ] || return 1
  fi
  [ -d "$REPO_DIR/node_modules" ] || return 1
  if [ -f "$LOCK_STAMP" ]; then
    # A matching stamp is not proof that the installed tree is still intact.
    [ "$(cat "$LOCK_STAMP")" = "$(lock_hash)" ] || return 1
  fi
  # No stamp: the tree was installed by something other than this script (npm install,
  # the brain updater), which never writes it. Wiping a complete tree for that reason
  # cost a full npm ci on every version mismatch, broke every total-recall command for
  # its duration, and during a Time Machine snapshot every rewrite stays on the disk
  # (2026-11-10, ~20 GB pinned). The tree is current when every locked package is on disk
  # at its locked version, read from each package's own package.json; optional packages for
  # other platforms are never installed and do not count, nor do workspace links.
  # (`npm ls --all` cannot decide this: it fails on those unmet optional dependencies.)
  # npm's record of the tree (node_modules/.package-lock.json) is not read: a lockfile-only
  # install rewrites it without installing, so it reported stale trees current (2026-11-12).
  if "$NODE_BIN" -e '
    const fs = require("fs"), path = require("path");
    const [lockFile, root] = process.argv.slice(1);
    const lock = require(lockFile).packages;
    if (!lock) process.exit(1);
    if (!fs.existsSync(path.join(root, "node_modules"))) process.exit(1);
    for (const [key, entry] of Object.entries(lock)) {
      if (!key.startsWith("node_modules/") && !key.includes("/node_modules/")) continue;
      if (entry.link) {
        try {
          const link = path.join(root, key);
          if (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(path.resolve(root, entry.resolved))) process.exit(1);
        } catch { process.exit(1); }
        continue;
      }
      let version;
      try { version = JSON.parse(fs.readFileSync(path.join(root, key, "package.json"), "utf8")).version; }
      catch { if ((entry.optional || entry.peer) && !fs.existsSync(path.join(root, key))) continue; process.exit(1); }
      if (entry.version && version !== entry.version) process.exit(1);
    }' "$REPO_DIR/package-lock.json" "$REPO_DIR" >/dev/null 2>&1; then
    lock_hash > "$LOCK_STAMP" 2>/dev/null || true
    return 0
  fi
  return 1
}

log "Checking $REPO_DIR (node: $NODE_BIN)"

# Never touch a checkout someone is developing in: only a clean main with
# nothing unpushed is updated. Files the install step regenerates (the
# repo-expert file counts) are restored first so they do not block updates.
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" != "main" ]; then
  log "⏭️ On branch '$BRANCH', not main — not updating."
  exit 0
fi
# An embedded repository (gitlink) that moved on its own is not local work in
# this checkout, and a fast-forward never touches it; counting it as a change
# stopped one host from updating at all.
if ! git diff --quiet --ignore-submodules=all || ! git diff --cached --quiet --ignore-submodules=all; then
  log "⏭️ Uncommitted changes to tracked files — not updating: $(git diff --name-only --ignore-submodules=all HEAD | head -5 | tr '\n' ' ')"
  exit 0
fi

# The timer is not an authorized service-activation path on a restricted
# host. In particular a code-only merge must not bypass release admission
# or restart a daemon whose persistent restriction has not been verified.
# Manual managed releases can use the staged admission and health checks.
check_automatic_release_mode() {
  local helper
  helper="$(dirname "$TR_AUTOPULL_SELF")/../src/core/restricted-release-admission.mjs"
  [ -f "$helper" ] || helper="$REPO_DIR/src/core/restricted-release-admission.mjs"
  AGENT_DIR="${AGENT_DIR:-$AGENT_HOME}" TR_DAEMON_MODE="${TR_DAEMON_MODE:-}" "$NODE_BIN" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    import path from "node:path";
    try {
      const { requiredReleaseDaemonMode } = await import(pathToFileURL(path.resolve(process.argv[1])).href);
      const mode = requiredReleaseDaemonMode();
      if (mode === "memory-only") process.exitCode = 3;
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  ' "$helper"
}

MODE_STATUS=0
check_automatic_release_mode || MODE_STATUS=$?
if [ "$MODE_STATUS" = 3 ]; then
  log "Automatic source update deferred: memory-only daemon restriction requires an explicitly managed release."
  exit 0
elif [ "$MODE_STATUS" != 0 ]; then
  log "Automatic source update refused: daemon restart configuration could not be verified."
  exit 1
fi

git fetch -q origin main
LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse origin/main)"
AHEAD="$(git rev-list --count origin/main..HEAD)"
if [ "$AHEAD" != "0" ]; then
  log "⏭️ $AHEAD local commit(s) not on origin/main — not updating."
  exit 0
fi

# A previously interrupted source/dependency publication must be repaired
# before another merge or any restart, even when versions happen to match.
PENDING="$(git rev-parse --git-path tr-dependency-publication-pending.json)"
if [ -f "$PENDING" ]; then
  log "Interrupted dependency publication detected."
  status=0
  install_deps "$REMOTE" || status=$?
  [ "$status" = 3 ] && exit 0
  [ "$status" = 0 ] || exit 1
  LOCAL="$(git rev-parse HEAD)"
fi

if [ "$LOCAL" = "$REMOTE" ]; then
  # Up to date — but only a running server on this version counts. A previous
  # failed restart would otherwise never be retried.
  RUNNING="$(running_version)"
  WANT="$(checkout_version)"
  if [ "$RUNNING" = "$WANT" ]; then
    if [ -f "$REPO_DIR/package-lock.json" ] && ! deps_current; then
      log "Dependency repair deferred: the running version is current but its checkout dependencies require verification."
      exit 0
    fi
    log "✅ Up to date and serving $WANT."
    exit 0
  fi
  # A restart can only reconcile the versions if the server actually runs from
  # this checkout. When it does not, this branch is unsatisfiable: killing the
  # daemon and kickstarting checkout-backed LaunchAgents changes nothing about
  # /health, so the mismatch repeats forever — and each cycle cost a daemon boot
  # (81 FSEvents watchers + a full 80-repo re-walk) plus ~137s of failing
  # verification. Report it once and stop instead of looping.
  if ! server_runs_from_checkout; then
    log "ℹ️ Checkout is $WANT but the server reports '${RUNNING:-nothing}' from outside this checkout (global install) — a restart cannot change that. Not restarting."
    exit 0
  fi
  if deps_current; then
    log "⚠️ Code is up to date but the server reports '${RUNNING:-nothing}', not $WANT. Dependencies are current; restarting only."
  else
    log "⚠️ Code is up to date but the server reports '${RUNNING:-nothing}', not $WANT. Reinstalling and restarting."
    status=0
    install_deps || status=$?
    [ "$status" = 3 ] && exit 0
    [ "$status" = 0 ] || exit 1
    build_frontend
  fi
  restart_brain
  exit 0
fi

# Install the candidate in isolation before any dependency-changing merge.
# Source and dependencies are separate filesystem objects, so an active
# checkout is deferred instead of exposing a running process to mixed versions.
log "🔄 Update: $LOCAL → $REMOTE"
if ! git diff --quiet "$LOCAL" "$REMOTE" -- package.json package-lock.json npm-shrinkwrap.json .npmrc ':(glob)**/package.json'; then
  check_install_space || { log "❌ Update deferred before fast-forward: insufficient verified disk space."; exit 1; }
  status=0
  install_deps "$REMOTE" || status=$?
  [ "$status" = 3 ] && exit 0
  [ "$status" = 0 ] || exit 1
else
  git merge --ff-only -q origin/main
fi

if ! git diff --quiet "$LOCAL" HEAD -- frontend/; then
  build_frontend
fi

restart_brain

if [ -d "$REPO_DIR/knowledge-catalog/.git" ]; then
  (cd "$REPO_DIR/knowledge-catalog" && git pull -q origin main) || true
fi

log "🎉 Updated and verified: serving $(checkout_version)."
