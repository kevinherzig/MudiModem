#!/bin/sh
# Boot-order test for the Python procd services.
#
# After a keep-settings FOTA the interpreter is gone until mudimodem-lcddeps
# heal reinstalls it. collectd (START=95) and speedtestd (START=96) used to
# open a procd instance immediately, exit 127, and burn the default 5 respawns
# before heal finished. They must defer — no procd instance — and ask heal to
# start them later. This runs the real start_service with stubbed procd and a
# stub guard, so it never touches a device.
#
# $1 optional: path to the collectd init (default: the repo copy).
# $2 optional: path to the speedtestd init.
set -eu

REPO=$(cd "$(dirname "$0")/.." && pwd)
COLLECTD=${1:-$REPO/src/etc/init.d/mudimodem-collectd}
SPEEDTEST=${2:-$REPO/src/etc/init.d/mudimodem-speedtestd}

fail() { echo "FAIL: $1" >&2; exit 1; }
pass() { echo "  ok: $1"; }

[ -f "$COLLECTD" ] || fail "no collectd init at $COLLECTD"
[ -f "$SPEEDTEST" ] || fail "no speedtestd init at $SPEEDTEST"

WORK=$(mktemp -d)
export WORK
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/deps" <<'EOF'
#!/bin/sh
echo "$*" >> "$WORK/deps.log"
if [ "$1" = check-runtime ]; then
    [ -f "$WORK/runtime_ok" ] && exit 0
    exit 1
fi
exit 0
EOF
chmod +x "$WORK/deps"

prepare() {
    sed "s|/usr/sbin/mudimodem-lcddeps|$WORK/deps|g" "$1" > "$2"
}

prepare "$COLLECTD" "$WORK/collectd.init"
prepare "$SPEEDTEST" "$WORK/speedtestd.init"

# Run start_service in a subshell so the two inits do not clobber each other.
# procd_* and logger are stubs. The real init is sourced (its shebang is a comment).
run_start() {
    init=$1
    no_heal=${2:-}
    : > "$WORK/procd.log"
    : > "$WORK/deps.log"
    : > "$WORK/logger.log"
    (
        procd_open_instance() { echo open >> "$WORK/procd.log"; }
        procd_set_param() { echo "param $*" >> "$WORK/procd.log"; }
        procd_close_instance() { echo close >> "$WORK/procd.log"; }
        logger() { echo "$*" >> "$WORK/logger.log"; }
        if [ "$no_heal" = noheal ]; then
            MUDIMODEM_NO_HEAL=1
        else
            unset MUDIMODEM_NO_HEAL || true
        fi
        # shellcheck disable=SC1090
        . "$init"
        start_service
        wait
    )
}

echo "== python service boot order =="

# --- python missing: defer, spawn heal, do not open procd ---
rm -f "$WORK/runtime_ok"
for pair in "$WORK/collectd.init:collectd" "$WORK/speedtestd.init:speedtestd"; do
    init=${pair%%:*}
    name=${pair##*:}
    run_start "$init"
    grep -q open "$WORK/procd.log" && fail "$name opened a procd instance while python was missing"
    grep -q 'check-runtime' "$WORK/deps.log" || fail "$name did not probe check-runtime"
    grep -q heal "$WORK/deps.log" || fail "$name did not spawn heal while python was missing"
    grep -q 'deferring' "$WORK/logger.log" || fail "$name did not log the deferral"
    pass "$name defers and spawns heal when the runtime probe fails"
done

# --- install/deploy restart: still no procd, and no background heal ---
run_start "$WORK/collectd.init" noheal
grep -q open "$WORK/procd.log" && fail "NO_HEAL still must not open procd when python is missing"
grep -q heal "$WORK/deps.log" && fail "NO_HEAL must not background a heal (it races lcddeps install)"
grep -q 'check-runtime' "$WORK/deps.log" || fail "NO_HEAL must still probe before deciding"
pass "MUDIMODEM_NO_HEAL defers without spawning heal"

# --- python present: open procd, do not heal ---
: > "$WORK/runtime_ok"
run_start "$WORK/collectd.init"
grep -q open "$WORK/procd.log" || fail "collectd must open procd when check-runtime passes"
grep -q heal "$WORK/deps.log" && fail "collectd must not heal when the runtime is already up"
grep -q 'command /usr/bin/python3' "$WORK/procd.log" \
    || fail "collectd must still exec /usr/bin/python3"
pass "collectd opens procd only after check-runtime succeeds"

run_start "$WORK/speedtestd.init"
grep -q open "$WORK/procd.log" || fail "speedtestd must open procd when check-runtime passes"
grep -q heal "$WORK/deps.log" && fail "speedtestd must not heal when the runtime is already up"
pass "speedtestd opens procd only after check-runtime succeeds"

# --- guard script absent: previous installs without lcddeps still start ---
chmod -x "$WORK/deps"
run_start "$WORK/collectd.init"
grep -q open "$WORK/procd.log" || fail "a missing guard must not block collectd (older installs)"
grep -q heal "$WORK/deps.log" && fail "a non-executable guard must not be spawned"
pass "collectd starts when mudimodem-lcddeps is not installed"
chmod +x "$WORK/deps"

# --- audit: every boot hook that execs python gates on the guard ---
# Shell services (glbattlimit, its hotplug) must not grow a python dependency.
if [ -f "$REPO/src/etc/init.d/glbattlimit" ]; then
    grep -q python "$REPO/src/etc/init.d/glbattlimit" \
        && fail "glbattlimit init is shell; a python dependency would die the same way at boot"
    grep -q python "$REPO/src/hotplug/20-glbattlimit" \
        && fail "glbattlimit hotplug is shell; it must not call python"
    found=0
    for f in "$REPO"/src/etc/init.d/* "$REPO"/src/lcd/*.init "$REPO"/src/hotplug/*; do
        [ -f "$f" ] || continue
        grep -q python3 "$f" || continue
        found=1
        grep -q mudimodem-lcddeps "$f" \
            || fail "$(basename "$f") execs python3 without the lcddeps gate"
    done
    [ "$found" -eq 1 ] || fail "expected at least one python3 init"
    # no cron. The library tool's header says refresh is manual; a cron entry
    # would hit the same missing-interpreter failure and nobody would respawn it.
    find "$REPO" -name '*cron*' -o -name 'crontab' | grep -q . \
        && fail "a cron entry would run before heal and has no procd to retry it"
    grep -q 'MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-collectd restart' "$REPO/install.sh" \
    || fail "install.sh must not background a heal from the collectd restart"
grep -q 'MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-collectd restart' "$REPO/tools/deploy.sh" \
    || fail "deploy.sh must not background a heal from the collectd restart"
grep -q 'MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-speedtestd restart' "$REPO/install.sh" \
    || fail "install.sh must not background a heal from the speedtestd restart"
script_line=$(grep -n 'cp_install src/sbin/mudimodem-lcddeps' "$REPO/install.sh" | head -1 | cut -d: -f1)
geom_line=$(grep -n '^lcd_geom=' "$REPO/install.sh" | head -1 | cut -d: -f1)
[ -n "$script_line" ] && [ -n "$geom_line" ] && [ "$script_line" -lt "$geom_line" ] \
    || fail "the lcddeps script must be installed even when the box has no front panel"
pass "install and deploy keep the boot gate and do not race opkg"
fi

echo "PASS: python service boot order"
