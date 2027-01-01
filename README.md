# MudiModem

I have the Mudi 7 which is an amazing device.  I felt that it has good modem controls, but they were spread around.  I also felt it could have better signal and event tracking.   I spent a couple of weeks vibe coding a new modem control panel that brings all things modem into one section of the built in UI.

MudiModem uses GL's built in modem commands to accomplish what it does so should not conflict with settings made through the native UI.

I also included another screen I created which will put a live graph display on the modem's LCD screen.


---

## Features

MudiModem is a tabbed page. Every screen anchors to a persistent **live signal strip** across the top
(RSRP, updating in real time) so you can always see what a change did to the connection. The tabs
documented below are Tracking, Bands, Cell lock, AT console, SIM, Speedtest, Battery and LCD Display;
there is also a Config tab (version / self-update, history backup, custom toggles).

### 📈 Tracking

![Tracking tab](docs/screenshots/01-tracking.jpg)

Watch the radio over time. RSRP, SINR, and RSRQ share one time axis so you can see them move together,
with lanes below showing exactly when the **band**, **cell**, or **SIM** changed — and an **event log**
that records every change with a timestamp and who caused it (*you*, the *network*, or the safety
watchdog). Pick a window from 15 minutes to 24 hours. Two badges on the signal strip show at a glance
whether a **mode lock** (Auto / 4G-only / 5G-only) or a **tower lock** is in force; click either to jump
to its tab.

### 📶 Bands

![Bands tab](docs/screenshots/02-bands.jpg)

Choose which cellular bands the modem may use. Each band is colored for its **real** state — *active*,
*permitted but not selected*, or **blocked by carrier policy** (shown and explained, but not selectable,
because the modem will never use it ). A network-mode selector (Auto /
5G only / 4G only) sits on top.

Band changes are **confirm-or-revert**: applying one starts a ~60-second countdown and automatically
rolls back unless you confirm you want to keep it — so a bad lock can't strand the cellular link you're
administering over.

### 🔒 Cell lock

![Cell lock tab](docs/screenshots/03-cell-lock.jpg)

Pin the modem to a specific cell so it won't hand over. The tab shows your current serving cell and can
**scan for nearby lockable cells**, listed with your **serving carrier's cells first** and **5G above
LTE**, each with a one-click Lock. Same confirm-or-revert safety as Bands.

⚠️ A kept cell lock lives in the modem's own memory and survives reboot, reflash, *and* factory reset 

### ⌨️ AT console

![AT console tab](docs/screenshots/04-at-console.jpg)

A raw AT terminal to the modem, on its **own** channel so it doesn't collide with GL's polling. Alongside
it, a searchable **community command library** where every entry carries a **risk badge** — `read` (query
only), `set` (runtime, gone on reboot), or `nv` (**writes permanent memory; survives factory reset**).
Nothing ever runs by itself: clicking a library entry just fills the prompt, and `set`/`nv` commands stay
locked until you tick "enable higher-risk commands."

### 📇 SIM

![SIM tab](docs/screenshots/05-sim.jpg)

Both SIM slots, side by side. This box is DSDS — both SIMs register, but only one carries data — and the
tab makes the split the stock UI hides plainly visible: the **selected** slot and the **data-carrying**
slot can differ. Each card shows identity (hidden by default), APN with quick-pick suggestions, auth, IP
type, and roaming state, with an editable dial profile, a one-click slot switch, and a failover summary.

### 🚀 Speedtest

![Speedtest tab](docs/screenshots/06-speedtest.jpg)

The Mudi has no built-in speed test. This one runs download, upload and latency against Cloudflare's
public endpoints over the box's own uplink — no server to run, nothing to install. Hit **Run speed
test** and the phase text walks you through it (*Testing download… → upload… → latency…*); results
land in a **Latest result** panel with the three headline numbers, then in a history graph below —
download and upload sharing one Mbps axis, latency in a thin lane underneath. Hover any point for the
full detail.

The thing that makes it more than a speed test: **every stored result carries a snapshot of what the
radio was doing at that moment** — carrier, SIM slot, band, cell ID, RSRP, SINR and RSRQ. So a dip in
throughput isn't just a slow number, it's a slow number you can attribute to a band change, a
handover, or a weak cell.

Pick which uplink to test — **Cellular** or **Wired WAN** — and the dropdown marks one *(not
connected)* rather than letting you start a test doomed to fail. The history graph has its own
interface filter, because wired and cellular differ by enough that plotting them together would flatten
the cellular trend into a line along the bottom.

Optional **automatic background tests** on a 30 m – 24 h interval build the history while you're not
looking; **off by default**, because each test spends about 22 MiB of your data plan. Results are
capped at the last 500 and stored in `/etc/mudimodem`, so unlike the RF history they **survive a
reboot**.

### 🔋 Battery

![Battery tab](docs/screenshots/07-battery.jpg)

The Mudi runs on a battery, and the stock UI shows you a single percentage. This tab records the
battery every 20 seconds and plots the last **24 hours** as **four stacked lanes on one time axis** —
charge %, current (mA), voltage (V) and temperature (°C). They are deliberately *not* normalized onto
a shared scale: each lane keeps its real units, because the number that matters most is when current
hits exactly **zero**, and normalizing would turn zero into "low". Pick a window of 15 m / 1 h / 6 h /
24 h, and hover anywhere to read every lane at that instant. Shading behind the chart marks what the
battery was actually doing — *Charging*, *On battery*, *Full*, *Charge blocked (limit)*, *Draining on
power* — and ticks mark each plug and unplug.

Above the chart, a headline estimate — **"3 h 20 m remaining"** or **"1 h 5 m to 80 %"** — fitted from
the recent trend, with the span it was fitted over shown beside it so you can judge it. It refuses to
print a number it can't defend, and while the charge limiter is holding the pack it says **"Holding at
80 %"** rather than inventing a time-to-empty the device is designed to falsify.

The tab also carries the **charge limit** control: cap charging at a target percentage to spare the
cell from sitting at 100 % on permanent mains power. Set the target with a slider and the card reports
whether the limit is *Off*, *Armed* (will apply when the charger connects), or *Active*.

⚠️ Two charge scales exist on this box and they disagree by about 9 points, so every figure is labelled
with which one it is: **GL UI Reported Charge** (what GL's admin and the front panel show) and **IC
Reported Charge** (the raw fuel-gauge reading, which is what the limiter actually enforces against).

The charge-limit stack is based on **[ChiliApple](https://github.com/ChiliApple)'s battery control scripts**

### 🖥️ LCD Display

![LCD Display tab](docs/screenshots/08-lcd.jpg)

MudiModem can also take over the Mudi's **front LCD** with its own cellular status screen — the
[MudiUI](https://github.com/kevinherzig/MudiUI) renderer, folded into this project. It is **off by
default** and changes nothing until you tick the box.

From this tab: enable or disable the panel, set **brightness**, set the **screen timeout** (30 s
through 60 m, or never), and choose whether the panel **stays awake while charging**. While the
router is on USB-C power, that stay-awake setting overrides Screen timeout. The front panel
currently shows only the Signal page, so there is no Default page selector. Status shows whether
the renderer is currently running.

Enabling it takes the panel over from GL's stock screen — **long-press the panel (~1.6 s) to toggle
back and forth** at any time (GL's screen is reloaded from scratch, so give it a couple of seconds to
reappear). The renderer reads its cellular data from the same collector that feeds the Tracking and
Battery charts rather than polling the modem itself, so the front panel costs the modem nothing extra.

### 🔀 Custom toggles

![Custom toggles card](docs/screenshots/09-toggles.jpg)

On/off switches for things you installed yourself (a VPN or tunnel client, AdGuard Home, a
cron job, anything with a start and a stop script), shown as a card in the **Config** tab.
The card only appears once you create `/etc/mudimodem/toggles.json` on the router:

```json
{"toggles":[
  {"id":"xray","name":"Xray tunnel",
   "on":"/usr/sbin/xray-on",
   "off":"/usr/sbin/xray-off",
   "status":"ip link show tun0",
   "detail":"curl -s -m 4 --interface tun0 https://ifconfig.me",
   "timeout":30}
]}
```

- `id`: 1-32 letters, digits, `-` or `_`. `name` is the label (defaults to the id).
- `on` / `off`: shell commands, run as root. `timeout`: seconds, 1-600, default 60.
- `status` (optional): exit code 0 means on, anything else off. It has a 2 s limit, keep it cheap.
  Without it the state shows as Unknown.
- `detail` (optional): one line of text shown next to the state while the switch is on, for
  example the tunnel's public IP. The first output line is kept (printable ASCII, max 64
  chars), with a 5 s limit. It runs after a successful `on` and then in the background at most
  once a minute while the Config tab is open, so the page never waits for it. Needs `status`.
  When any entry has `detail`, the open Config tab re-reads the card about every 30 s, which
  also re-runs the `status` commands; without `detail` the card is only read on tab open and
  while a switch runs.
- At most 8 entries. A broken file (bad JSON, bad or duplicate id, missing command) shows an error
  instead of the switches.

The commands live **only** in that file. The page sends just the id and on/off; it can't enter,
change or read a command. Each switch runs in the background with its timeout enforced, and a
failed run shows its exit code and the last lines of output. From a shell the same helper works
directly: `mudimodem-toggle xray on`.

The installer never creates or overwrites `toggles.json`, and `/etc/mudimodem/` is kept across
MudiModem updates and keep-settings firmware upgrades. Uninstall removes MudiModem's own files
under that directory and leaves `toggles.json` in place.

Make the file root-owned and mode `600` (`chmod 600`). The helper will not run commands from a
group- or world-writable file. The last lines of a failed command are shown in the admin UI, so
the scripts should not echo secrets. A command that ignores the timeout is then killed; a
grandchild that the timed-out command started may keep running, because BusyBox `timeout` signals
only the command itself.

---

## Installing it

From a **root shell on the router** 

```sh
curl -fsSL https://raw.githubusercontent.com/kevinherzig/MudiModem/main/install.sh | sh
```

The installer downloads every file from GitHub, gzips the page chunks with the box's own `gzip`, and drops
them into place — no toolchain, nothing to build. Then **reload the GL admin in your browser** and a
**MODEM** item appears in the top navigation. There's no reboot.

**Uninstall** is the mirror image:

```sh
curl -fsSL https://raw.githubusercontent.com/kevinherzig/MudiModem/main/uninstall.sh | sh
```

Both scripts **refuse to run against anything that isn't a GL-E5800** 

> **Heads up — it's a travel router on cellular.** If you administer the Mudi *over* its own cellular
> link, a bad band or cell lock can drop the connection you're using. MudiModem's confirm-or-revert
> watchdog is built for exactly this, and the panel documents an ssh panic-restore for the worst case —
> but treat band/lock changes with care when you're remote.

## Hardware / compatibility

- **Router:** GL.iNet GL-E5800 ("Mudi"), GL firmware 4.8.5 / OpenWrt 23.05.4
- **Modem:** Quectel **RG650V-NA** (the North America variant)

This was built and verified against one specific box. The band model and AT commands are Quectel- and
firmware-specific; treat other hardware as untested.
