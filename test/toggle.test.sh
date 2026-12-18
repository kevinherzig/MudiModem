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
 {"id":"ip","name":"With detail","on":"touch $T/ip","off":"rm -f $T/ip","status":"test -f $T/ip",
  "detail":"echo '203.0.113.7 \"q\\\\'; echo second"},
 {"id":"slowdetail","on":"true","off":"true","detail":"sleep 5; echo late"},
 {"id":"longdetail","on":"true","off":"true","detail":"printf '%070d' 0"},
 {"id":"failon","on":"exit 1","off":"true","detail":"echo never"},
 {"id":"noon","name":"No on","off":"true"},
 {"id":"stubborn","name":"Ignores TERM","on":"trap '' TERM; while true; do :; done","off":"true","timeout":1},
 {"id":"dup","on":"true","off":"true"},
 {"id":"dup","on":"true","off":"true"}
]}
EOF
export MUDIMODEM_TOGGLE_DETAIL_TIMEOUT=1

# --- id and action validation (before anything reaches jsonfilter or sh) ---
run "flag'x" on 2>/dev/null; [ $? -eq 2 ] || fail "quote in id must be rejected"
run "a b" on 2>/dev/null;    [ $? -eq 2 ] || fail "space in id must be rejected"
run "../x" on 2>/dev/null;   [ $? -eq 2 ] || fail "path in id must be rejected"
run "" on 2>/dev/null;       [ $? -eq 2 ] || fail "empty id must be rejected"
run "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" on 2>/dev/null; [ $? -eq 2 ] || fail "33-char id must be rejected"
run flag reboot 2>/dev/null; [ $? -eq 2 ] || fail "unknown action must be rejected"
run missing on 2>/dev/null;  [ $? -eq 2 ] || fail "unknown id must be rejected"
grep -q '"ok":false' "$T/state/missing.json" || fail "unknown id must record a failed result ($(ls "$T/state" 2>/dev/null))"
grep -q '"output":' "$T/state/missing.json" || fail "unknown id result missing reason ($(cat "$T/state/missing.json"))"
run dup on 2>/dev/null;      [ $? -eq 2 ] || fail "duplicate id must be rejected"
grep -q '"ok":false' "$T/state/dup.json" || fail "duplicate id must record a failed result"
run noon on 2>/dev/null;     [ $? -eq 2 ] || fail "missing on command must be rejected"
grep -q '"ok":false' "$T/state/noon.json" || fail "missing command must record a failed result"
grep -q 'no on command' "$T/state/noon.json" || fail "missing command reason not recorded ($(cat "$T/state/noon.json"))"
# A bad id is not a safe filename: do not create a result for it.
run "a b" on 2>/dev/null
find "$T/state" -name '* *' | grep -q . && fail "invalid id must not create a result file"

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

# --- a command that ignores SIGTERM is killed, not left holding the lock ---
# The trap is in the shell timeout execs (`sh -c`), so -k's SIGKILL hits that
# process on both GNU timeout and BusyBox timeout. Outer timeout is only a
# backstop so a missing -k cannot hang the suite.
start=$(date +%s)
timeout -k 2 8 sh "$SCRIPT" stubborn on >/dev/null 2>&1
rc=$?
elapsed=$(( $(date +%s) - start ))
[ "$rc" -ne 0 ] || fail "TERM-ignoring command must exit nonzero"
[ "$elapsed" -lt 8 ] || fail "KILL escalation did not stop a TERM-ignoring command (${elapsed}s)"
grep -q '"timed_out":true' "$T/state/stubborn.json" || fail "KILL not flagged timed_out ($(cat "$T/state/stubborn.json"))"
grep -Eq '"rc":137' "$T/state/stubborn.json" || fail "expected SIGKILL rc 137 ($(cat "$T/state/stubborn.json"))"
[ -d "$T/state/stubborn.lock.d" ] && fail "lock left behind after KILL"
grep -q -- '-k' "$SCRIPT" || fail "helper must pass -k to timeout"

# --- existing lock: second run is a no-op ---
mkdir -p "$T/state/flag.lock.d"; rm -f "$T/flag"
run flag on
[ -f "$T/flag" ] && fail "ran despite existing lock"
# stale lock is reaped
touch -t 202001010000 "$T/state/flag.lock.d"
run flag on || fail "stale lock should be reaped"
[ -f "$T/flag" ] || fail "did not run after reaping stale lock"

# --- detail: written by a successful on, removed by off, sanitised, capped ---
D="$T/state/ip.detail"
run ip on || fail "ip on should succeed"
[ -f "$D" ] || fail "on must write the detail file"
grep -Eq '^[0-9]+ 203\.0\.113\.7 q$' "$D" || fail "detail not first line / not sanitised ($(cat "$D"))"
left=$(find "$T/state" \( -name '*.out' -o -name '*.out.*' -o -name '*.tmp' -o -name '*.tmp.*' \) -print)
[ -z "$left" ] || fail "detail temp files left behind: $left"
rm -f "$D"; run ip detail; [ $? -eq 0 ] || fail "detail action must exit 0"
grep -Eq '^[0-9]+ 203\.0\.113\.7 q$' "$D" || fail "detail action did not refresh the file"
run ip off || fail "ip off should succeed"
[ -f "$D" ] && fail "off must remove the detail file"
# a switch in progress owns the detail file: the refresh is a no-op
mkdir -p "$T/state/ip.lock.d"; run ip detail; rmdir "$T/state/ip.lock.d"
[ -f "$D" ] && fail "detail must not run while the toggle is switching"
# a running refresh makes a second one a no-op; an old detail lock is reaped
mkdir -p "$T/state/ip.detail.lock.d"; run ip detail
[ -f "$D" ] && fail "detail must not run while another refresh holds its lock"
touch -t 202001010000 "$T/state/ip.detail.lock.d"; run ip detail
[ -f "$D" ] || fail "stale detail lock should be reaped"
[ -d "$T/state/ip.detail.lock.d" ] && fail "detail lock left behind"
# hard timeout: records the attempt with an empty text
start=$(date +%s)
run slowdetail detail
[ $(( $(date +%s) - start )) -lt 4 ] || fail "detail timeout not enforced"
grep -Eq '^[0-9]+ ?$' "$T/state/slowdetail.detail" || fail "timed-out detail should be empty ($(cat "$T/state/slowdetail.detail"))"
run longdetail detail
[ "$(cut -d' ' -f2- "$T/state/longdetail.detail" | tr -d '\n' | wc -c)" -eq 64 ] || fail "detail not capped at 64 chars"
# a failed on writes no detail; an entry without "detail" never gets a file
run failon on; [ -f "$T/state/failon.detail" ] && fail "failed on must not write a detail"
run flag detail; [ $? -eq 0 ] || fail "detail without a detail field must exit 0"
[ -f "$T/state/flag.detail" ] && fail "entry without detail must not get a detail file"

# --- loose permissions are refused; 600 and 644 are allowed ---
# A status read must not clobber the last on/off result. An on/off attempt
# must record the refusal and must not run the command.
run flag on || fail "flag on before the mode checks"
chmod 660 "$T/toggles.json"
rm -f "$T/flag"
run flag status >/dev/null 2>&1; [ $? -eq 2 ] || fail "group-writable file must reject status"
grep -q '"ok":true' "$T/state/flag.json" || fail "status must not clobber the last result on a loose file"
run flag on >/dev/null 2>&1; [ $? -eq 2 ] || fail "group-writable file must reject on"
[ -f "$T/flag" ] && fail "on command ran from a group-writable toggles.json"
grep -q '"ok":false' "$T/state/flag.json" || fail "loose mode must record a failed result"
grep -q 'writable' "$T/state/flag.json" || fail "loose mode reason missing ($(cat "$T/state/flag.json"))"
chmod 606 "$T/toggles.json"
rm -f "$T/state/flag.json"
run flag on >/dev/null 2>&1; [ $? -eq 2 ] || fail "world-writable file must reject on"
grep -q 'writable' "$T/state/flag.json" || fail "world-writable reason missing"
chmod 640 "$T/toggles.json"
run flag status >/dev/null 2>&1; st=$?
[ "$st" -eq 0 ] || [ "$st" -eq 1 ] || fail "group-readable mode 640 must be allowed (rc $st)"
chmod 600 "$T/toggles.json"
rm -f "$T/flag"
run flag on || fail "mode 600 must be allowed"
[ -f "$T/flag" ] || fail "mode 600 did not run the command"
chmod 644 "$T/toggles.json"
run flag off || fail "mode 644 must be allowed"

# --- missing and broken file still record a result for a valid id ---
mv "$T/toggles.json" "$T/keep.json"
rm -f "$T/state/flag.json"
run flag on 2>/dev/null; [ $? -eq 2 ] || fail "missing file must fail"
grep -q '"ok":false' "$T/state/flag.json" || fail "missing file must record a failed result"
grep -q 'no ' "$T/state/flag.json" || fail "missing file reason not recorded ($(cat "$T/state/flag.json"))"
echo '{"toggles":[{"id":"flag",' > "$T/toggles.json"
run flag on 2>/dev/null; [ $? -eq 2 ] || fail "broken JSON must fail"
grep -q 'unreadable' "$T/state/flag.json" || fail "broken JSON must record a failed result ($(cat "$T/state/flag.json"))"
run flag status 2>/dev/null; [ $? -eq 2 ] || fail "broken JSON status must fail"
# status must not replace the on/off failure with a new result
grep -q 'unreadable' "$T/state/flag.json" || fail "status on a broken file clobbered the result"

# static: get_toggles caps each status and the whole call
rpc=src/rpc/mudimodem
grep -q 'TOGGLE_STATUS_SECS = 2' "$rpc" || fail "per-status cap must be 2s"
grep -q 'TOGGLE_STATUS_BUDGET = 8' "$rpc" || fail "get_toggles must have an overall status budget"
grep -q 'MUDIMODEM_TOGGLE_STATUS_TIMEOUT=' "$rpc" || fail "get_toggles must pass the status cap to the helper"

rm -rf "$T"
echo "toggle OK"
