#!/bin/sh
# uninstall.sh must drop MudiModem's own files under /etc/mudimodem and keep
# toggles.json. The real script refuses to run off a GL-E5800, so this drives
# purge_etc_mudimodem() against a temp directory via MUDIMODEM_ETC.
set -eu
cd "$(dirname "$0")/.."
fail() { echo "FAIL: $1" >&2; exit 1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

func=$(sed -n '/^purge_etc_mudimodem()/,/^}/p' uninstall.sh)
[ -n "$func" ] || fail "purge_etc_mudimodem() not found in uninstall.sh"

# The blanket wipe is what used to delete the owner's file.
grep -v '^[[:space:]]*#' uninstall.sh \
  | grep -Eq 'rm[[:space:]]+-rf[[:space:]].*/etc/mudimodem([[:space:]]|$)' \
  && fail "uninstall.sh must not rm -rf /etc/mudimodem"
grep -v '^[[:space:]]*#' uninstall.sh | grep -E 'rm[[:space:]].*toggles\.json' \
  && fail "uninstall.sh must not rm toggles.json"

purge() {
  MUDIMODEM_ETC="$1" sh -c "$func
purge_etc_mudimodem"
}

# toggles.json stays, byte for byte; everything else in the directory goes,
# including a dotfile and a subdirectory. The directory itself stays.
d1="$T/with"
mkdir -p "$d1/rollback/old" "$d1/history"
printf '%s\n' '{"toggles":[{"id":"xray"}]}' > "$d1/toggles.json"
printf '%s\n' '1.8.5' > "$d1/version.json"
printf '%s\n' 'bands' > "$d1/supported-bands"
printf '%s\n' 'x' > "$d1/.hidden"
out=$(purge "$d1")
printf '%s\n' "$out" | grep -q "kept $d1/toggles.json" || fail "kept message missing: $out"
[ -d "$d1" ] || fail "directory removed while toggles.json was present"
cmp -s "$d1/toggles.json" - <<'EOF' || fail "toggles.json contents changed"
{"toggles":[{"id":"xray"}]}
EOF
# cmp - reads stdin; the heredoc includes a trailing newline that printf wrote.
[ ! -e "$d1/version.json" ] || fail "version.json was kept"
[ ! -e "$d1/supported-bands" ] || fail "supported-bands was kept"
[ ! -d "$d1/rollback" ] || fail "rollback was kept"
[ ! -d "$d1/history" ] || fail "history was kept"
[ ! -e "$d1/.hidden" ] || fail "dotfile was kept"
left=$(find "$d1" -mindepth 1 -print)
[ "$left" = "$d1/toggles.json" ] || fail "unexpected leftovers: $left"

# No toggles.json: the directory goes away with the rest of our files.
d2="$T/without"
mkdir -p "$d2/rollback"
printf '%s\n' '1.8.5' > "$d2/version.json"
purge "$d2" >/dev/null
[ ! -d "$d2" ] || fail "empty-of-toggles directory was kept"

# Only the owner's file: kept, and we say so.
d3="$T/only"
mkdir -p "$d3"
printf '%s\n' 'only' > "$d3/toggles.json"
out=$(purge "$d3")
printf '%s\n' "$out" | grep -q "kept $d3/toggles.json" || fail "only-file kept message missing: $out"
[ -f "$d3/toggles.json" ] || fail "only toggles.json was removed"
grep -qx 'only' "$d3/toggles.json" || fail "only toggles.json was modified"

# An empty directory is removed.
d4="$T/empty"
mkdir -p "$d4"
purge "$d4" >/dev/null
[ ! -d "$d4" ] || fail "empty directory was kept"

echo "uninstall toggles OK"
