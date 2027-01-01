#!/bin/sh
# lcd_running() in src/rpc/mudimodem runs via Lua's os.execute() (sh -c ...).
# BusyBox pgrep -f matches that wrapper shell if the pattern is a plain literal
# "/usr/bin/mudi.py", so get_lcd reports running=true even after mudi.py stops.
# Runs off-box and on the box (safe even while the real mudi.py is running).
#
# Run from the repo root:  sh test/lcd-running.test.sh
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
rpc="$here/src/rpc/mudimodem"
fail() { echo "FAIL: $*"; exit 1; }

# Extract the exact shell_ok("...") command inside local function lcd_running().
line=$(awk '/^local function lcd_running\(\)/,/^end$/' "$rpc" | grep 'shell_ok(' | head -1)
[ -n "$line" ] || fail "no shell_ok(...) inside lcd_running() in src/rpc/mudimodem"
cmd=$(printf '%s\n' "$line" | sed -e 's/^[[:space:]]*return[[:space:]]*shell_ok("//' -e 's/")[[:space:]]*$//')
[ -n "$cmd" ] || fail "could not extract command from: $line"

# Use a unique probe token so the test works even when the real /usr/bin/mudi.py
# is running, while preserving the exact pgrep flags and regex escaping.
tok="mudi_probe_$$"
probe_cmd=$(printf '%s\n' "$cmd" | sed "s/mudi/$tok/g")

# Keep sh -c alive while pgrep runs (as BusyBox ash does under os.execute;
# bash/zsh may exec a lone trailing command and mask the self-match).
if sh -c "$probe_cmd; rc=\$?; exit \$rc"; then
  fail "lcd_running() command self-matched its own sh -c wrapper when stopped: $cmd"
fi

# Now start a stand-in renderer whose argv matches /usr/bin/<tok>.py and verify
# the exact same command succeeds.
sh -c 'while :; do sleep 0.1; done' "/usr/bin/$tok.py" &
dummy=$!
trap 'kill "$dummy" 2>/dev/null; wait "$dummy" 2>/dev/null || true' EXIT
sleep 0.2

if ! sh -c "$probe_cmd; rc=\$?; exit \$rc"; then
  fail "lcd_running() command failed to detect a running renderer: $cmd"
fi

echo "ok: lcd_running() detects a running renderer without self-matching sh -c"
