#!/bin/sh
# tools/deploy.sh - push Phase 0 artifacts to the Mudi.
# No scp: the box has no sftp-server, so we stream over ssh `cat`.
set -eu
cd "$(dirname "$0")/.."
HOST="${MUDI_HOST:-mudi}"

# Model guard: 192.168.8.1 on this LAN is a DIFFERENT GL router (AXT1800).
MODEL=$(ssh -o BatchMode=yes "root@$HOST" 'cat /proc/device-tree/model' 2>/dev/null | tr -d '\0')
case "$MODEL" in
  *E5800*) : ;;
  *) echo "REFUSING: '$HOST' is not a GL-E5800 (got: '$MODEL')" >&2; exit 1 ;;
esac
echo "target OK: $MODEL"

./tools/build.sh

# Previous on-device code, before the cats below overwrite it. A keep-settings
# FOTA does not preserve the root home directory; snapshots live under
# /etc/mudimodem/rollback. Failure must not abort the deploy.
echo "snapshotting on-device files into /etc/mudimodem/rollback"
ssh -o BatchMode=yes "root@$HOST" 'sh -s snapshot' < src/sbin/mudimodem-rollback \
  || echo "  snapshot failed; continuing" >&2

ssh -o BatchMode=yes "root@$HOST" 'cat > /www/views/gl-sdk4-ui-mudimodem.common.js.gz' \
  < build/gl-sdk4-ui-mudimodem.common.js.gz
ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/share/oui/menu.d/mudimodem.json' \
  < src/menu/mudimodem.json

# Tracking page (hidden level:0 route) — second chunk + menu entry.
ssh -o BatchMode=yes "root@$HOST" 'cat > /www/views/gl-sdk4-ui-mudimodem-tracking.common.js.gz' \
  < build/gl-sdk4-ui-mudimodem-tracking.common.js.gz
ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/share/oui/menu.d/mudimodem-tracking.json' \
  < src/menu/mudimodem-tracking.json
echo "tracking chunk + menu deployed"

# Phase 3: AT console chunk + community library + our own AT channel tool.
ssh -o BatchMode=yes "root@$HOST" 'cat > /www/views/gl-sdk4-ui-mudimodem-console.common.js.gz' \
  < build/gl-sdk4-ui-mudimodem-console.common.js.gz
ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /www/mudimodem && cat > /www/mudimodem/at-library.json.gz' \
  < build/at-library.json.gz
ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /usr/lib/mudimodem && cat > /usr/lib/mudimodem/mudimodem-at.py' \
  < tools/mudimodem-at.py
echo "console chunk + AT library + AT tool deployed"

# Library check/refresh tool — pulls the community AT library from the
# external mudi7-at-library repo (fail-silent when unreachable; §4).
ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /usr/lib/mudimodem && cat > /usr/lib/mudimodem/mudimodem-lib && chmod 0755 /usr/lib/mudimodem/mudimodem-lib' \
  < tools/mudimodem-lib
echo "library check/refresh tool deployed"

# Phase: Speedtest chunk + menu + own-script runner + optional scheduler.
ssh -o BatchMode=yes "root@$HOST" 'cat > /www/views/gl-sdk4-ui-mudimodem-speedtest.common.js.gz' \
  < build/gl-sdk4-ui-mudimodem-speedtest.common.js.gz
ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/share/oui/menu.d/mudimodem-speedtest.json' \
  < src/menu/mudimodem-speedtest.json
ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /usr/lib/mudimodem && cat > /usr/lib/mudimodem/mudimodem-speedtest.py && chmod 0755 /usr/lib/mudimodem/mudimodem-speedtest.py' \
  < tools/mudimodem-speedtest.py
echo "speedtest chunk + menu + runner deployed"

# Battery tab (issue #1) — chunk only; no menu JSON (it is an in-page tab, not
# a standalone route) and no new backend file (get_battery_history ships inside
# the existing rpc/mudimodem).
ssh -o BatchMode=yes "root@$HOST" 'cat > /www/views/gl-sdk4-ui-mudimodem-battery.common.js.gz' \
  < build/gl-sdk4-ui-mudimodem-battery.common.js.gz
echo "battery chunk deployed"

# FOTA persist payload. abfota ignores sysupgrade.conf and drops /www, so a
# second copy lives under /usr/share/mudimodem/www and nginx aliases the SPA
# URLs onto it. Must exist BEFORE the nginx restart that loads mudimodem.conf.
ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /usr/share/mudimodem/www/views /usr/share/mudimodem/www/mudimodem /etc/nginx/gl-conf.d /lib/upgrade/keep.d'
ssh -o BatchMode=yes "root@$HOST" 'for f in \
    gl-sdk4-ui-mudimodem.common.js.gz \
    gl-sdk4-ui-mudimodem-tracking.common.js.gz \
    gl-sdk4-ui-mudimodem-console.common.js.gz \
    gl-sdk4-ui-mudimodem-speedtest.common.js.gz \
    gl-sdk4-ui-mudimodem-battery.common.js.gz; do
  cp -f "/www/views/$f" "/usr/share/mudimodem/www/views/$f"
done
cp -f /www/mudimodem/at-library.json.gz /usr/share/mudimodem/www/mudimodem/at-library.json.gz'
ssh -o BatchMode=yes "root@$HOST" 'cat > /lib/upgrade/keep.d/mudimodem' \
  < src/upgrade/keep.d/mudimodem
ssh -o BatchMode=yes "root@$HOST" 'cat > /etc/nginx/gl-conf.d/mudimodem.conf' \
  < src/nginx/mudimodem.conf
echo "FOTA persist tree + keep.d + nginx alias deployed"

# Python dep guard + rollback tool, before the service restarts. The guard
# must be this copy or start_service cannot call check-runtime. The opkg
# `install` step stays in install.sh's LCD block (numpy is not for a
# panel-less deploy).
ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-lcddeps && chmod 0755 /usr/sbin/mudimodem-lcddeps' \
  < src/sbin/mudimodem-lcddeps
ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-rollback && chmod 0755 /usr/sbin/mudimodem-rollback' \
  < src/sbin/mudimodem-rollback
echo "python dep guard + rollback tool deployed"

if [ -f src/sbin/mudimodem-speedtestd ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-speedtestd && chmod 0755 /usr/sbin/mudimodem-speedtestd' \
    < src/sbin/mudimodem-speedtestd
  ssh -o BatchMode=yes "root@$HOST" 'cat > /etc/init.d/mudimodem-speedtestd && chmod 0755 /etc/init.d/mudimodem-speedtestd' \
    < src/etc/init.d/mudimodem-speedtestd
  ssh -o BatchMode=yes "root@$HOST" '/etc/init.d/mudimodem-speedtestd enable; MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-speedtestd restart' 2>/dev/null || true
  echo "speedtest scheduler deployed + service (re)started (off by default)"
fi

# Phase 5: installed-version marker, read by mudimodem.app_version.
ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /etc/mudimodem && cat > /etc/mudimodem/version.json' \
  < version.json
echo "version.json deployed (/etc/mudimodem/version.json)"

# Confirm-or-revert watchdog + panic restore (§5). Inert until invoked; install
# it BEFORE the backend so set_bands can always find it.
if [ -f src/sbin/mudimodem-revert ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-revert && chmod 0755 /usr/sbin/mudimodem-revert && mkdir -p /etc/mudimodem' \
    < src/sbin/mudimodem-revert
  echo "watchdog installed (/usr/sbin/mudimodem-revert)"
fi

# Self-update script (Task 3). Detached, lockdir-guarded; install.sh restarts
# nginx at the end, so mudimodem.self_update launches this rather than running
# install.sh in-handler (which would drop the /rpc connection).
if [ -f src/sbin/mudimodem-selfupdate ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-selfupdate && chmod 0755 /usr/sbin/mudimodem-selfupdate' \
    < src/sbin/mudimodem-selfupdate
  echo "self-update script installed (/usr/sbin/mudimodem-selfupdate)"
fi

# Custom toggles helper. Never touches /etc/mudimodem/toggles.json (user file).
if [ -f src/sbin/mudimodem-toggle ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-toggle && chmod 0755 /usr/sbin/mudimodem-toggle' \
    < src/sbin/mudimodem-toggle
  echo "toggle helper installed (/usr/sbin/mudimodem-toggle)"
fi

# Arg validator for the mudimodem object. ⚠️ REQUIRED for the AT console: without
# it, oui applies a default allowlist that rejects '+', '=', '"' — so every real
# AT command -32602's before the backend runs (only bare ATI/AT slip through).
# Push BEFORE the backend so the nginx restart below picks up a consistent set.
if [ -f src/validator/mudimodem.lua ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/share/gl-validator.d/mudimodem.lua' \
    < src/validator/mudimodem.lua
  echo "arg validator deployed (/usr/share/gl-validator.d/mudimodem.lua)"
fi

# RPC backend (Lua plugin). nginx caches the plugin per worker (oui/rpc.lua
# objects[]). ⚠️ Use RESTART, not reload: reload (HUP) leaves old workers alive
# — and long-lived /ws websocket connections keep them alive — still serving
# /rpc from the STALE cached plugin. A newly-ADDED method then returns -32601
# "Method not found" on those workers, intermittently, which pops GL's global
# "Unknown error" banner. restart forces every worker to re-dofile the current
# file. Costs a ~1s admin-UI blip; does NOT touch the cellular link. (CLAUDE.md §8)
if [ -f src/rpc/mudimodem ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/lib/oui-httpd/rpc/mudimodem' \
    < src/rpc/mudimodem
  # A 1.9.1 watcher started from the web UI still holds nginx listen sockets.
  ssh -o BatchMode=yes "root@$HOST" '[ -x /usr/bin/glbattlimit ] && /usr/bin/glbattlimit off || true' 2>/dev/null || true
  ssh -o BatchMode=yes "root@$HOST" '/etc/init.d/nginx restart' 2>/dev/null || true
  echo "backend deployed + nginx restarted"
fi

# Background history collector (Python daemon + procd service). Poll ubus only.
if [ -f src/sbin/mudimodem-collectd ]; then
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/sbin/mudimodem-collectd && chmod 0755 /usr/sbin/mudimodem-collectd' \
    < src/sbin/mudimodem-collectd
  ssh -o BatchMode=yes "root@$HOST" 'cat > /etc/init.d/mudimodem-collectd && chmod 0755 /etc/init.d/mudimodem-collectd' \
    < src/etc/init.d/mudimodem-collectd
  # enable (start on boot) + (re)start now so a new binary takes effect.
  ssh -o BatchMode=yes "root@$HOST" '/etc/init.d/mudimodem-collectd enable; MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-collectd restart' 2>/dev/null || true
  echo "collector deployed + service (re)started"
fi

# LCD front-panel renderer (vendored MudiUI). Files only — DEFAULT OFF: the
# renderer seizes /dev/fb0 from gl_screen, so it's enabled solely from the admin
# "LCD Display" tab (set_lcd), never here. Gate on the 240x320 panel being present.
if [ -f src/lcd/mudi.py ]; then
  lcd_geom=$(ssh -o BatchMode=yes "root@$HOST" 'cat /sys/class/graphics/fb0/virtual_size 2>/dev/null' || echo "?")
  if [ "$lcd_geom" = "240,320" ]; then
    ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/bin/mudi.py && chmod 0755 /usr/bin/mudi.py' \
      < src/lcd/mudi.py
    ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/bin/mudi-watch.py && chmod 0755 /usr/bin/mudi-watch.py' \
      < src/lcd/mudi-watch.py
    ssh -o BatchMode=yes "root@$HOST" 'cat > /etc/init.d/mudi && chmod 0755 /etc/init.d/mudi' \
      < src/lcd/mudi.init
    ssh -o BatchMode=yes "root@$HOST" 'cat > /etc/init.d/mudi-watch && chmod 0755 /etc/init.d/mudi-watch' \
      < src/lcd/mudi-watch.init
    # default settings only if absent — never clobber user LCD config
    ssh -o BatchMode=yes "root@$HOST" '[ -f /etc/config/mudi ] || cat > /etc/config/mudi' \
      < src/lcd/mudi.config
    echo "LCD renderer deployed (disabled by default — enable from the LCD Display tab)"
  else
    echo "no 240x320 front panel on $HOST — skipping LCD renderer files"
  fi
fi

# Battery charge limit: glbattlimit + hotplug + init + default policy JSON.
# Off first if a previous watcher is active — replacing the binary mid-run is racy.
if [ -f src/sbin/glbattlimit ]; then
  ssh -o BatchMode=yes "root@$HOST" '[ -x /usr/bin/glbattlimit ] && /usr/bin/glbattlimit off || true' 2>/dev/null || true
  ssh -o BatchMode=yes "root@$HOST" 'cat > /usr/bin/glbattlimit && chmod 0755 /usr/bin/glbattlimit' \
    < src/sbin/glbattlimit
  ssh -o BatchMode=yes "root@$HOST" 'mkdir -p /etc/hotplug.d/i2c; cat > /etc/hotplug.d/i2c/20-glbattlimit && chmod 0755 /etc/hotplug.d/i2c/20-glbattlimit' \
    < src/hotplug/20-glbattlimit
  ssh -o BatchMode=yes "root@$HOST" 'cat > /etc/init.d/glbattlimit && chmod 0755 /etc/init.d/glbattlimit' \
    < src/etc/init.d/glbattlimit
  ssh -o BatchMode=yes "root@$HOST" '
    mkdir -p /etc/mudimodem
    [ -f /etc/mudimodem/battlimit.json ] || echo "{\"enabled\":false,\"limit_gui\":80}" > /etc/mudimodem/battlimit.json
    # History eMMC backup policy — off by default; never clobber an existing choice.
    [ -f /etc/mudimodem/history.json ] || echo "{\"enabled\":false}" > /etc/mudimodem/history.json
    /etc/init.d/glbattlimit enable 2>/dev/null || true
  '
  echo "battery charge limit stack deployed"
fi

# History persist policy (also ensured when battlimit block is skipped).
ssh -o BatchMode=yes "root@$HOST" '
  mkdir -p /etc/mudimodem
  [ -f /etc/mudimodem/history.json ] || echo "{\"enabled\":false}" > /etc/mudimodem/history.json
'
echo "history persist policy present (default off)"

# Preserve our files across a firmware upgrade (they live outside /etc/config).
# Idempotent: only add lines not already present.
ssh -o BatchMode=yes "root@$HOST" 'f=/etc/sysupgrade.conf; touch "$f"; for p in \
  /www/views/gl-sdk4-ui-mudimodem.common.js.gz \
  /www/views/gl-sdk4-ui-mudimodem-tracking.common.js.gz \
  /usr/share/oui/menu.d/mudimodem.json \
  /usr/share/oui/menu.d/mudimodem-tracking.json \
  /usr/lib/oui-httpd/rpc/mudimodem \
  /usr/sbin/mudimodem-revert \
  /usr/sbin/mudimodem-selfupdate \
  /usr/sbin/mudimodem-toggle \
  /usr/sbin/mudimodem-lcddeps \
  /usr/sbin/mudimodem-rollback \
  /etc/mudimodem/rollback \
  /usr/sbin/mudimodem-collectd \
  /etc/init.d/mudimodem-collectd \
  /usr/bin/mudi.py \
  /usr/bin/mudi-watch.py \
  /etc/init.d/mudi \
  /etc/init.d/mudi-watch \
  /www/views/gl-sdk4-ui-mudimodem-console.common.js.gz \
  /www/mudimodem/at-library.json.gz \
  /usr/lib/mudimodem/mudimodem-at.py \
  /usr/share/gl-validator.d/mudimodem.lua \
  /usr/lib/mudimodem/mudimodem-lib \
  /www/views/gl-sdk4-ui-mudimodem-speedtest.common.js.gz \
  /www/views/gl-sdk4-ui-mudimodem-battery.common.js.gz \
  /usr/share/oui/menu.d/mudimodem-speedtest.json \
  /usr/lib/mudimodem/mudimodem-speedtest.py \
  /usr/sbin/mudimodem-speedtestd \
  /etc/init.d/mudimodem-speedtestd \
  /etc/mudimodem/version.json \
  /usr/bin/glbattlimit \
  /etc/hotplug.d/i2c/20-glbattlimit \
  /etc/init.d/glbattlimit \
  /etc/mudimodem/battlimit.json \
  /etc/mudimodem/history.json \
  /etc/mudimodem/history \
  /lib/upgrade/keep.d/mudimodem \
  /etc/nginx/gl-conf.d/mudimodem.conf \
  /usr/share/mudimodem \
  ; do \
  grep -qxF "$p" "$f" || echo "$p" >> "$f" ; done'
echo "sysupgrade.conf registered"
echo "deployed to $HOST"
