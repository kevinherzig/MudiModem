#!/bin/sh
# Rollback snapshots must live under /etc/mudimodem (keep.d), never /root.
# abfota -k does not copy /root. No device, no network.
set -eu
cd "$(dirname "$0")/.."

fail() { echo "FAIL: $1" >&2; exit 1; }
pass() { echo "  ok: $1"; }
SCRIPT=src/sbin/mudimodem-rollback
[ -f "$SCRIPT" ] || fail "missing $SCRIPT"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "== mudimodem-rollback =="

# --- prune keeps the newest N timestamp dirs ---
D="$WORK/prune"
mkdir -p "$D/20200101T000000Z" "$D/20200102T000000Z" "$D/20200103T000000Z"
MUDIMODEM_ROLLBACK_DIR="$D" MUDIMODEM_ROLLBACK_KEEP=2 sh "$SCRIPT" prune >/dev/null
[ ! -d "$D/20200101T000000Z" ] || fail "prune must drop the oldest snapshot"
[ -d "$D/20200102T000000Z" ] || fail "prune must keep the middle snapshot"
[ -d "$D/20200103T000000Z" ] || fail "prune must keep the newest snapshot"
pass "prune keeps the two newest snapshots"

# --- snapshot copies small code, skips large files, symlinks, and missing paths ---
src="$WORK/tree"
mkdir -p "$src/usr/sbin"
echo '#!/bin/sh' > "$src/usr/sbin/mudimodem-collectd"
chmod 755 "$src/usr/sbin/mudimodem-collectd"
dd if=/dev/zero of="$src/usr/sbin/big" bs=200 count=1 status=none 2>/dev/null \
    || dd if=/dev/zero of="$src/usr/sbin/big" bs=200 count=1 >/dev/null
ln -s mudimodem-collectd "$src/usr/sbin/link"
cat > "$WORK/list" <<EOF
$src/usr/sbin/mudimodem-collectd
$src/usr/sbin/big
$src/usr/sbin/link
$src/usr/sbin/missing
EOF
# A small legacy tree should move. A fat one must stay put (flash budget).
mkdir -p "$WORK/root/mudimodem-backup/note" "$WORK/root/mudimodem-prev"
echo kept > "$WORK/root/mudimodem-backup/note/a"
dd if=/dev/zero of="$WORK/root/mudimodem-prev/fat" bs=1024 count=64 status=none 2>/dev/null \
    || dd if=/dev/zero of="$WORK/root/mudimodem-prev/fat" bs=1024 count=64 >/dev/null
touch -d '2020-01-01 UTC' "$WORK/root/mudimodem-backup" 2>/dev/null \
    || touch -t 202001010000 "$WORK/root/mudimodem-backup"

RB="$WORK/rb"
MUDIMODEM_ROLLBACK_DIR="$RB" \
MUDIMODEM_ROLLBACK_KEEP=5 \
MUDIMODEM_ROLLBACK_MAX_FILE=80 \
MUDIMODEM_ROLLBACK_MAX_TREE_KB=20 \
MUDIMODEM_ROLLBACK_LIST="$WORK/list" \
MUDIMODEM_ROLLBACK_LEGACY_BASE="$WORK/root" \
    sh "$SCRIPT" snapshot > "$WORK/snap.out"

[ -d "$WORK/root/mudimodem-backup" ] && fail "small legacy tree must be moved out of the legacy base"
[ -d "$WORK/root/mudimodem-prev" ] || fail "oversized legacy tree must stay under the legacy base"
found_legacy=0
found_snap=0
for d in "$RB"/*; do
    [ -d "$d" ] || continue
    case "$(basename "$d")" in
        *legacy-mudimodem-backup*) found_legacy=1
            [ -f "$d/note/a" ] || fail "moved legacy tree must keep its files" ;;
    esac
    if [ -f "$d/MANIFEST" ]; then
        found_snap=1
        grep -q 'skip-large' "$d/MANIFEST" || fail "MANIFEST must record a skipped large file"
        grep -q 'mudimodem-collectd' "$d/MANIFEST" || fail "MANIFEST must record the copied file"
        # The copy mirrors the absolute path with the leading slash removed.
        rel=${src#/}/usr/sbin/mudimodem-collectd
        [ -f "$d/$rel" ] || fail "snapshot missing $rel"
        [ -x "$d/$rel" ] || fail "snapshot must preserve the executable bit"
        find "$d" -name big -o -name link | grep -q . && fail "large files and symlinks must not be copied"
    fi
done
[ "$found_legacy" -eq 1 ] || fail "legacy mudimodem-backup was not moved into the rollback dir"
[ "$found_snap" -eq 1 ] || fail "snapshot directory was not created"
pass "snapshot copies code, skips large/symlink/missing, moves a small legacy tree"

# --- a new snapshot drops the oldest once KEEP is reached ---
P="$WORK/keep"
mkdir -p "$P/20200101T000000Z" "$P/20200102T000000Z"
echo 'x' > "$WORK/one"
echo "$WORK/one" > "$WORK/onelist"
MUDIMODEM_ROLLBACK_DIR="$P" \
MUDIMODEM_ROLLBACK_KEEP=2 \
MUDIMODEM_ROLLBACK_LIST="$WORK/onelist" \
MUDIMODEM_ROLLBACK_LEGACY_BASE="$WORK/empty-root" \
    sh "$SCRIPT" snapshot >/dev/null
[ ! -d "$P/20200101T000000Z" ] || fail "a new snapshot must prune the oldest"
[ -d "$P/20200102T000000Z" ] || fail "the newer pre-existing snapshot must remain"
n=$(find "$P" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
[ "$n" -eq 2 ] || fail "KEEP=2 must leave exactly 2 snapshot dirs (got $n)"
pass "snapshot prunes to the keep count"

# --- nothing installed yet: success, no empty directory ---
E="$WORK/empty"
MUDIMODEM_ROLLBACK_DIR="$E" \
MUDIMODEM_ROLLBACK_LIST="$WORK/onelist-missing" \
    sh "$SCRIPT" snapshot > "$WORK/empty.out" && fail "a bad list path must fail"
# onelist-missing doesn't exist. Now a list of one missing path.
echo "$WORK/does-not-exist" > "$WORK/missing-list"
MUDIMODEM_ROLLBACK_DIR="$E" \
MUDIMODEM_ROLLBACK_LIST="$WORK/missing-list" \
MUDIMODEM_ROLLBACK_LEGACY_BASE="$WORK/empty-root" \
    sh "$SCRIPT" snapshot > "$WORK/empty.out"
[ ! -d "$E" ] || fail "an empty snapshot must not create the rollback directory"
grep -q 'nothing to snapshot' "$WORK/empty.out" || fail "empty snapshot must say so"
pass "first install with nothing on disk does not create an empty tree"

# --- the default list is code, not history, and not /root ---
heredoc=$(sed -n "/^default_files/,/^}/p" "$SCRIPT")
echo "$heredoc" | grep -q '/etc/mudimodem/history' && fail "snapshots must not copy the history tree"
echo "$heredoc" | grep -q 'speedtests.jsonl' && fail "snapshots must not copy speedtest results"
echo "$heredoc" | grep -q 'battlimit.json' && fail "snapshots must not copy user charge-limit state"
echo "$heredoc" | grep -q '/root' && fail "the default file list must not read or write /root"
pass "default snapshot list is code only"

# --- callers and keep.d ---
grep -q '/root' install.sh && fail "install.sh must not write under /root"
grep -q '/root' tools/deploy.sh && fail "deploy.sh must not write under /root"
grep -q 'mudimodem-rollback' install.sh || fail "install.sh must ship mudimodem-rollback"
grep -q 'snapshot' install.sh || fail "install.sh must snapshot before overwriting"
grep -q 'snapshot' tools/deploy.sh || fail "deploy.sh must snapshot before overwriting"
grep -q '/usr/sbin/mudimodem-rollback' src/upgrade/keep.d/mudimodem \
    || fail "keep.d must preserve the rollback tool"
grep -q '/etc/mudimodem/rollback/' src/upgrade/keep.d/mudimodem \
    || fail "keep.d must list /etc/mudimodem/rollback/"
grep -q '/usr/sbin/mudimodem-rollback' uninstall.sh \
    || fail "uninstall must remove the rollback tool"
# The only /root mention in the tool is the legacy source it moves away.
grep -q 'MUDIMODEM_ROLLBACK_LEGACY_BASE:-/root' "$SCRIPT" \
    || fail "legacy trees are read from /root by default"
pass "install, deploy, and keep.d use /etc/mudimodem/rollback"

echo "PASS: mudimodem-rollback"
