#!/bin/sh
# Issue #25: a long-lived process started from an nginx worker must not keep
# the worker's listen sockets. nginx does not set FD_CLOEXEC on those sockets,
# so a child that only redirects 0-2 still holds :80/:443 and a later nginx
# restart fails with "Address in use".
#
# This harness opens a TCP listener without CLOEXEC, lets a child inherit it,
# runs the shipped scripts the same way the RPC backend does, then checks that
# the live child no longer holds that listener and that the port can be bound.
#
# Run from the repo root:  sh test/nginx-fds.test.sh
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "  ok  - $1"; }

command -v python3 >/dev/null 2>&1 || fail "python3 is required"

# Each shipped long-lived helper must close extras, with a /proc-less fallback.
for f in src/sbin/glbattlimit src/sbin/mudimodem-selfupdate \
         src/sbin/mudimodem-revert src/sbin/mudimodem-toggle install.sh; do
    grep -q 'close_extra_fds' "$ROOT/$f" || fail "$f does not close inherited fds"
    grep -q '/proc/self/fd' "$ROOT/$f" || fail "$f has no /proc fd walk"
    grep -q '\[ -S ' "$ROOT/$f" || fail "$f does not close socket fds only"
    grep -q '255' "$ROOT/$f" || fail "$f has no /proc-less fd fallback"
done
grep -q 'close_extra_fds' "$ROOT/tools/mudimodem-speedtest.py" \
    || fail "speedtest runner does not close inherited fds"
grep -q 'close_extra_fds()' "$ROOT/tools/mudimodem-speedtest.py" \
    || fail "speedtest runner is missing close_extra_fds()"
if grep -q 'nohup "$0" _watch' "$ROOT/src/sbin/glbattlimit"; then
    fail "glbattlimit still backgrounds _watch with nohup and inherited fds"
fi

WORK=$(mktemp -d)
WATCH_BIN=
cleanup() {
    if [ -n "${WATCH_BIN:-}" ] && [ -x "$WATCH_BIN" ]; then
        "$WATCH_BIN" off >/dev/null 2>&1 || true
    fi
    rm -rf "$WORK"
}
trap cleanup EXIT

# Start CMD with an inherited non-CLOEXEC listener. While CMD (or a daemon it
# left behind) is alive, the listener must be gone from that process and the
# port must be bindable. $1 = label, $2 = seconds to wait for the child to
# close fds, rest = command.
assert_releases_listener() {
    label=$1
    wait_s=$2
    shift 2
    python3 - "$label" "$wait_s" "$@" << 'PY'
import fcntl, os, socket, subprocess, sys, time

label, wait_s = sys.argv[1], float(sys.argv[2])
cmd = sys.argv[3:]
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0))
s.listen(1)
flags = fcntl.fcntl(s.fileno(), fcntl.F_GETFD)
fcntl.fcntl(s.fileno(), fcntl.F_SETFD, flags & ~fcntl.FD_CLOEXEC)
port = s.getsockname()[1]
ino = os.fstat(s.fileno()).st_ino
p = subprocess.Popen(cmd, pass_fds=(s.fileno(),),
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
deadline = time.time() + wait_s
while time.time() < deadline:
    if p.poll() is not None:
        break
    leaked = False
    fd_dir = "/proc/%d/fd" % p.pid
    if os.path.isdir(fd_dir):
        for name in os.listdir(fd_dir):
            try:
                target = os.readlink(os.path.join(fd_dir, name))
            except OSError:
                continue
            if target == "socket:[%d]" % ino:
                leaked = True
    if not leaked:
        break
    time.sleep(0.1)
else:
    if p.poll() is None:
        s.close()
        raise SystemExit("%s still holds inherited listener inode %s pid=%s"
                         % (label, ino, p.pid))

s.close()
probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    probe.bind(("127.0.0.1", port))
except OSError as e:
    raise SystemExit("%s: port %s still in use after close (%s)" % (label, port, e))
finally:
    probe.close()
if p.poll() is None:
    p.wait(timeout=8)
print("%s released listener on port %s" % (label, port))
PY
}

echo "1. selfupdate drops an inherited listener"
assert_releases_listener selfupdate 1.5 \
    env MUDIMODEM_UPDATE_LOCK="$WORK/upd.lock" \
        MUDIMODEM_UPDATE_RESULT="$WORK/upd.json" \
        MUDIMODEM_UPDATE_LOG="$WORK/upd.log" \
        MUDIMODEM_UPDATE_CMD="sleep 2" \
    sh "$ROOT/src/sbin/mudimodem-selfupdate" \
    || fail "selfupdate kept the inherited listener"
pass "selfupdate released inherited listener"

echo "2. revert watch drops an inherited listener"
assert_releases_listener revert 1.5 \
    env MUDIMODEM_DRY=1 MUDIMODEM_WINDOW=2 \
        MUDIMODEM_PENDING="$WORK/pending" MUDIMODEM_ARMED="$WORK/armed" \
        MUDIMODEM_LOG="$WORK/revert.log" MUDIMODEM_HIST="$WORK/hist" \
        MUDIMODEM_BANDCACHE="$WORK/bands" \
    sh "$ROOT/src/sbin/mudimodem-revert" watch \
    || fail "revert watch kept the inherited listener"
pass "revert watch released inherited listener"

echo "3. toggle helper drops an inherited listener"
TOG="$WORK/toggles.json"
printf '%s\n' '{"toggles":[{"id":"x","name":"x","on":"sleep 2","off":"true","status":"true"}]}' > "$TOG"
chmod 600 "$TOG"
if command -v jsonfilter >/dev/null 2>&1; then
    JSONF=jsonfilter
else
    JSONF="$WORK/jsonfilter"
    printf '#!/bin/sh\nexec python3 "%s" "$@"\n' "$ROOT/test/fake-jsonfilter.py" > "$JSONF"
    chmod +x "$JSONF"
fi
assert_releases_listener toggle 1.5 \
    env MUDIMODEM_TOGGLES_FILE="$TOG" MUDIMODEM_TOGGLE_STATE="$WORK/tog" \
        MUDIMODEM_JSONFILTER="$JSONF" \
    sh "$ROOT/src/sbin/mudimodem-toggle" x on \
    || fail "toggle helper kept the inherited listener"
pass "toggle helper released inherited listener"

echo "4. speedtest close_extra_fds drops an inherited listener"
# Import the runner and close fds, then stay alive so the check is not racing
# process exit. __main__ calls the same function before main().
assert_releases_listener speedtest 1.5 \
    python3 -c "import importlib.machinery,time; m=importlib.machinery.SourceFileLoader('st','$ROOT/tools/mudimodem-speedtest.py').load_module(); m.close_extra_fds(); time.sleep(2)" \
    || fail "speedtest runner kept the inherited listener"
pass "speedtest runner released inherited listener"

echo "5. glbattlimit watcher drops an inherited listener"
FAKE="$WORK/sys"
BIN="$WORK/glbattlimit"
WATCH_BIN="$BIN"
mkdir -p "$FAKE/bat" "$FAKE/charger" "$FAKE/pump" "$FAKE/buck"
echo 70 > "$FAKE/bat/capacity"
echo 4000000 > "$FAKE/bat/voltage_now"
echo 0 > "$FAKE/bat/current_now"
echo 1 > "$FAKE/charger/online"
echo 2 > "$FAKE/pump/charge_en"
echo 4400000 > "$FAKE/buck/vreg"
sed \
    -e "s|^BAT=.*|BAT=$FAKE/bat|" \
    -e "s|^CHG=.*|CHG=$FAKE/charger|" \
    -e "s|^PUMP=.*|PUMP=$FAKE/pump|" \
    -e "s|^BUCK=.*|BUCK=$FAKE/buck|" \
    -e "s|^PIDF=.*|PIDF=$WORK/pid|" \
    -e "s|^LIMF=.*|LIMF=$WORK/limit|" \
    -e "s|^LOCKD=.*|LOCKD=$WORK/lock|" \
    -e 's|^POLL=15$|POLL=8|' \
    "$ROOT/src/sbin/glbattlimit" > "$BIN"
chmod +x "$BIN"

python3 - "$BIN" "$WORK" << 'PY'
import fcntl, os, socket, subprocess, sys, time
bin_path, work = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0))
s.listen(1)
flags = fcntl.fcntl(s.fileno(), fcntl.F_GETFD)
fcntl.fcntl(s.fileno(), fcntl.F_SETFD, flags & ~fcntl.FD_CLOEXEC)
port = s.getsockname()[1]
ino = os.fstat(s.fileno()).st_ino
p = subprocess.Popen([bin_path, "on", "80"], pass_fds=(s.fileno(),),
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
rc = p.wait(timeout=8)
if rc != 0:
    raise SystemExit("glbattlimit on failed rc=%s" % rc)
pid = open(os.path.join(work, "pid")).read().strip()
os.kill(int(pid), 0)
fd_dir = "/proc/%s/fd" % pid
held = []
if os.path.isdir(fd_dir):
    for name in os.listdir(fd_dir):
        try:
            target = os.readlink(os.path.join(fd_dir, name))
        except OSError:
            continue
        if target == "socket:[%d]" % ino:
            held.append(name)
s.close()
probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    probe.bind(("127.0.0.1", port))
except OSError as e:
    raise SystemExit("watcher pid %s still holds listener %s (%s); fds=%s"
                     % (pid, port, e, held))
finally:
    probe.close()
if held:
    raise SystemExit("watcher pid %s still has listener fds %s" % (pid, held))
print("watcher", pid, "released port", port)
PY
[ $? -eq 0 ] || fail "glbattlimit watcher kept the inherited listener"
pass "glbattlimit watcher released inherited listener"

"$BIN" off >/dev/null
# Next enable starts a fresh watcher; that is the live-upgrade path when the
# binary on disk is already the fixed one.
"$BIN" on 80 >/dev/null
[ -f "$WORK/pid" ] || fail "next enable did not start a watcher"
pass "next enable respawns the watcher"

echo "6. install.sh stops a leaky watcher before nginx restart"
awk '
  /glbattlimit off/ { if (!seen_off) seen_off = NR }
  /\/etc\/init.d\/nginx restart/ { if (!seen_restart) seen_restart = NR }
  END {
    if (!seen_off || !seen_restart || seen_off > seen_restart) exit 1
  }
' "$ROOT/install.sh" || fail "install.sh restarts nginx before stopping glbattlimit"
pass "install.sh stops glbattlimit before nginx restart"

echo "ok: long-lived helpers drop inherited listen sockets"
