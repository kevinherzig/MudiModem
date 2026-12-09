#!/bin/sh
# Isolation test for mudimodem-toggle. Every path is overridden via env; the
# commands in the test file only touch the temp dir. Uses the box's jsonfilter
# when present, else test/fake-jsonfilter.py (dev box). $1 = script path.
set -u
cd "$(dirname "$0")/.."
SCRIPT="${1:-src/sbin/mudimodem-toggle}"
T=$(mktemp -d)
fail() { echo "FAIL: $1" >&2; rm -rf "$T"; exit 1; }

if command -v jsonfilter >/dev/null 2>&1; then
  JF=jsonfilter
else
  PY=""
  for c in python3 python; do   # skip non-working shims (e.g. a store alias)
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import json' >/dev/null 2>&1; then
      PY=$(command -v "$c"); break
    fi
  done
  [ -n "$PY" ] || fail "need jsonfilter or python3"
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$PY" "$(pwd)/test/fake-jsonfilter.py" > "$T/jsonfilter"
  chmod +x "$T/jsonfilter"
  JF="$T/jsonfilter"
fi
command -v timeout >/dev/null 2>&1 || fail "need timeout"

export MUDIMODEM_TOGGLES_FILE="$T/toggles.json"
export MUDIMODEM_TOGGLE_STATE="$T/state"
export MUDIMODEM_JSONFILTER="$JF"
export MUDIMODEM_TOGGLE_STATUS_TIMEOUT=2
run() { sh "$SCRIPT" "$@"; }

cat > "$T/toggles.json" <<EOF
{"toggles":[
 {"id":"flag","name":"Flag file","on":"touch $T/flag; echo switched on","off":"rm -f $T/flag",
  "status":"test -f $T/flag","timeout":10},
 {"id":"bad","name":"Fails","on":"echo boom >&2; exit 3","off":"true"},
 {"id":"slow","name":"Slow","on":"sleep 5","off":"true","timeout":1},
 {"id":"nostatus","name":"No status","on":"true","off":"true"},
 {"id":"dup","on":"true","off":"true"},
 {"id":"dup","on":"true","off":"true"}
]}
EOF

# --- id and action validation (before anything reaches jsonfilter or sh) ---
run "flag'x" on 2>/dev/null; [ $? -eq 2 ] || fail "quote in id must be rejected"
run "a b" on 2>/dev/null;    [ $? -eq 2 ] || fail "space in id must be rejected"
run "../x" on 2>/dev/null;   [ $? -eq 2 ] || fail "path in id must be rejected"
run "" on 2>/dev/null;       [ $? -eq 2 ] || fail "empty id must be rejected"
run "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" on 2>/dev/null; [ $? -eq 2 ] || fail "33-char id must be rejected"
run flag reboot 2>/dev/null; [ $? -eq 2 ] || fail "unknown action must be rejected"
run missing on 2>/dev/null;  [ $? -eq 2 ] || fail "unknown id must be rejected"
run dup on 2>/dev/null;      [ $? -eq 2 ] || fail "duplicate id must be rejected"

# --- status before / after on / after off ---
[ "$(run flag status)" = off ] || fail "status should be off initially"
run flag on || fail "on should succeed"
[ -f "$T/flag" ] || fail "on command did not run"
[ -d "$T/state/flag.lock.d" ] && fail "lock left behind after on"
grep -q '"ok":true' "$T/state/flag.json" || fail "result not ok ($(cat "$T/state/flag.json"))"
grep -q '"action":"on"' "$T/state/flag.json" || fail "result action missing"
grep -q 'switched on' "$T/state/flag.json" || fail "output tail missing"
[ "$(run flag status)" = on ] || fail "status should be on"
run flag status >/dev/null; [ $? -eq 0 ] || fail "status on must exit 0"
run flag off || fail "off should succeed"
[ "$(run flag status)" = off ] || fail "status should be off again"
run flag status >/dev/null; [ $? -eq 1 ] || fail "status off must exit 1"
[ "$(run nostatus status)" = unknown ] || fail "missing status command should be unknown"

# --- failure records rc and output; quotes/backslashes stripped for JSON ---
run bad on && fail "failing command must exit nonzero"
grep -q '"ok":false' "$T/state/bad.json" || fail "failure not recorded"
grep -q '"rc":3' "$T/state/bad.json" || fail "rc not recorded ($(cat "$T/state/bad.json"))"
grep -q 'boom' "$T/state/bad.json" || fail "stderr tail not recorded"

# --- timeout is enforced ---
start=$(date +%s)
run slow on && fail "timed-out command must exit nonzero"
[ $(( $(date +%s) - start )) -lt 4 ] || fail "timeout not enforced"
grep -q '"timed_out":true' "$T/state/slow.json" || fail "timeout not flagged ($(cat "$T/state/slow.json"))"

# --- existing lock: second run is a no-op ---
mkdir -p "$T/state/flag.lock.d"; rm -f "$T/flag"
run flag on
[ -f "$T/flag" ] && fail "ran despite existing lock"
# stale lock is reaped
touch -t 202001010000 "$T/state/flag.lock.d"
run flag on || fail "stale lock should be reaped"
[ -f "$T/flag" ] || fail "did not run after reaping stale lock"

# --- missing and broken file ---
mv "$T/toggles.json" "$T/keep.json"
run flag on 2>/dev/null; [ $? -eq 2 ] || fail "missing file must fail"
echo '{"toggles":[{"id":"flag",' > "$T/toggles.json"
run flag on 2>/dev/null; [ $? -eq 2 ] || fail "broken JSON must fail"
run flag status 2>/dev/null; [ $? -eq 2 ] || fail "broken JSON status must fail"

rm -rf "$T"
echo "toggle OK"
