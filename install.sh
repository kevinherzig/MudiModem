#!/bin/sh
# MudiModem installer — run ON the GL-E5800 ("Mudi"). Self-contained: fetches
# every source file from GitHub and installs it, gzipping the view chunks on the
# box (busybox gzip). No toolchain, no committed artifacts. Idempotent.
# Run it from a root shell on the router (ssh root@<router> first if remote):
#
#   curl -fsSL https://raw.githubusercontent.com/kevinherzig/MudiModem/main/install.sh | sh
#
# Env: MUDIMODEM_REF (branch/tag, default main), MUDIMODEM_BASE (override raw URL).
set -eu

# Self-update launches this from a helper that may still hold nginx listen
# sockets inherited from the worker that started it. Drop extras here too so
# a 1.9.1 -> 1.9.2 upgrade can restart nginx even if the old helper leaked.
close_extra_fds() {
    # Close inherited sockets only. BusyBox ash keeps the script open on an
    # FD >= 3, so closing every descriptor above stderr would abort the script.
    _cef_dir=
    if [ -d /proc/self/fd ]; then
        _cef_dir=/proc/self/fd
    elif [ -d /dev/fd ]; then
        _cef_dir=/dev/fd
    elif [ -d "/proc/$$/fd" ]; then
        _cef_dir=/proc/$$/fd
    fi
    if [ -n "$_cef_dir" ]; then
        for _cef_f in "$_cef_dir"/*; do
            [ -e "$_cef_f" ] || [ -L "$_cef_f" ] || continue
            _cef_n=${_cef_f##*/}
            case "$_cef_n" in
                ''|*[!0-9]*) continue ;;
            esac
            [ "$_cef_n" -gt 2 ] || continue
            [ -S "$_cef_f" ] || continue
            eval "exec ${_cef_n}>&-" 2>/dev/null || true
        done
    else
        _cef_n=3
        while [ "$_cef_n" -le 255 ]; do
            if [ -S "/dev/fd/$_cef_n" ] || [ -S "/proc/self/fd/$_cef_n" ]; then
                eval "exec ${_cef_n}>&-" 2>/dev/null || true
            fi
            _cef_n=$((_cef_n + 1))
        done
    fi
}
close_extra_fds

REF="${MUDIMODEM_REF:-main}"
BASE="${MUDIMODEM_BASE:-https://raw.githubusercontent.com/kevinherzig/MudiModem/$REF}"

# Model guard: on some LANs 192.168.8.1 is a DIFFERENT GL router (AXT1800). Never
# write to anything that isn't a Mudi.
MODEL=$(cat /proc/device-tree/model 2>/dev/null | tr -d '\0')
case "$MODEL" in
  *E5800*) echo "target OK: $MODEL" ;;
  *) echo "REFUSING: this is not a GL-E5800 (got: '${MODEL:-unknown}')" >&2; exit 1 ;;
esac

# POSIX sh does not hoist functions, and `set -e` aborts on the first missing
# command. fetch/grab have to exist before the snapshot below — it is their
# first caller (issue #18). curl -f makes a bad HTTP status abort the fetch.
fetch() { curl -fsSL "$BASE/$1"; }

# Fetch a source file to a temp path first, so a mid-stream curl failure can't
# leave a truncated file in place (POSIX sh has no pipefail).
grab() { tmp=$(mktemp); fetch "$1" > "$tmp" || { echo "fetch failed: $1" >&2; rm -f "$tmp"; exit 1; }; }

# Previous code, before this install overwrites it. A keep-settings FOTA does
# not preserve the root home directory, so the snapshot lives under
# /etc/mudimodem/rollback (keep.d). A failure of the snapshot command itself
# must not abort the install.
echo "snapshotting the installed files:"
grab src/sbin/mudimodem-rollback
if sh "$tmp" snapshot; then
  echo "  /etc/mudimodem/rollback"
else
  echo "  snapshot failed; continuing" >&2
fi
rm -f "$tmp"

gz_install()  { grab "$1"; gzip -9 -c "$tmp" > "$2"; rm -f "$tmp"; echo "  $2"; }         # $1 src, $2 .gz target
cp_install()  { grab "$1"; cat "$tmp" > "$2"; chmod "$3" "$2"; rm -f "$tmp"; echo "  $2"; } # $1 src, $2 target, $3 mode

mkdir -p /www/views /www/mudimodem /usr/lib/mudimodem /usr/share/oui/menu.d \
         /usr/share/gl-validator.d /usr/lib/oui-httpd/rpc /usr/sbin /usr/bin \
         /etc/init.d /etc/mudimodem /etc/hotplug.d/i2c \
         /usr/share/mudimodem/www/views /usr/share/mudimodem/www/mudimodem \
         /etc/nginx/gl-conf.d /lib/upgrade/keep.d

# Dual-write a /www file into the FOTA persist tree. abfota drops /www.
persist_www() { cp -f "$1" "/usr/share/mudimodem/www/${1#/www/}"; echo "  /usr/share/mudimodem/www/${1#/www/}"; }

echo "installing view chunks + menu + library:"
gz_install src/views/mudimodem.js          /www/views/gl-sdk4-ui-mudimodem.common.js.gz
persist_www /www/views/gl-sdk4-ui-mudimodem.common.js.gz
gz_install src/views/mudimodem-tracking.js /www/views/gl-sdk4-ui-mudimodem-tracking.common.js.gz
persist_www /www/views/gl-sdk4-ui-mudimodem-tracking.common.js.gz
gz_install src/views/mudimodem-console.js  /www/views/gl-sdk4-ui-mudimodem-console.common.js.gz
persist_www /www/views/gl-sdk4-ui-mudimodem-console.common.js.gz
gz_install src/views/mudimodem-speedtest.js /www/views/gl-sdk4-ui-mudimodem-speedtest.common.js.gz
persist_www /www/views/gl-sdk4-ui-mudimodem-speedtest.common.js.gz
# Battery tab is an in-page lazy chunk (no menu JSON) — same pattern as Tracking.
gz_install src/views/mudimodem-battery.js  /www/views/gl-sdk4-ui-mudimodem-battery.common.js.gz
persist_www /www/views/gl-sdk4-ui-mudimodem-battery.common.js.gz
gz_install src/at-library.snapshot.json    /www/mudimodem/at-library.json.gz
persist_www /www/mudimodem/at-library.json.gz
cp_install src/upgrade/keep.d/mudimodem    /lib/upgrade/keep.d/mudimodem           0644
cp_install src/nginx/mudimodem.conf        /etc/nginx/gl-conf.d/mudimodem.conf     0644
cp_install src/menu/mudimodem.json          /usr/share/oui/menu.d/mudimodem.json          0644
cp_install src/menu/mudimodem-tracking.json /usr/share/oui/menu.d/mudimodem-tracking.json 0644
cp_install src/menu/mudimodem-speedtest.json /usr/share/oui/menu.d/mudimodem-speedtest.json 0644
cp_install version.json                     /etc/mudimodem/version.json                   0644

echo "installing AT channel + library tool:"
cp_install tools/mudimodem-at.py /usr/lib/mudimodem/mudimodem-at.py 0644
cp_install tools/mudimodem-lib   /usr/lib/mudimodem/mudimodem-lib   0755

echo "installing speedtest runner + scheduler:"
cp_install tools/mudimodem-speedtest.py      /usr/lib/mudimodem/mudimodem-speedtest.py 0755
cp_install src/sbin/mudimodem-speedtestd     /usr/sbin/mudimodem-speedtestd           0755
cp_install src/etc/init.d/mudimodem-speedtestd /etc/init.d/mudimodem-speedtestd       0755
# The guard has to be on disk before the python services restart: their
# start_service defers when the interpreter is missing. Installing the
# script here (not only inside the LCD block) covers a panel-less box.
# `install` (the opkg step) stays in the LCD block so numpy is not pulled
# onto a router with no front panel.
cp_install src/sbin/mudimodem-lcddeps        /usr/sbin/mudimodem-lcddeps              0755
cp_install src/sbin/mudimodem-rollback       /usr/sbin/mudimodem-rollback             0755
# Scheduler is off-by-default in its config; enable the service so a user who
# turns scheduling on later doesn't need a separate enable step (matches deploy).
# NO_HEAL: do not background a heal beside the later `lcddeps install` opkg.
/etc/init.d/mudimodem-speedtestd enable  2>/dev/null || true
MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-speedtestd restart 2>/dev/null || true
echo "  speedtest installed + scheduler (re)started"

echo "installing watchdog + validator + backend:"
# Watchdog + validator BEFORE the backend: set_bands needs the watchdog present,
# and the validator must exist before nginx reloads the plugin (§8).
cp_install src/sbin/mudimodem-revert  /usr/sbin/mudimodem-revert            0755
cp_install src/sbin/mudimodem-selfupdate /usr/sbin/mudimodem-selfupdate     0755
# Custom toggles helper. /etc/mudimodem/toggles.json is the user's file: never
# created or overwritten here (it is kept by keep.d via /etc/mudimodem/).
cp_install src/sbin/mudimodem-toggle  /usr/sbin/mudimodem-toggle            0755
cp_install src/validator/mudimodem.lua /usr/share/gl-validator.d/mudimodem.lua 0644
cp_install src/rpc/mudimodem          /usr/lib/oui-httpd/rpc/mudimodem       0644
# A watcher started from the web UI on 1.9.1 still holds nginx listen sockets.
# Stop it before the restart below, or bind() fails with "Address in use".
# The later battery block stops it again before replacing the binary.
if [ -x /usr/bin/glbattlimit ]; then
  /usr/bin/glbattlimit off 2>/dev/null || true
fi
# RESTART not reload: nginx caches the plugin per worker; reload leaves stale
# workers serving -32601 for the new methods (§8). ~1s admin blip, no link touch.
/etc/init.d/nginx restart 2>/dev/null || true
echo "  nginx restarted"

echo "installing history collector service:"
cp_install src/sbin/mudimodem-collectd        /usr/sbin/mudimodem-collectd    0755
cp_install src/etc/init.d/mudimodem-collectd  /etc/init.d/mudimodem-collectd  0755
/etc/init.d/mudimodem-collectd enable  2>/dev/null || true
MUDIMODEM_NO_HEAL=1 /etc/init.d/mudimodem-collectd restart 2>/dev/null || true
echo "  collector enabled + started"

echo "installing battery charge limit:"
# Off first if a previous install's watcher is active — replacing the binary
# under a running watcher is racy.
if [ -x /usr/bin/glbattlimit ]; then
  /usr/bin/glbattlimit off 2>/dev/null || true
fi
cp_install src/sbin/glbattlimit           /usr/bin/glbattlimit                 0755
cp_install src/hotplug/20-glbattlimit     /etc/hotplug.d/i2c/20-glbattlimit    0755
cp_install src/etc/init.d/glbattlimit     /etc/init.d/glbattlimit              0755
# Default policy only if absent — never clobber user settings on upgrade.
if [ ! -f /etc/mudimodem/battlimit.json ]; then
  echo '{"enabled":false,"limit_gui":80}' > /etc/mudimodem/battlimit.json
  chmod 0644 /etc/mudimodem/battlimit.json
  echo "  /etc/mudimodem/battlimit.json (default disabled)"
fi
# History eMMC backup policy — off by default; never clobber user choice.
if [ ! -f /etc/mudimodem/history.json ]; then
  echo '{"enabled":false}' > /etc/mudimodem/history.json
  chmod 0644 /etc/mudimodem/history.json
  echo "  /etc/mudimodem/history.json (default disabled)"
fi
/etc/init.d/glbattlimit enable 2>/dev/null || true
# Do NOT start a limit on install (default disabled; start would no-op anyway).
echo "  battery charge limit stack installed"

lcd_geom=$(cat /sys/class/graphics/fb0/virtual_size 2>/dev/null || echo "?")
if [ "$lcd_geom" = "240,320" ]; then
  echo "installing LCD front-panel renderer (MudiUI):"
  cp_install src/lcd/mudi.py         /usr/bin/mudi.py         0755
  cp_install src/lcd/mudi-watch.py   /usr/bin/mudi-watch.py   0755
  cp_install src/lcd/mudi.init       /etc/init.d/mudi         0755
  cp_install src/lcd/mudi-watch.init /etc/init.d/mudi-watch   0755
  # default settings only if absent — never clobber user LCD config on upgrade
  if [ ! -f /etc/config/mudi ]; then
    cp_install src/lcd/mudi.config   /etc/config/mudi         0644
  fi
  # renderer python deps. The list, the --nodeps pillow rule and the libtiff6
  # ordering all live in mudimodem-lcddeps, which the init scripts also call to
  # self-heal after a firmware upgrade wipes site-packages. The script itself
  # was installed above, including on a panel-less box. This is the opkg step.
  /usr/sbin/mudimodem-lcddeps install || true
  # DEFAULT OFF: the renderer seizes /dev/fb0 from gl_screen. It is enabled only
  # from the admin "LCD Display" tab — do NOT enable or start it here.
  echo "  LCD renderer installed (disabled by default — enable from the LCD Display tab)"
else
  echo "  no 240x320 front panel — skipping LCD renderer install"
fi

# Survive a firmware upgrade (our files live outside /etc/config). Idempotent.
echo "registering files in /etc/sysupgrade.conf:"
f=/etc/sysupgrade.conf; touch "$f"
for p in \
  /www/views/gl-sdk4-ui-mudimodem.common.js.gz \
  /www/views/gl-sdk4-ui-mudimodem-tracking.common.js.gz \
  /www/views/gl-sdk4-ui-mudimodem-console.common.js.gz \
  /www/views/gl-sdk4-ui-mudimodem-speedtest.common.js.gz \
  /www/views/gl-sdk4-ui-mudimodem-battery.common.js.gz \
  /www/mudimodem/at-library.json.gz \
  /usr/share/oui/menu.d/mudimodem.json \
  /usr/share/oui/menu.d/mudimodem-tracking.json \
  /usr/share/oui/menu.d/mudimodem-speedtest.json \
  /usr/lib/mudimodem/mudimodem-at.py \
  /usr/lib/mudimodem/mudimodem-lib \
  /usr/lib/mudimodem/mudimodem-speedtest.py \
  /usr/sbin/mudimodem-speedtestd \
  /etc/init.d/mudimodem-speedtestd \
  /usr/sbin/mudimodem-revert \
  /usr/sbin/mudimodem-selfupdate \
  /usr/sbin/mudimodem-toggle \
  /usr/sbin/mudimodem-lcddeps \
  /usr/sbin/mudimodem-rollback \
  /etc/mudimodem/rollback \
  /usr/share/gl-validator.d/mudimodem.lua \
  /usr/lib/oui-httpd/rpc/mudimodem \
  /usr/sbin/mudimodem-collectd \
  /etc/init.d/mudimodem-collectd \
  /etc/mudimodem/version.json \
  /usr/bin/glbattlimit \
  /etc/hotplug.d/i2c/20-glbattlimit \
  /etc/init.d/glbattlimit \
  /etc/mudimodem/battlimit.json \
  /etc/mudimodem/history.json \
  /etc/mudimodem/history \
  /usr/bin/mudi.py \
  /usr/bin/mudi-watch.py \
  /etc/init.d/mudi \
  /etc/init.d/mudi-watch \
  /lib/upgrade/keep.d/mudimodem \
  /etc/nginx/gl-conf.d/mudimodem.conf \
  /usr/share/mudimodem \
; do grep -qxF "$p" "$f" || echo "$p" >> "$f"; done
echo "  done"

echo ""
echo "MudiModem installed. Reload the GL admin in your browser — a MODEM item"
echo "appears in the top navigation. No reboot needed."
