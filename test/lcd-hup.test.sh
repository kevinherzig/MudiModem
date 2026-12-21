#!/bin/sh
# set_lcd must reach a running renderer with SIGHUP using only what GL's
# BusyBox ships (pgrep, kill; there is no pkill), without signalling the
# shell that runs the command. Runs off-box (procps) and on the box.
#
# Run from the repo root:  sh test/lcd-hup.test.sh
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
rpc="$here/src/rpc/mudimodem"
fail() { echo "FAIL: $*"; exit 1; }

# The exact shell command set_lcd hands to os.execute().
line=$(grep -n 'kill -HUP' "$rpc" | grep 'os.execute' | head -1)
[ -n "$line" ] || fail "no os.execute(... kill -HUP ...) in src/rpc/mudimodem"
cmd=$(printf '%s\n' "$line" | sed -e 's/^[0-9]*:[[:space:]]*os\.execute("//' -e 's/")[[:space:]]*$//')
case "$cmd" in *pkill*) fail "set_lcd still calls pkill (not in GL's BusyBox): $cmd" ;; esac
grep -n 'os.execute' "$rpc" | grep -q 'pkill' && fail "src/rpc/mudimodem still executes pkill"

tmp=$(mktemp -d)
trap 'kill "$dummy" 2>/dev/null; rm -rf "$tmp"' EXIT
# A stand-in renderer whose command line contains /usr/bin/mudi.py.
sh -c 'trap "echo hup > \"$1\"" HUP; while :; do sleep 0.1; done' /usr/bin/mudi.py "$tmp/got" &
dummy=$!
sleep 0.3

sh -c "$cmd"
rc=$?
[ "$rc" -eq 0 ] || fail "command exited $rc (did it signal its own shell?)"
i=0; while [ ! -f "$tmp/got" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done
[ -f "$tmp/got" ] || fail "the stand-in renderer never received SIGHUP"
echo "ok: set_lcd reaches the renderer with pgrep + kill, no pkill"
