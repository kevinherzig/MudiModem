#!/bin/sh
# Isolation tests for mudimodem-revert. DRY mode + temp paths: never touches the
# modem or /etc. Proves the safety logic before any real band write can exist.
#
# Usage: sh revert.test.sh /path/to/mudimodem-revert
set -u
SCRIPT="${1:-/tmp/mudimodem-revert}"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
FAILED=0

pass() { echo "  ok  - $1"; }
fail() { echo "  FAIL- $1"; FAILED=1; }

run() {  # runs the watchdog with isolated env; extra env in $EXTRA
  P="$WORK/pending"; L="$WORK/log"
  # shellcheck disable=SC2086
  env MUDIMODEM_DRY=1 MUDIMODEM_PENDING="$P" MUDIMODEM_LOG="$L" \
      MUDIMODEM_ARMED="$WORK/armed" MUDIMODEM_WINDOW="${WIN:-1}" \
      MUDIMODEM_STALE="$WORK/stale" MUDIMODEM_BANDCACHE="$WORK/bandcache" \
      MUDIMODEM_HIST="$WORK/hist" ${EXTRA:-} sh "$SCRIPT" "$@" 2>>"$L"
}
mkpending() { printf 'SUB_ID=1\nPREV_nr5g_band=%s\n' "$1" > "$WORK/pending"; }
inlog() { grep -q "$1" "$WORK/log" 2>/dev/null; }

echo "1. watch: window elapses, still pending -> reverts to previous"
rm -f "$WORK/log"; mkpending "71"
WIN=1 run watch
inlog "reverting"                 && pass "logged revert" || fail "no revert logged"
inlog 'nr5g_band\\",71'           && pass "DRY-wrote nr5g_band 71" || fail "wrong/no AT write"
inlog "readback"                  && fail "watch read bands back" || pass "watch did not read back"
inlog "WARNING"                   && fail "watch used panic fallback" || pass "watch did not resolve known-good"
inlog 'nr5g_band\\",2:5:7'        && fail "watch wrote the known-good list" || pass "watch wrote the saved list only"
[ ! -f "$WORK/pending" ]          && pass "pending cleared" || fail "pending not cleared"

echo "2. watch: confirmed within window -> NO revert"
rm -f "$WORK/log" "$WORK/armed"; mkpending "71"
WIN=3 run watch &
WPID=$!
sleep 1
[ -f "$WORK/armed" ]              && pass "arm marker present during window" || fail "never armed"
rm -f "$WORK/pending"             # simulate mudimodem.confirm
wait "$WPID"
inlog "confirmed within window"   && pass "logged confirm" || fail "no confirm logged"
inlog "reverting"                 && fail "reverted despite confirm!" || pass "did not revert"
[ ! -f "$WORK/armed" ]            && pass "arm marker cleared after" || fail "arm marker leaked"

echo "3. boot-check: stale pending survives reboot -> reverts"
rm -f "$WORK/log"; mkpending "71"
run boot-check
inlog "stale pending"             && pass "detected stale" || fail "missed stale pending"
[ ! -f "$WORK/pending" ]          && pass "pending cleared" || fail "pending not cleared"

echo "4. boot-check: nothing pending -> no-op"
rm -f "$WORK/log" "$WORK/pending"
run boot-check
inlog "nothing pending"           && pass "clean no-op" || fail "unexpected action"
inlog "reverting"                 && fail "reverted with no pending!" || pass "did not revert"

echo "5. panic: no live info and no cache -> last-resort NA lists + warning"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
EXTRA="" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "WARNING: region unknown"   && pass "logged last-resort warning" || fail "no last-resort warning"
inlog "source=last-resort"        && pass "source=last-resort" || fail "wrong source"
inlog 'nr5g_band\\",2:5:7:12:13:14:25:26:29:30:38:41:48:66:70:71:77:78' \
                                  && pass "wrote NA SA list" || fail "wrong SA list"
inlog 'nsa_nr5g_band\\",2:5:7:12:14:25:26:30:38:41:48:66:71:77:78' \
                                  && pass "wrote NA NSA list" || fail "wrong NSA list"
inlog 'lte_band\\",2:4:5:7:12:13:14:17:25:26:29:30:38:41:42:43:48:66:71' \
                                  && pass "wrote NA LTE list" || fail "wrong LTE list"
inlog "readback nr5g_band ok"     && pass "read back SA" || fail "no SA readback"
inlog 'QNWLOCK=\\"common/4g\\",0' && pass "cleared 4g lock" || fail "did not clear 4g lock"
inlog 'QNWLOCK=\\"common/5g\\",0' && pass "cleared 5g lock" || fail "did not clear 5g lock"
inlog "panic complete"            && pass "logged success" || fail "no success log"
[ ! -f "$WORK/pending" ]          && pass "pending cleared" || fail "pending not cleared"
[ ! -f "$WORK/bandcache" ]        && pass "last-resort was not cached" || fail "last-resort cached"

echo "6. watch (KIND=cell): reverts by raw-AT unlock + restores prefs + marks stale"
rm -f "$WORK/log" "$WORK/stale"
printf 'KIND=cell\nSUB_ID=1\nSLOT=1\nRAT=5g\nPREV_SAVE_CTRL=0,0\nPREV_mode_pref=NR5G\nPREV_nr5g_disable_mode=0\n' > "$WORK/pending"
WIN=1 run watch
inlog 'QNWLOCK=\\"common/5g\\",0'      && pass "unlocked 5g" || fail "no 5g unlock"
inlog 'QNWLOCK=\\"save_ctrl\\",0,0'    && pass "restored save_ctrl" || fail "no save_ctrl restore"
inlog 'mode_pref\\",NR5G'              && pass "restored mode_pref" || fail "no mode_pref restore"
inlog 'nr5g_disable_mode\\",0'         && pass "restored nr5g_disable_mode" || fail "no disable_mode restore"
[ -f "$WORK/stale" ]                   && pass "stale marker dropped" || fail "no stale marker"
[ ! -f "$WORK/pending" ]               && pass "pending cleared" || fail "pending not cleared"

echo "7. watch (KIND=cell, 4g): unlocks the right RAT"
rm -f "$WORK/log" "$WORK/stale"
printf 'KIND=cell\nSUB_ID=1\nSLOT=1\nRAT=4g\nPREV_SAVE_CTRL=0,0\nPREV_mode_pref=AUTO\nPREV_nr5g_disable_mode=\n' > "$WORK/pending"
WIN=1 run watch
inlog 'QNWLOCK=\\"common/4g\\",0'      && pass "unlocked 4g" || fail "no 4g unlock"
inlog 'QNWLOCK=\\"common/5g\\",0'      && fail "touched 5g needlessly" || pass "left 5g alone"

echo "8. panic: also resets save_ctrl, mode_pref, and nr5g_disable_mode"
rm -f "$WORK/log"
run panic 1
inlog 'QNWLOCK=\\"save_ctrl\\",0,0'    && pass "save_ctrl reset" || fail "no save_ctrl reset"
inlog 'mode_pref\\",AUTO'              && pass "mode_pref AUTO" || fail "no mode_pref reset"
inlog 'nr5g_disable_mode\\",0'         && pass "nr5g_disable_mode reset (M1)" || fail "no nr5g_disable_mode reset"

echo "9. watch (I1): a superseded watchdog (arm nonce no longer ours) stands down"
# W1 arms for pending A with a long window. Mid-window a NEWER watchdog is
# simulated by overwriting the arm marker with a different nonce (as a real
# new experiment's watchdog would). W1 must NOT revert and must NOT delete the
# newer arm marker.
rm -f "$WORK/log"; mkpending "71"
WIN=3 run watch &
WPID=$!
sleep 1
[ -f "$WORK/armed" ]              && pass "W1 armed (nonce present)" || fail "W1 never armed"
echo 999999 > "$WORK/armed"       # simulate a newer watchdog taking over the arm
wait "$WPID"
inlog "superseded"               && pass "W1 logged stand-down" || fail "W1 did not detect supersede"
inlog "reverting"                && fail "superseded W1 reverted anyway!" || pass "superseded W1 did not revert"
[ -f "$WORK/pending" ]           && pass "pending left intact for the new owner" || fail "W1 wrongly cleared pending"
[ "$(cat "$WORK/armed" 2>/dev/null)" = "999999" ] && pass "newer arm marker left intact" || fail "W1 stomped the newer arm marker"

NA_SA="2:5:7:12:13:14:25:26:29:30:38:41:48:66:70:71:77:78"
NA_NSA="2:5:7:12:14:25:26:30:38:41:48:66:71:77:78"
NA_LTE="2:4:5:7:12:13:14:17:25:26:29:30:38:41:42:43:48:66:71"
EU_SA="1:3:5:7:8:20:26:28:38:40:41:75:77:78"
EU_NSA="$EU_SA"
EU_LTE="1:3:5:7:8:20:28:32:38:40:41:42:43"

echo "10. panic: wrapped 4.8 info (unsorted) -> sorted NA lists, cached, no warning"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
cat > "$WORK/info.json" << 'EOF'
{
  "modems": [
    {
      "name": "RG650V-NA",
      "type": 0,
      "band": {
        "LTE": [71, 2, 66, 4, 48, 43, 42, 41, 38, 30, 29, 26, 25, 17, 14, 13, 12, 7, 5],
        "NR-NSA": [78, 77, 71, 66, 48, 41, 38, 30, 26, 25, 14, 12, 7, 5, 2],
        "NR-SA": [78, 77, 71, 70, 66, 48, 41, 38, 30, 29, 26, 25, 14, 13, 12, 7, 5, 2]
      }
    }
  ]
}
EOF
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "source=live"               && pass "source=live" || fail "not live"
inlog "WARNING:"                  && fail "warned on a live read" || pass "no warning"
inlog "nr5g_band\\\\\",$NA_SA"    && pass "wrote sorted NA SA" || fail "SA not the NA list"
inlog "nsa_nr5g_band\\\\\",$NA_NSA" && pass "wrote NA NSA" || fail "NSA not the NA list"
inlog "lte_band\\\\\",$NA_LTE"    && pass "wrote NA LTE" || fail "LTE not the NA list"
inlog "readback nr5g_band ok $NA_SA" && pass "read back SA" || fail "SA readback missing"
grep -q "^SA=$NA_SA\$" "$WORK/bandcache" && grep -q "^NAME=RG650V-NA\$" "$WORK/bandcache" \
                                  && pass "cached live lists" || fail "cache missing or wrong"
inlog "panic complete"            && pass "logged success" || fail "no success log"

echo "11. panic: flat 4.10 info -> EU lists (n1/n3/n20/n28), not the NA list"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
cat > "$WORK/info.json" << EOF
{"name":"RG650V-EU","bus":"cpu","band":{"LTE":[43,42,41,40,38,32,28,20,8,7,5,3,1],"NR-NSA":[78,77,75,41,40,38,28,26,20,8,7,5,3,1],"NR-SA":[78,77,75,41,40,38,28,26,20,8,7,5,3,1]}}
EOF
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "source=live"               && pass "source=live" || fail "not live"
inlog "name=RG650V-EU"            && pass "saw EU name" || fail "name missing"
inlog "nr5g_band\\\\\",$EU_SA"    && pass "wrote EU SA" || fail "EU SA missing"
inlog "nsa_nr5g_band\\\\\",$EU_NSA" && pass "wrote EU NSA" || fail "EU NSA missing"
inlog "lte_band\\\\\",$EU_LTE"    && pass "wrote EU LTE" || fail "EU LTE missing"
inlog "nr5g_band\\\\\",$NA_SA"    && fail "wrote the NA SA list on an EU modem" || pass "did not write NA SA"
inlog "panic complete"            && pass "logged success" || fail "no success log"

echo "12. panic: live info down -> cache (distinctive lists, not published NA/EU)"
rm -f "$WORK/log" "$WORK/info.json"; mkpending "71"
cat > "$WORK/bandcache" << 'EOF'
NAME=RG650V-EU
SA=3:20:28
NSA=1:78
LTE=32
EOF
EXTRA="" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "source=cache"              && pass "source=cache" || fail "not cache"
inlog "WARNING:"                  && fail "cache path warned" || pass "no warning"
inlog 'nr5g_band\\",3:20:28'      && pass "wrote cached SA" || fail "cached SA missing"
inlog 'nsa_nr5g_band\\",1:78'     && pass "wrote cached NSA" || fail "cached NSA missing"
inlog 'lte_band\\",32'            && pass "wrote cached LTE" || fail "cached LTE missing"
inlog "nr5g_band\\\\\",$NA_SA"    && fail "ignored the cache" || pass "did not fall through to NA"

echo "13. panic: no info, no cache, model RG650V-EU -> published EU lists"
rm -f "$WORK/log" "$WORK/bandcache" "$WORK/info.json"; mkpending "71"
EXTRA="MUDIMODEM_MODEL=RG650V-EU" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "source=model"              && pass "source=model" || fail "not model"
inlog "published RG650V-EU"       && pass "logged model fallback" || fail "no model fallback log"
inlog "WARNING:"                  && fail "model path used last resort" || pass "no last-resort warning"
inlog "nr5g_band\\\\\",$EU_SA"    && pass "wrote EU SA" || fail "EU SA missing"
inlog "lte_band\\\\\",$EU_LTE"    && pass "wrote EU LTE" || fail "EU LTE missing"
[ ! -f "$WORK/bandcache" ]        && pass "model fallback was not cached as live" || fail "model fallback cached"

echo "14. panic: name without bands (wrapped) selects the EU published list"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
printf '%s\n' '{"modems":[{"name":"RG650V-EU","type":0}]}' > "$WORK/info.json"
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json" run panic 1
inlog "source=model"              && pass "source=model" || fail "not model"
inlog "published RG650V-EU"       && pass "used the name" || fail "name ignored"
inlog "nr5g_band\\\\\",$EU_SA"    && pass "wrote EU SA" || fail "EU SA missing"

echo "15. panic: ATI revision text selects EU when info and cache are absent"
rm -f "$WORK/log" "$WORK/bandcache" "$WORK/info.json"; mkpending "71"
printf '%s\n' 'Quectel' 'RG650VEU01ACR01A01G8G' 'OK' > "$WORK/ati.txt"
EXTRA="MUDIMODEM_ATI_FILE=$WORK/ati.txt" run panic 1
inlog "source=model"              && pass "source=model" || fail "not model"
inlog "name=RG650V-EU"            && pass "short EU name" || fail "name not normalized"
inlog "nr5g_band\\\\\",$EU_SA"    && pass "wrote EU SA" || fail "EU SA missing"
inlog "WARNING:"                  && fail "ATI path warned" || pass "no warning"

echo "16. panic: garbage cache is ignored and does not execute"
rm -f "$WORK/log" "$WORK/info.json"; mkpending "71"
printf '%s\n' 'SA=$(reboot)' 'NSA=1' 'LTE=1' > "$WORK/bandcache"
EXTRA="" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "WARNING: region unknown"   && pass "fell through to last resort" || fail "garbage cache was trusted"
inlog 'nr5g_band\\",3:20:28'      && fail "used a rejected cache" || pass "rejected cache not written"
inlog "reboot"                    && fail "cache payload reached the log" || pass "payload not executed"
inlog "nr5g_band\\\\\",$NA_SA"    && pass "wrote NA SA instead" || fail "NA SA missing"

echo "17. panic: AT write returns ERROR -> non-zero, no success, pending kept"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json MUDIMODEM_AT_RESULT=error" run panic 1
ec=$?
[ "$ec" != "0" ]                  && pass "exit $ec" || fail "exit 0 on a failed AT write"
inlog "panic complete"            && fail "logged success after ERROR" || pass "did not log success"
inlog "panic FAILED"              && pass "logged failure" || fail "no failure log"
inlog "no OK"                     && pass "named the missing OK" || fail "failure had no reason"
[ -f "$WORK/pending" ]            && pass "pending kept for boot-check" || fail "pending cleared on failure"

echo "18. panic: OK write but readback mismatches -> non-zero, no success"
rm -f "$WORK/log"; mkpending "71"
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json MUDIMODEM_AT_RESULT=readback-mismatch" run panic 1
ec=$?
[ "$ec" != "0" ]                  && pass "exit $ec" || fail "exit 0 on a bad readback"
inlog "readback mismatch"         && pass "logged mismatch" || fail "no mismatch log"
inlog "panic complete"            && fail "logged success" || pass "did not log success"
[ -f "$WORK/pending" ]            && pass "pending kept" || fail "pending cleared"

echo "19. panic: reversed readback still matches (order ignored)"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json MUDIMODEM_AT_RESULT=readback-reversed" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
inlog "readback nr5g_band ok $NA_SA" && pass "sorted SA readback" || fail "reversed SA rejected"
inlog "panic complete"            && pass "logged success" || fail "no success log"

echo "20. panic: band readback OK but a lock clear ERRORs -> non-zero, pending cleared"
rm -f "$WORK/log"; mkpending "71"
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json MUDIMODEM_AT_RESULT=lock-error" run panic 1
ec=$?
[ "$ec" != "0" ]                  && pass "exit $ec" || fail "exit 0 with a failed unlock"
inlog "readback lte_band ok"      && pass "bands verified" || fail "bands not verified"
inlog "panic complete"            && fail "logged full success" || pass "did not log full success"
inlog "panic FAILED"              && pass "logged failure" || fail "no failure log"
[ ! -f "$WORK/pending" ]          && pass "pending cleared once bands stuck" || fail "pending left over verified bands"

echo "21. panic: ubus JSON OK + reversed readback (parser, not the dry synthesizer)"
rm -f "$WORK/log" "$WORK/bandcache"; mkpending "71"
cat > "$WORK/ubus.sh" << 'EOF'
#!/bin/sh
case "$3" in
  *'QNWPREFCFG=\"nr5g_band\",'*)
    printf '%s\n' '{"data":"\r\nOK\r\n"}' ;;
  *'QNWPREFCFG=\"nr5g_band\"'*)
    printf '%s\n' '{"data":"\r\n+QNWPREFCFG: \"nr5g_band\",78:77:71:70:66:48:41:38:30:29:26:25:14:13:12:7:5:2\r\n\r\nOK\r\n"}' ;;
  *'QNWPREFCFG=\"nsa_nr5g_band\",'*)
    printf '%s\n' '{"data":"\r\nOK\r\n"}' ;;
  *'QNWPREFCFG=\"nsa_nr5g_band\"'*)
    printf '%s\n' '{"data":"\r\n+QNWPREFCFG: \"nsa_nr5g_band\",2:5:7:12:14:25:26:30:38:41:48:66:71:77:78\r\n\r\nOK\r\n"}' ;;
  *'QNWPREFCFG=\"lte_band\",'*)
    printf '%s\n' '{"data":"\r\nOK\r\n"}' ;;
  *'QNWPREFCFG=\"lte_band\"'*)
    printf '%s\n' '{"data":"\r\n+QNWPREFCFG: \"lte_band\",71:66:48:43:42:41:38:30:29:26:25:17:14:13:12:7:5:4:2\r\n\r\nOK\r\n"}' ;;
  *)
    printf '%s\n' '{"data":"\r\nOK\r\n"}' ;;
esac
EOF
# info.json is still the wrapped NA fixture from test 14's overwrite... rewrite it.
cat > "$WORK/info.json" << 'EOF'
{"modems":[{"name":"RG650V-NA","type":0,"band":{"LTE":[2,4,5,7,12,13,14,17,25,26,29,30,38,41,42,43,48,66,71],"NR-NSA":[2,5,7,12,14,25,26,30,38,41,48,66,71,77,78],"NR-SA":[2,5,7,12,13,14,25,26,29,30,38,41,48,66,70,71,77,78]}}]}
EOF
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json MUDIMODEM_UBUS_SH=$WORK/ubus.sh" run panic 1
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec (parser)"
inlog "readback nr5g_band ok $NA_SA" && pass "parsed reversed JSON readback" || fail "JSON readback not accepted"
inlog "panic complete"            && pass "logged success" || fail "no success log"

echo "22. panic: ubus JSON ERROR -> non-zero"
rm -f "$WORK/log"; mkpending "71"
cat > "$WORK/ubus.sh" << 'EOF'
#!/bin/sh
printf '%s\n' '{"data":"\r\nERROR\r\n"}'
EOF
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json MUDIMODEM_UBUS_SH=$WORK/ubus.sh" run panic 1
ec=$?
[ "$ec" != "0" ]                  && pass "exit $ec" || fail "exit 0 on JSON ERROR"
inlog "panic complete"            && fail "logged success" || pass "did not log success"
inlog "panic FAILED"              && pass "logged failure" || fail "no failure log"

echo "23. bands: flat EU info, no AT, and the cache is refreshed"
rm -f "$WORK/log" "$WORK/bandcache"
printf '%s\n' '{"name":"RG650V-EU","band":{"LTE":[1,3,5,7,8,20,28,32,38,40,41,42,43],"NR-NSA":[1,3,5,7,8,20,26,28,38,40,41,75,77,78],"NR-SA":[1,3,5,7,8,20,26,28,38,40,41,75,77,78]}}' > "$WORK/info.json"
EXTRA="MUDIMODEM_INFO_JSON=$WORK/info.json" run bands > "$WORK/bands.out"
ec=$?
[ "$ec" = "0" ]                   && pass "exit 0" || fail "exit $ec"
grep -q "^SA=$EU_SA\$" "$WORK/bands.out" && pass "printed EU SA" || fail "stdout SA"
grep -q "^SOURCE=live\$" "$WORK/bands.out" && pass "printed live" || fail "stdout source"
grep -q "^NAME=RG650V-EU\$" "$WORK/bands.out" && pass "printed name" || fail "stdout name"
inlog "DRY at:"                   && fail "bands sent AT" || pass "bands sent no AT"
grep -q "^SA=$EU_SA\$" "$WORK/bandcache" && pass "cache refreshed" || fail "cache not written"

echo "24. bands: last resort prints the NA list and warns"
rm -f "$WORK/log" "$WORK/bandcache" "$WORK/info.json"
EXTRA="" run bands > "$WORK/bands.out"
grep -q "^SA=$NA_SA\$" "$WORK/bands.out" && pass "printed NA SA" || fail "stdout SA"
grep -q "^SOURCE=last-resort\$" "$WORK/bands.out" && pass "printed last-resort" || fail "stdout source"
inlog "WARNING: region unknown"   && pass "warned" || fail "no warning"
inlog "DRY at:"                   && fail "bands sent AT" || pass "no AT"
[ ! -f "$WORK/bandcache" ]        && pass "did not cache the guess" || fail "cached the guess"

echo
if [ "$FAILED" = "0" ]; then echo "ALL REVERT TESTS PASSED"; else echo "REVERT TESTS FAILED"; exit 1; fi
