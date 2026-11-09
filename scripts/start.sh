#!/bin/sh
# Render start command:  sh scripts/start.sh
#
# Starts the bot with a vulcan binary saved on the persistent disk
# (~/.vulcan, which Render keeps across restarts and deploys), so a restart
# doesn't depend on GitHub being up. The old start command downloaded vulcan
# on every start; on 2026-11-09 GitHub answered 504, the download failed
# silently ("curl | sh" hides it), and the bot crashed without vulcan.
#
# To upgrade vulcan later: delete ~/.vulcan/bin/vulcan in the Render Shell
# and restart -- the next start downloads the latest version.
set -u
CACHE_DIR="${VULCAN_CACHE_DIR:-$HOME/.vulcan/bin}"
CACHED="$CACHE_DIR/vulcan"
INSTALLER_URL="https://github.com/Ellipsis-Labs/vulcan-cli/releases/latest/download/install.sh"

if [ ! -x "$CACHED" ]; then
  echo "No saved vulcan yet -- downloading it"
  attempt=1
  while [ "$attempt" -le 5 ]; do
    if curl -fsSL "$INSTALLER_URL" -o /tmp/vulcan-install.sh && sh /tmp/vulcan-install.sh; then
      break
    fi
    echo "vulcan download failed (attempt $attempt of 5) -- GitHub may be down; retrying in ${VULCAN_RETRY_SLEEP:-20}s"
    attempt=$((attempt + 1))
    sleep "${VULCAN_RETRY_SLEEP:-20}"
  done
  installed="$HOME/.local/bin/vulcan"
  [ -x "$installed" ] || installed="$(command -v vulcan 2>/dev/null || true)"
  if [ -n "$installed" ] && [ -x "$installed" ]; then
    mkdir -p "$CACHE_DIR" && cp "$installed" "$CACHED" && chmod +x "$CACHED"
    echo "Saved vulcan to $CACHED"
  fi
fi

if [ ! -x "$CACHED" ]; then
  echo "Couldn't download vulcan (GitHub unreachable?) and none is saved yet -- exiting so Render tries again"
  exit 1
fi

export VULCAN_BIN="$CACHED"
echo "Using $("$CACHED" --version 2>/dev/null || echo vulcan) from $CACHED"
exec npm start
