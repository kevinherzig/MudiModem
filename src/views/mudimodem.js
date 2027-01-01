// MudiModem — Phase 1 diagnostics + Phase 2 interactive three-layer band grid +
// cell-lock tab (pin to the serving cell, confirm-or-revert like band writes).
//
// Loaded by GL's SPA via eval(), so this file MUST be a single expression whose
// value is the component (module.exports = {...}). `module` is in scope at eval
// time. Vue here is runtime-only: render(h) only, never `template:`.
//
// Reads come two ways, both server-trusted:
//   - live status: this.$store.getters.moduleStatus("cellular.*") over /ws
//   - 4.10.4 gap:  mudimodem.get_radio, polled only when that store is missing
//                  cell_info or SIM status (firmware split; issue #10)
//   - band model:  window.$rpcRequest("call",["sid","mudimodem","get_bands",{}])
// The "sid" string is a verbatim placeholder GL swaps for the session cookie.
//
// Writes: set_bands is confirm-or-revert via the mudimodem backend + watchdog.
// The SIM tab (Phase 4) instead writes browser-direct to GL's own undotted RPC
// (modem.set_sim_config — ALWAYS read-modify-write, the same object carries the
// band config; modem.set_slot_failover_config — also GL's slot-switch path,
// since QUIMSLOT does not exist on this modem). No backend, no AT, no sub_id.
//
// All colour is GL theme tokens (var(--success) etc.), so light/dark/classic
// all work with zero extra code.
//
// A hidden sibling page (/mudimodem-tracking) shows history gathered by the
// device-side collector (mudimodem-collectd) — this page only links to it via
// the strip's "History ->". User/watchdog events for that timeline are persisted
// server-side by the backend (set_bands/confirm/revert_now) + the watchdog, so
// nothing is recorded here.
module.exports = {
  name: "mudimodem",

  data() {
    return {
      tab: "tracking",
      trace: [],            // websocket-accumulated RSRP — now only the FALLBACK
      TRACE_MAX: 90,
      // ---- status-strip trace: sourced from the collector daemon ----
      // mudimodem-collectd already samples the modem every 4s and keeps 24h of
      // history; the strip reads that instead of drawing itself from whatever
      // the websocket happened to push since this page loaded. Consequences:
      // the graph is populated on arrival, its x-axis is real time (so a gap
      // looks like a gap), and it survives a page reload. `trace` above stays
      // as the fallback for when the daemon has nothing yet (fresh install,
      // collector stopped) — the strip must never regress to an empty box.
      STRIP_MIN: 15,          // minutes of history the strip shows
      STRIP_POLL_MS: 10000,   // incremental poll cadence (collector writes at 4s)
      STRIP_GAP_MS: 30000,    // a hole wider than this breaks the line, not bridges it
      hist: [],               // [{t, v}] oldest-first, BOX timestamps, rsrp only
      histLastT: 0,           // newest t held — the incremental `since` cursor
      histNow: 0,             // box clock as of the last reply
      histNowAt: 0,           // browser clock at that same instant (skew correction)
      histFetching: false,    // one strip fetch at a time
      histTimer: null,        // strip poll interval handle
      // get_radio snapshot. Null until the websocket store is missing the
      // fields 4.10.4 stopped publishing (cell_info, sims_status). On 4.8 /
      // 4.10.2 the store is complete and this stays null — the page keeps
      // reading the websocket and does not poll.
      radio: null,
      radioFetching: false,
      radioTimer: null,
      RADIO_POLL_MS: 5000,
      styleId: "mudimodem-css",
      bands: null,          // get_bands result, once fetched
      bandsLoading: false,
      bandsError: "",
      sel: { sa: null, nsa: null, LTE: null },   // desired allowlists per editable RAT
      selMode: null,        // desired network mode (AUTO | NR5G | LTE)
      pending: null,        // { kind, window, applied, remaining } after Apply/Lock
      cdTimer: null,        // countdown interval handle
      applying: false,      // Apply in flight
      applyError: "",
      resetNote: "",        // transient feedback from "Reset to default"
      resetTimer: null,     // handle clearing resetNote
      lockData: null,       // get_lock result, once fetched
      lockLoading: false,
      lockError: "",
      lockBusy: false,      // a lock/unlock RPC in flight
      lockVerifying: false, // set_cell_lock dropped mid-flight; probing get_lock
      lockConfirm: null,    // target awaiting inline confirm ({...target,label})
      scanConfirm: false,   // explicit confirm gate before firing the disruptive scan
      // Scanned neighbour towers (Task 5 fills the scan card); pinTarget reads
      // scan.towers now to confirm an SCS reading when one is available.
      scan: { towers: [], running: false, error: "", ts: 0 },
      // Tracking tab: the graph lives in its OWN chunk (gl-sdk4-ui-mudimodem-
      // tracking). Rather than route away (which hides our strip + tab bar), we
      // lazy-load that chunk on first open and render it as an in-page child
      // component, exactly as the SPA's own loader evals a view chunk.
      trackingComp: null,   // the loaded tracking component options, once fetched
      trackingLoading: false,
      trackingErr: "",
      // AT console tab: same lazy-chunk pattern as Tracking.
      consoleComp: null,
      consoleLoading: false,
      consoleErr: "",
      // Speedtest tab: same lazy-chunk pattern as Tracking/AT console.
      speedtestComp: null,
      speedtestLoading: false,
      speedtestErr: "",
      // Battery tab: same lazy-chunk pattern as Tracking/AT console/Speedtest.
      batteryComp: null,
      batteryLoading: false,
      batteryErr: "",
      // ---- SIM tab (Phase 4) — all writes browser-direct to GL's own undotted
      // RPC (modem.*); zero mudimodem-backend involvement. Keys 1/2 are the two
      // physical slots, predeclared so plain assignment stays reactive.
      simCfg: { 1: null, 2: null },      // fresh get_sim_config per slot (the RMW base)
      simCfgErr: { 1: "", 2: "" },
      simEdit: { 1: null, 2: null },     // editable dial-profile fields per slot
      simReveal: { 1: true, 2: true },   // ICCID/IMSI/phone shown in full by default
                                         // (admin-only page); "Hide identifiers" masks them
      simApplying: 0,                    // slot with an Apply in flight, else 0
      simApplyErr: { 1: "", 2: "" },
      switchConfirm: 0,                  // slot awaiting "Use this SIM" confirm, else 0
      switchTarget: 0,                   // slot a switch is moving to, else 0
      switchErr: "",
      switchTimer: null,                 // fallback timer clearing the switching state
      failover: null,                    // get_slot_failover_config result (passthrough base)
      failoverEdit: null,                // editable copy
      failoverErr: "",
      failoverApplying: false,
      failoverConfirm: false,            // failover Apply would switch slots — confirm first
      // ---- Config tab (Phase 5) ----
      deviceInfo: null,       // { model, cpu } — fetched once via system.board
      appVer: null,           // app_version result { installed, latest, update_available, checked, error? }
      updateConfirm: false,   // "Update now" armed, awaiting a second click
      updateConfirmTimer: null,
      updating: false,        // self_update in flight / polling
      updateDone: false,      // an update SUCCEEDED in this page's lifetime — the
                              // offer is spent until reload (the running chunk is
                              // still the old one, so re-offering it is a lie)
      updateMsg: "",          // final status line after an update attempt
      verRefreshTimer: null,  // re-read of the installed version after an update
      updatePollTimer: null,
      pollStopped: false,     // set true on teardown; makes an in-flight poll continuation a no-op
      pollAttempts: 0,        // bounds the poll loop — give up after POLL_MAX
      POLL_MAX: 40,           // ~2 minutes at the 3s poll interval
      // LCD Display / MudiUI front panel (get_lcd / set_lcd)
      lcd: null,
      lcdBusy: false,
      lcdErr: "",
      lcdBrightnessDraft: 90,
      lcdBrightnessDirty: false,
      lcdPollTimer: null,
      lcdPollTarget: null,
      lcdPollAttempts: 0,
      lcdPollSeq: 0,
      lcdSetSeq: 0,
      lcdFetchSeq: 0,
      lcdStateRev: 0,
      // History eMMC backup (get/set_history_persist) — off by default
      histPersist: null,
      histPersistBusy: false,
      histPersistErr: "",
      // Custom toggles (get_toggles / set_toggle): commands live only in
      // /etc/mudimodem/toggles.json on the box; the page sends id + on/off.
      toggles: null,          // get_toggles result { configured, error?, toggles: [] }
      toggleErr: "",          // last set_toggle / transport error
      togglePending: {},      // id -> true while a switch we started is unresolved
      togglePollTimer: null,
      togglePolls: 0,         // bounds the poll loop
      TOGGLE_POLL_MAX: 330,   // ~11 min at 2 s: covers the helper's 600 s cap
      toggleIdlePolls: {},    // id -> consecutive not-busy, no-result polls
      TOGGLE_IDLE_GRACE: 3,   // ~6 s: helper died before the lock or the result
      toggleFetching: false,  // a get_toggles is in flight (refresh tick skips)
      toggleTicks: 0,         // strip-poll ticks since the last card refresh
      TOGGLE_TICK_EVERY: 3,   // refresh the card every 3rd strip tick (~30 s)
      // Approximate downlink centre freq (MHz) per band, for spectrum ordering
      // and labels. Source: 3GPP TS 38.101-1 (NR) / 36.101 (LTE), rounded to the
      // marketing figure. Labels only — the modem is never sent a frequency.
      freq: {
        n: { 2: 1900, 5: 850, 7: 2600, 12: 700, 13: 750, 14: 700, 25: 1900, 26: 850,
             29: 700, 30: 2300, 38: 2600, 41: 2500, 48: 3500, 66: 1700, 70: 1700,
             71: 600, 77: 3700, 78: 3500, 79: 4700 },
        B: { 2: 1900, 4: 1700, 5: 850, 7: 2600, 12: 700, 13: 750, 14: 700, 17: 700,
             25: 1900, 26: 850, 29: 700, 30: 2300, 38: 2600, 41: 2500, 42: 3500,
             43: 3600, 48: 3500, 66: 1700, 71: 600 }
      },
      // Default NR SS-block SCS per band (kHz), used ONLY when no scan result
      // covers the serving cell. Source: 3GPP TS 38.104 §5.4.3 band tables —
      // FDD low/mid bands are 15 kHz, the TDD mid bands 30 kHz. The confirm
      // text says when this assumption is in play. Encoding (kHz vs index)
      // verified at the supervised milestone before first use.
      SCS_DEFAULT: { 2: 15, 5: 15, 7: 15, 12: 15, 13: 15, 14: 15, 25: 15, 26: 15,
                     29: 15, 30: 15, 38: 30, 41: 30, 48: 30, 66: 15, 70: 15,
                     71: 15, 77: 30, 78: 30, 79: 30 },
      // Home-operator names for common PLMNs (MCC+MNC from sims_info). Labels
      // only — used for the "roaming on X" honesty line. Unknown → "MCC-MNC".
      PLMN: {
        "310260": "T-Mobile US", "312250": "T-Mobile US", "310410": "AT&T US",
        "310280": "AT&T US", "311480": "Verizon US", "313100": "FirstNet US",
        "20601": "Proximus BE", "20404": "Vodafone NL", "26201": "Telekom DE",
        "23430": "EE UK", "20801": "Orange FR", "22201": "TIM IT",
        "21407": "Movistar ES", "50501": "Telstra AU", "44010": "docomo JP",
        "302220": "Telus CA", "302610": "Bell CA", "302720": "Rogers CA"
      }
    };
  },

  computed: {
    ms() {
      var s = this.$store && this.$store.getters;
      return (s && s.moduleStatus) ? s.moduleStatus : function () { return {}; };
    },
    modem() {
      var list = this.wsList("cellular.modems_info", "modems");
      if (!list) {
        var r = this.radio && this.radio.modem;
        if (r && (r.bus || r.name || r.type != null || r.band)) list = [r];
      }
      list = list || [];
      return list.filter(function (m) { return m.type === 0; })[0] || list[0] || {};
    },
    modemStatus() {
      var list = this.wsList("cellular.modems_status", "modems");
      if (!list) {
        var r = this.radio && this.radio.modem;
        if (r && r.current_sim_slot != null) list = [r];
      }
      list = list || [];
      var bus = this.modem.bus;
      return list.filter(function (m) { return m.bus === bus; })[0] || list[0] || {};
    },
    // GL declares ONE active SIM: the SELECTED slot (current_sim_slot). The panel
    // anchors on THAT SIM and shows its state honestly — even when it is
    // unregistered — and never borrows the other slot's cell (which may be
    // carrying failover data; that's GL's own SIM1-active / modem-connected split).
    activeSlot() { return this.modemStatus.current_sim_slot; },
    servingNet() {
      var self = this;
      var bus = this.modem.bus;
      var slot = this.activeSlot;
      var match = function (n) {
        // No selected slot yet → no serving cell. Never borrow "the first
        // network" (that was the other SIM's cell on a DSDS box).
        if (!n || slot == null) return false;
        if (String(n.slot) !== String(slot)) return false;
        if (bus && n.bus != null && n.bus !== bus) return false;
        return true;
      };
      var ws = (this.ms("cellular.networks_info").networks || []).filter(match)[0];
      if (ws && this.cellHasMetrics(ws.cell_info)) return ws;
      var rn = ((this.radio && this.radio.networks) || []).filter(match)[0];
      if (rn && this.cellHasMetrics(rn.cell_info)) {
        if (!ws) return rn;
        var merged = {};
        for (var k in ws) {
          if (Object.prototype.hasOwnProperty.call(ws, k)) merged[k] = ws[k];
        }
        merged.cell_info = rn.cell_info;
        return merged;
      }
      return ws || rn || {};
    },
    serving() { return this.servingNet.cell_info || {}; },
    // Registration is GL's SIM status code 6. RSRP is a signal reading, not
    // proof the SIM is registered: 4.10.4 publishes no cell_info on the
    // websocket while the SIM is registered, and a searching SIM (status 5)
    // can still report a stale RSRP. Unknown status stays unregistered.
    activeRegCode() {
      var self = this;
      var sims = this.simRows("status");
      var s = sims.filter(function (x) { return String(x.slot) === String(self.activeSlot); })[0];
      if (!s) return undefined;
      return this.numStatus(s.status);
    },
    activeRegistered() { return this.activeRegCode === 6; },
    regKnown() { return this.activeRegCode !== undefined; },
    anyNetwork() {
      if ((this.ms("cellular.networks_info").networks || []).length > 0) return true;
      return ((this.radio && this.radio.networks) || []).length > 0;
    },
    activeSim() {
      var self = this;
      var sims = this.simRows("info");
      return sims.filter(function (s) { return String(s.slot) === String(self.activeSlot); })[0] || {};
    },
    // Carrier of the ACTIVE SIM (from sim status), for the strip label.
    servingCarrier() {
      var self = this;
      var sims = this.simRows("status");
      var s = sims.filter(function (x) { return String(x.slot) === String(self.activeSlot); })[0] || {};
      if (s.carrier) return s.carrier;
      return this.activeSim.mcc ? (this.activeSim.mcc + this.activeSim.mnc) : "";
    },
    // ---- SIM tab (Phase 4) ----
    // One view-model per physical slot: identity + registration + the two DSDS
    // facts GL never shows together (selected slot vs data-carrying slot).
    slotCards() {
      var self = this;
      var infos = this.simRows("info");
      var stats = this.simRows("status");
      var nets = this.netLinkRows();
      return [1, 2].map(function (slot) {
        var bySlot = function (arr) {
          return arr.filter(function (x) { return String(x.slot) === String(slot); })[0] || {};
        };
        var info = bySlot(infos), st = bySlot(stats), net = bySlot(nets);
        var home = self.plmnName(info.mcc, info.mnc);
        var named = !!self.PLMN[String(info.mcc || "") + String(info.mnc || "")];
        var code = self.numStatus(st.status);
        var link = self.numStatus(net.status);
        return {
          slot: slot,
          selected: String(self.activeSlot) === String(slot),
          // "Carrying data" = the network is actually CONNECTED. GL's network
          // status enum is {CONNECTED:0, CONNECTING:1, DISCONNECTED:2,
          // CONNECTION_FAILED:3}. dial_status is NOT this: dial_status===1 is a
          // transient "dialing" retry that a DISCONNECTED slot shows while it
          // keeps trying — using it painted a stalled AT&T slot as the data slot.
          data: link === 0,
          reg: code,
          // A SIM is PRESENT per GL's own status codes (5 searching / 6 registered).
          // status 0 = No SIM: the modem may still report a stale/garbage iccid
          // during a re-scan, so never key identity/form off the iccid string.
          // Codes may arrive as numbers (4.8) or numeric strings (later firmware).
          present: code === 5 || code === 6,
          carrier: st.carrier || "",
          home: home,
          // Roaming claim only when confident: registered, home PLMN known, and
          // the serving carrier's name doesn't contain the home name (or vice
          // versa — "T-Mobile" vs "T-Mobile US" is home, not roaming).
          roaming: code === 6 && named && !!st.carrier &&
            !self.nameOverlap(home, st.carrier),
          iccid: info.iccid || "", imsi: info.imsi || "",
          phone: info.phone_number || "",
          mcc: info.mcc || "", mnc: info.mnc || "",
          apn: st.apn || "",
          apnList: (info.apn_list || []).filter(function (a, i, arr) {
            return arr.indexOf(a) === i;
          })
        };
      });
    },
    // IP-type labels come from the modem itself over the websocket — never
    // hardcoded (supports_ip_type: 0 IPv4&IPv6 · 1 IPv4 · 2 IPv6 on this box).
    ipTypeOptions() { return this.modem.supports_ip_type || []; },
    hasData() { return this.serving.rsrp !== undefined && this.serving.rsrp !== null; },
    isNR() { return /NR5G/.test(this.serving.mode || ""); },
    bandLabel() {
      if (this.serving.band === undefined || this.serving.band === "") return "—";
      return (this.isNR ? "n" : "B") + this.serving.band;
    },
    // Which band group is serving right now (for the "you are here" ring).
    servingGroup() {
      var m = this.serving.mode || "";
      if (/NR5G-SA/.test(m)) return "sa";
      if (/NR5G/.test(m)) return "nsa";
      if (/LTE/.test(m)) return "LTE";
      return null;
    },
    rsrpQ() { return this.qFromLevel(this.serving.rsrp_level); },
    sinrQ() { return this.qFromLevel(this.serving.sinr_level); },
    rsrqQ() { return this.qFromLevel(this.serving.rsrq_level); },
    facts() {
      var c = this.serving, out = [];
      var push = function (k, v) { if (v !== undefined && v !== null && v !== "") out.push([k, v]); };
      push("Mode", c.mode);
      push("Band", this.bandLabel === "—" ? null : this.bandLabel);
      push("Bandwidth", c.dl_bandwidth);
      push("Cell ID", c.id);
      push("Channel", c.tx_channel);
      push("RSRP", c.rsrp !== undefined ? c.rsrp + " dBm" : null);
      push("RSRQ", c.rsrq !== undefined ? c.rsrq + " dB" : null);
      push("SINR", c.sinr !== undefined ? c.sinr + " dB" : null);
      if (c.rssi !== undefined) push("RSSI", c.rssi + " dBm");
      push("Carrier", this.servingCarrier);
      push("SIM slot", this.activeSlot);
      return out;
    }
  },

  watch: {
    "serving.rsrp": {
      immediate: true,
      handler(v) {
        var n = parseFloat(v);
        if (isNaN(n)) return;
        this.trace.push(n);
        if (this.trace.length > this.TRACE_MAX) this.trace.shift();
      }
    },
    tab(t) {
      if (t === "bands" && !this.bands && !this.bandsLoading) this.fetchBands();
      if (t === "lock" && !this.lockData && !this.lockLoading) this.fetchLock();
      if (t === "at" && !this.consoleComp && !this.consoleLoading) this.loadConsole();
      if (t === "sim") this.loadSimTab();
      if (t === "config") {
        if (!this.deviceInfo) this.fetchDeviceInfo();   // retries on every open until it succeeds
        this.checkAppVersion();   // re-check every open, per spec
        this.fetchHistoryPersist();
        this.fetchToggles();
      }
      if (t === "lcd") this.fetchLcd();
    },
    // A slot switch is done when GL's selected slot lands on the target.
    activeSlot(v) {
      if (this.switchTarget && String(v) === String(this.switchTarget)) {
        this.clearSwitchState();
        this.loadSimTab();   // fresh configs for the new arrangement
      }
    }
  },

  created() { this.injectStyle(); },
  mounted() {
    this.startStripPoll();   // strip history comes from the collector daemon
    this.startRadioPoll();   // fills cell_info / SIM status when the websocket cannot
    if (this.tab === "tracking") this.loadTracking();
    // Load the band/lock model up front so the banner's mode + tower badges have
    // data whatever tab we land on (the tab watcher only fires on a change).
    if (!this.bands && !this.bandsLoading) this.fetchBands();
  },
  beforeDestroy() {
    this.clearCountdown(); this.clearSwitchState(); this.stopStripPoll(); this.stopRadioPoll();
    if (this.resetTimer) clearTimeout(this.resetTimer);
    if (this.updateConfirmTimer) clearTimeout(this.updateConfirmTimer);
    if (this.updatePollTimer) clearTimeout(this.updatePollTimer);
    if (this.verRefreshTimer) clearTimeout(this.verRefreshTimer);
    if (this.togglePollTimer) clearTimeout(this.togglePollTimer);
    if (this.lcdPollTimer) clearTimeout(this.lcdPollTimer);
    this.pollStopped = true;
  },

  methods: {
    qFromLevel(lvl) {
      return ({ 1: "poor", 2: "fair", 3: "good", 4: "excellent" })[lvl] || "none";
    },
    qColor(q) {
      return ({
        poor: "var(--error)", fair: "var(--warning)", good: "var(--info-hover)",
        excellent: "var(--success)", none: "var(--text-hint)"
      })[q];
    },
    plmnName(mcc, mnc) {
      if (!mcc) return "";
      return this.PLMN[String(mcc) + String(mnc)] || (mcc + "-" + mnc);
    },
    // Case/punctuation-insensitive containment: "T-Mobile US" vs "T-Mobile".
    nameOverlap(a, b) {
      var n = function (s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ""); };
      var x = n(a), y = n(b);
      return !!x && !!y && (x.indexOf(y) !== -1 || y.indexOf(x) !== -1);
    },
    regLabel(reg) {
      if (reg === undefined || reg === null) return "—";
      return ({ 0: "No SIM", 5: "Not registered", 6: "Registered" })[reg] || ("Status " + reg);
    },
    freqOf(group, b) {
      var t = (group === "LTE") ? this.freq.B : this.freq.n;
      return t[b];
    },
    prefixOf(group) { return group === "LTE" ? "B" : "n"; },

    // Open the in-page Tracking tab, lazy-loading its chunk on first use.
    openTracking() { this.tab = "tracking"; this.loadTracking(); },
    // Fetch + eval the tracking chunk the same way the SPA's route loader does
    // (axios GET, then `eval` with `module` in scope → the component object).
    // Cached on the instance; a failed load shows a message and can be retried.
    loadTracking() {
      var self = this;
      if (this.trackingComp || this.trackingLoading) return;
      if (typeof window === "undefined" || !window.$axios) return;
      this.trackingLoading = true; this.trackingErr = "";
      window.$axios.get("/views/gl-sdk4-ui-mudimodem-tracking.common.js?_t=" + Date.now())
        .then(function (res) {
          var module = { exports: {} };            // eslint-disable-line no-unused-vars
          var comp = eval(res.data);               // chunk is `module.exports = {...}`
          if (!comp || typeof comp.render !== "function") throw new Error("bad chunk");
          self.trackingComp = comp; self.trackingLoading = false;
        })
        .catch(function (e) {
          self.trackingLoading = false;
          self.trackingErr = (e && (e.message || e.type)) || "could not load the graph";
        });
    },

    // Fetch + eval the AT-console chunk exactly like loadTracking above.
    loadConsole() {
      var self = this;
      if (this.consoleComp || this.consoleLoading) return;
      if (typeof window === "undefined" || !window.$axios) return;
      this.consoleLoading = true; this.consoleErr = "";
      window.$axios.get("/views/gl-sdk4-ui-mudimodem-console.common.js?_t=" + Date.now())
        .then(function (res) {
          var module = { exports: {} };            // eslint-disable-line no-unused-vars
          var comp = eval(res.data);               // chunk is `module.exports = {...}`
          if (!comp || typeof comp.render !== "function") throw new Error("bad chunk");
          self.consoleComp = comp; self.consoleLoading = false;
        })
        .catch(function (e) {
          self.consoleLoading = false;
          self.consoleErr = (e && e.message) || "load failed";
        });
    },

    // Open the in-page Speedtest tab, lazy-loading its chunk on first use.
    openSpeedtest() { this.tab = "speedtest"; this.loadSpeedtest(); },
    loadSpeedtest() {
      var self = this;
      if (this.speedtestComp || this.speedtestLoading) return;
      if (typeof window === "undefined" || !window.$axios) return;
      this.speedtestLoading = true; this.speedtestErr = "";
      window.$axios.get("/views/gl-sdk4-ui-mudimodem-speedtest.common.js?_t=" + Date.now())
        .then(function (res) {
          var module = { exports: {} };            // eslint-disable-line no-unused-vars
          var comp = eval(res.data);
          if (!comp || typeof comp.render !== "function") throw new Error("bad chunk");
          self.speedtestComp = comp; self.speedtestLoading = false;
        })
        .catch(function (e) {
          self.speedtestLoading = false;
          self.speedtestErr = (e && (e.message || e.type)) || "could not load the speed test";
        });
    },

    // Open the in-page Battery tab, lazy-loading its chunk on first use.
    openBattery() { this.tab = "battery"; this.loadBattery(); },
    loadBattery() {
      var self = this;
      if (this.batteryComp || this.batteryLoading) return;
      if (typeof window === "undefined" || !window.$axios) return;
      this.batteryLoading = true; this.batteryErr = "";
      window.$axios.get("/views/gl-sdk4-ui-mudimodem-battery.common.js?_t=" + Date.now())
        .then(function (res) {
          var module = { exports: {} };            // eslint-disable-line no-unused-vars
          var comp = eval(res.data);               // chunk is `module.exports = {...}`
          if (!comp || typeof comp.render !== "function") throw new Error("bad chunk");
          self.batteryComp = comp; self.batteryLoading = false;
        })
        .catch(function (e) {
          self.batteryLoading = false;
          self.batteryErr = (e && (e.message || e.type)) || "could not load the battery view";
        });
    },

    // Fetch the three-layer band model from our backend.
    fetchBands() {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) {
        this.bandsError = "RPC helper unavailable";
        return;
      }
      this.bandsLoading = true;
      this.bandsError = "";
      this.clearResetNote();
      window.$rpcRequest("call", ["sid", "mudimodem", "get_bands", {}], { timeout: 15000 })
        .then(function (res) {
          self.bands = res;
          // Seed each editable selection from the current config; an empty config
          // means "unrestricted", so start from everything the carrier permits.
          self.sel = { sa: self.seedFor("sa"), nsa: self.seedFor("nsa"), LTE: self.seedFor("LTE") };
          self.selMode = (res.meta && res.meta.mode) || "AUTO";
        })
        .catch(function (e) {
          self.bandsError = (e && (e.type || e.message)) || "request failed";
        })
        .then(function () { self.bandsLoading = false; });
    },
    seedFor(group) {
      var cfg = (this.bands.config && this.bands.config[group]) || [];
      var pol = (this.bands.policy && this.bands.policy[group]) || [];
      return (cfg.length ? cfg : pol).slice();
    },

    // Fetch the current cell-lock state (serving cell + any existing lock).
    fetchLock() {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) {
        this.lockError = "RPC helper unavailable"; return;
      }
      this.lockLoading = true; this.lockError = "";
      window.$rpcRequest("call", ["sid", "mudimodem", "get_lock", {}], { timeout: 20000 })
        .then(function (res) { self.lockData = res; })
        .catch(function (e) { self.lockError = (e && (e.type || e.message)) || "request failed"; })
        .then(function () { self.lockLoading = false; });
    },
    scsFor(band) { return this.SCS_DEFAULT[band]; },
    // Build the lock target for the serving cell. SCS: last scan result for
    // this pci+arfcn if we have one, else the band default (flagged assumed).
    pinTarget() {
      var s = this.lockData && this.lockData.serving;
      if (!s || !s.pci || !s.arfcn) return null;
      var isNR = /NR5G/.test(s.rat || "");
      var t = { rat: isNR ? "5g" : "4g", pci: s.pci, freq: s.arfcn,
                band: s.band, label: "current cell PCI " + s.pci };
      if (isNR) {
        var match = (this.scan.towers || []).filter(function (tw) {
          return String(tw.pci) === String(s.pci) && String(tw.freq) === String(s.arfcn);
        })[0];
        if (match && match.scs !== undefined) { t.scs = Number(match.scs); t.scsAssumed = false; }
        else { t.scs = this.scsFor(s.band); t.scsAssumed = true; }
        if (t.scs === undefined) return null;   // unknown band: refuse rather than guess
      }
      return t;
    },
    lockCell(target) {
      var self = this;
      if (this.lockBusy || this.pending || !target) return;
      this.lockBusy = true; this.lockError = "";
      var args = { rat: target.rat, pci: target.pci, freq: target.freq };
      if (target.scs !== undefined) args.scs = target.scs;
      if (target.band !== undefined) args.band = target.band;
      if (target.extra) args.extra = target.extra;
      window.$rpcRequest("call", ["sid", "mudimodem", "set_cell_lock", args], { timeout: 30000 })
        .then(function (res) {
          if (!res || res.error) { self.lockError = (res && res.error) || "lock failed"; return; }
          self.lockConfirm = null;
          self.startCountdown(res.window || 60, res.applied, "cell");
        })
        .catch(function (e) {
          var t = e && (e.type || e.message);
          // A connection drop mid-round-trip is EXPECTED here, not a failure:
          // applying the lock re-registers the modem, which bounces the
          // cellular ifup, which makes GL restart Tailscale (19-tailscale-iface)
          // and flush conntrack - killing this very request even though the
          // lock very likely APPLIED server-side and is now on the 60s revert
          // timer. Auth/param errors mean the lock truly didn't take; anything
          // else (timeout, rpcCancel, network reset) is ambiguous - go verify.
          if (t === "invalidParams" || t === "accessDenied") {
            self.lockError = t || "lock failed";
            return;
          }
          self.verifyLockAfterDrop({ rat: args.rat, pci: args.pci, freq: args.freq });
        })
        .then(function () {
          // verifyLockAfterDrop owns lockBusy while it probes; don't clear it here.
          if (!self.lockVerifying) self.lockBusy = false;
        });
    },
    // set_cell_lock's reply never arrived (the lock bounced our own tunnel).
    // Find out what actually happened: give the tunnel a moment, then re-query
    // get_lock a few times. If a lock is present / a revert is armed, surface
    // an (uncertain) revert panel so a good lock can still be kept; otherwise
    // report a clean no-op. Owns lockBusy/lockVerifying for its lifetime.
    verifyLockAfterDrop(applied) {
      var self = this;
      this.lockVerifying = true;
      this.lockBusy = true;
      this.lockError = "";
      this.pending = { kind: "cell", verifying: true };
      var attempts = 0, MAX = 6;
      var probe = function () {
        attempts += 1;
        window.$rpcRequest("call", ["sid", "mudimodem", "get_lock", {}], { timeout: 15000 })
          .then(function (res) {
            var lk = res && res.lock;
            var locked = (lk && lk.l4g && lk.l4g.locked) || (lk && lk.l5g && lk.l5g.locked);
            var armed = res && res.pending_kind === "cell";
            self.lockData = res;
            if (locked || armed) {
              self.lockConfirm = null;
              self.pending = { kind: "cell", applied: applied, uncertain: true, armed: !!armed };
              self.finishVerify();
            } else if (attempts < MAX) {
              setTimeout(probe, 2500);
            } else {
              self.pending = null;
              self.lockError = "The lock request was cut off by a connection drop and no lock is set - try again.";
              self.finishVerify();
            }
          })
          .catch(function () {
            if (attempts < MAX) { setTimeout(probe, 2500); }
            else {
              self.pending = null;
              self.lockError = "Connection dropped while locking and hasn't recovered yet - refresh once you're back to see the current lock state.";
              self.finishVerify();
            }
          });
      };
      setTimeout(probe, 2500);
    },
    finishVerify() {
      this.lockVerifying = false;
      this.lockBusy = false;
    },
    unlockCell() {
      var self = this;
      if (this.lockBusy || this.pending) return;
      this.lockBusy = true; this.lockError = "";
      window.$rpcRequest("call", ["sid", "mudimodem", "clear_cell_lock", {}], { timeout: 30000 })
        .then(function (res) {
          if (res && res.error) { self.lockError = res.error; return; }
          self.fetchLock();
          self.fetchBands();   // refresh meta.lock so the banner tower badge updates
        })
        .catch(function (e) { self.lockError = (e && (e.type || e.message)) || "unlock failed"; })
        .then(function () { self.lockBusy = false; });
    },

    // Disruptive network scan (GL's scan_cells): takes the modem offline for
    // up to ~10 minutes. Only ever fired after an explicit scanConfirm. Stores
    // towers UNSORTED — renderScanCard sorts a slice at paint time so the raw
    // fetch order is never mutated under us.
    scanCells() {
      var self = this;
      if (this.scan.running || this.pending || this.lockBusy) return;
      this.scanConfirm = false;
      this.scan.running = true; this.scan.error = "";
      window.$rpcRequest("call", ["sid", "mudimodem", "scan_cells", {}], { timeout: 600000 })
        .then(function (res) {
          if (!res || res.error) { self.scan.error = (res && res.error) || "scan failed"; return; }
          self.scan.towers = res.towers || [];   // renderScanCard sorts at paint time
          self.scan.ts = res.ts || Date.now();
        })
        .catch(function (e) { self.scan.error = (e && (e.type || e.message)) || "scan failed"; })
        .then(function () { self.scan.running = false; self.fetchLock(); });
    },
    // Lock target from a scan row: GL's own values verbatim, whole row as extra.
    scanTarget(row) {
      var isNR = /5G/.test(row.network_type || "");
      var t = { rat: isNR ? "5g" : "4g", pci: Number(row.pci), freq: Number(row.freq),
                band: row.band !== undefined ? Number(row.band) : undefined,
                label: "scanned cell PCI " + row.pci, extra: row };
      if (isNR) { t.scs = Number(row.scs); t.scsAssumed = false; }
      return t;
    },

    // ---- SIM tab (Phase 4) ----
    // Refetch on every tab entry: cheap, and the RMW base must be fresh anyway.
    loadSimTab() {
      this.fetchFailover();
      this.fetchSimCfg(1);
      this.fetchSimCfg(2);
    },
    fetchSimCfg(slot) {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) return;
      var card = this.slotCards[slot - 1];
      // No SIM (or stale garbage during a rescan): nothing to fetch or edit.
      if (!card.present || !card.iccid) { this.simCfgErr[slot] = ""; this.simEdit[slot] = null; return; }
      window.$rpcRequest("call", ["sid", "modem", "get_sim_config",
        { slot: slot, bus: this.modem.bus, iccid: card.iccid }], { timeout: 30000 })
        .then(function (cfg) {
          self.simCfg[slot] = cfg;
          self.simEdit[slot] = {
            apn: cfg.apn || "", auth: cfg.auth || "NONE",
            username: cfg.username || "", password: cfg.password || "",
            ip_type: Number(cfg.ip_type || 0), roaming: !!cfg.roaming
          };
          self.simCfgErr[slot] = "";
        })
        .catch(function (e) {
          self.simCfgErr[slot] = (e && (e.type || e.message)) || "request failed";
        });
    },
    // RMW guard — the ONLY way a set_sim_config payload may be built. The same
    // object carries the band config (band_enable/band_filter_mode/band_list);
    // merging into a fresh read is what keeps the n71 lock unclobberable.
    mergeSimConfig(fresh, edits) {
      var out = {};
      for (var k in fresh) out[k] = fresh[k];
      out.apn = edits.apn;
      out.auth = edits.auth;
      out.username = edits.username;
      out.password = edits.password;
      out.ip_type = Number(edits.ip_type);
      out.roaming = !!edits.roaming;
      // GL coerces these to Number on its own writes; mirror it.
      if (out.ttl !== undefined) out.ttl = Number(out.ttl || 0);
      if (out.hl !== undefined) out.hl = Number(out.hl || 0);
      if (out.mtu !== undefined) out.mtu = Number(out.mtu || 0);
      return out;
    },
    fetchFailover() {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) return;
      window.$rpcRequest("call", ["sid", "modem", "get_slot_failover_config",
        { bus: this.modem.bus }], { timeout: 30000 })
        .then(function (cfg) {
          self.failover = cfg;
          self.failoverEdit = {
            enable_switch: !!cfg.enable_switch,
            slot_priority: (cfg.slot_priority || [1, 2]).slice(),
            enable_timing: !!cfg.enable_timing,
            hour: cfg.hour != null ? String(cfg.hour) : "00",
            min: cfg.min != null ? String(cfg.min) : "00"
          };
          self.failoverErr = "";
        })
        .catch(function (e) {
          self.failoverErr = (e && (e.type || e.message)) || "request failed";
        });
    },
    // ---- Config tab (Phase 5) ----
    modemName() {
      return (this.modem && this.modem.name) || "";   // this.modem already exists (computed)
    },
    fetchDeviceInfo() {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) return Promise.resolve();
      return window.$rpcRequest("call", ["sid", "mudimodem", "device_info", {}], { timeout: 8000 })
        .then(function (r) {
          self.deviceInfo = { model: (r && r.model) || "", cpu: (r && r.cpu) || "" };
        })
        .catch(function () { /* fail-silent: next tab-open retries via the !deviceInfo watcher */ });
    },
    // Fail-silent by contract: a failed version check shows the installed version
    // alone, never an error. That contract needs the SILENT transport — through
    // $rpcRequest the interceptor pops GL's global banner before our .catch runs,
    // which is exactly the noise this method promises not to make. It matters
    // most in refreshVersionAfterUpdate, which reads while nginx may still be
    // restarting. A failed read keeps whatever we already had.
    checkAppVersion() {
      var self = this;
      return this.rpcSilent("app_version", {}, 12000)
        .then(function (r) { if (r) self.appVer = r; });
    },
    // After a successful self-update the box's /etc/mudimodem/version.json holds
    // the NEW version, but this card is still showing the one we just replaced.
    // Re-read it so the screen states what is actually installed.
    //
    // The install restarts nginx, so the first read can fail outright or race
    // the file swap and return the old number — retry a few times until it
    // matches the version we installed (or we run out of tries; a stale number
    // beats a spinner that never settles).
    refreshVersionAfterUpdate(target, tries) {
      var self = this;
      if (this.pollStopped) return;
      this.checkAppVersion().then(function () {
        if (self.pollStopped) return;
        var inst = (self.appVer && self.appVer.installed) || "";
        if (tries > 1 && target && inst !== target) {
          if (self.verRefreshTimer) clearTimeout(self.verRefreshTimer);
          self.verRefreshTimer = setTimeout(function () {
            self.refreshVersionAfterUpdate(target, tries - 1);
          }, 2500);
        }
      });
    },
    reloadPage() {
      if (typeof window !== "undefined" && window.location && window.location.reload) {
        window.location.reload();
      }
    },
    clearLcdPoll() {
      if (this.lcdPollTimer) { clearTimeout(this.lcdPollTimer); this.lcdPollTimer = null; }
      this.lcdPollTarget = null;
      this.lcdPollAttempts = 0;
      this.lcdPollSeq++;
    },
    syncLcdSnapshot(r, forceBrightness) {
      if (!r || typeof r.available !== "boolean") return;
      this.lcdStateRev++;
      var wasNull = !this.lcd;
      this.lcd = r;
      if (typeof r.brightness === "number" && (forceBrightness || wasNull || !this.lcdBrightnessDirty)) {
        this.lcdBrightnessDraft = r.brightness;
        if (forceBrightness) this.lcdBrightnessDirty = false;
      }
      if (this.lcdPollTarget !== null && r.running === this.lcdPollTarget) {
        this.clearLcdPoll();
      }
    },
    fetchLcd() {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) return Promise.resolve();
      if (this.lcdBusy) return Promise.resolve();
      var fetchSeq = ++this.lcdFetchSeq;
      var revAtStart = this.lcdStateRev;
      var setSeqAtStart = this.lcdSetSeq;
      return window.$rpcRequest("call", ["sid", "mudimodem", "get_lcd", {}], { timeout: 8000 })
        .then(function (r) {
          // Drop stale read if any newer read, set_lcd, or converged poll updated state.
          if (fetchSeq !== self.lcdFetchSeq || setSeqAtStart !== self.lcdSetSeq ||
              revAtStart !== self.lcdStateRev || self.lcdBusy) return;
          if (r && typeof r.available === "boolean") self.syncLcdSnapshot(r, false);
          else self.lcd = r || null;
          self.lcdErr = (r && r.error) || "";
        })
        .catch(function (e) {
          if (fetchSeq !== self.lcdFetchSeq || setSeqAtStart !== self.lcdSetSeq ||
              revAtStart !== self.lcdStateRev || self.lcdBusy) return;
          self.lcdErr = (e && (e.message || e.type)) || "request failed";
        });
    },
    applyLcd(patch) {
      var self = this;
      if (this.lcdBusy || typeof window === "undefined" || !window.$rpcRequest) return;
      var p = patch || {};
      var setSeq = ++this.lcdSetSeq;
      var wantRunning = (typeof p.enabled === "boolean") ? p.enabled : null;
      var isBrightness = (typeof p.brightness === "number");
      if (wantRunning !== null) this.clearLcdPoll();
      this.lcdBusy = true;
      this.lcdErr = "";
      return window.$rpcRequest("call", ["sid", "mudimodem", "set_lcd", p], { timeout: 15000 })
        .then(function (r) {
          self.lcdBusy = false;
          if (setSeq !== self.lcdSetSeq) return;
          if (r && typeof r.available === "boolean") {
            self.syncLcdSnapshot(r, isBrightness);
          }
          self.lcdErr = (r && r.error) || "";
          if (wantRunning !== null) {
            if (r && r.available !== false && !r.error && r.running !== wantRunning) {
              self.lcdPollTarget = wantRunning;
              self.lcdPollAttempts = 0;
              self.pollLcdStatus(++self.lcdPollSeq);
            } else {
              self.clearLcdPoll();
            }
          }
        })
        .catch(function (e) {
          self.lcdBusy = false;
          if (setSeq !== self.lcdSetSeq) return;
          if (wantRunning !== null) self.clearLcdPoll();
          self.lcdErr = (e && (e.message || e.type)) || "request failed";
        });
    },
    pollLcdStatus(pollSeq) {
      var self = this;
      if (this.lcdPollTimer) clearTimeout(this.lcdPollTimer);
      this.lcdPollTimer = setTimeout(function () {
        self.lcdPollTimer = null;
        if (self.pollStopped || pollSeq !== self.lcdPollSeq || self.lcdPollTarget === null) return;
        if (self.lcdBusy) {
          if (self.lcdPollAttempts < 10) self.pollLcdStatus(pollSeq);
          return;
        }
        var setSeqAtStart = self.lcdSetSeq;
        var revAtStart = self.lcdStateRev;
        self.lcdPollAttempts++;
        self.rpcSilent("get_lcd", {}, 8000).then(function (r) {
          if (self.pollStopped || pollSeq !== self.lcdPollSeq || self.lcdPollTarget === null) return;
          if (setSeqAtStart === self.lcdSetSeq && revAtStart === self.lcdStateRev &&
              !self.lcdBusy && r && typeof r.available === "boolean") {
            self.syncLcdSnapshot(r, false);
            if (self.lcdPollTarget === null) return;     // converged inside syncLcdSnapshot
          }
          if (self.lcdPollAttempts < 10) {
            self.pollLcdStatus(pollSeq);
          } else {
            self.clearLcdPoll();
          }
        });
      }, 1000);
    },
    // History eMMC backup: live charts still read tmpfs; collectd periodically
    // appends new samples to /etc/mudimodem/history/ when this is on.
    fetchHistoryPersist() {
      var self = this;
      if (typeof window === "undefined" || !window.$rpcRequest) return Promise.resolve();
      return window.$rpcRequest("call", ["sid", "mudimodem", "get_history_persist", {}], { timeout: 8000 })
        .then(function (r) {
          self.histPersist = r || null;
          self.histPersistErr = (r && r.error) || "";
        })
        .catch(function (e) {
          self.histPersistErr = (e && (e.message || e.type)) || "request failed";
        });
    },
    applyHistoryPersist(enabled) {
      var self = this;
      if (this.histPersistBusy || typeof window === "undefined" || !window.$rpcRequest) return;
      this.histPersistBusy = true;
      this.histPersistErr = "";
      return window.$rpcRequest("call",
        ["sid", "mudimodem", "set_history_persist", { enabled: !!enabled }], { timeout: 10000 })
        .then(function (r) {
          self.histPersistBusy = false;
          if (r && typeof r.enabled === "boolean") self.histPersist = r;
          self.histPersistErr = (r && r.error) || "";
        })
        .catch(function (e) {
          self.histPersistBusy = false;
          self.histPersistErr = (e && (e.message || e.type)) || "request failed";
        });
    },
    // ---- Custom toggles ----
    // Background reads go through rpcSilent (no GL banner on a failed poll);
    // set_toggle is a user click, so it uses $rpcRequest like self_update.
    fetchToggles() {
      var self = this;
      this.toggleFetching = true;
      return this.rpcSilent("get_toggles", {}, 20000).then(function (r) {
        self.toggleFetching = false;
        if (r) self.toggles = r;
        return r;
      });
    },
    // Rides on the strip poll's timer (no timer of its own): while the Config
    // tab shows the card and some entry has a detail line, refresh it every
    // TOGGLE_TICK_EVERY ticks so the line stays current. A file without detail
    // is never re-polled (get_toggles runs every status command inline).
    // Skipped while a switch is pending (pollToggles already runs) or a fetch
    // is still in flight.
    toggleTick() {
      if (this.tab !== "config" || !this.toggles || !this.toggles.configured) return;
      var list = this.toggles.toggles || [];
      if (!list.some(function (t) { return t && t.has_detail === true; })) return;
      if (this.toggleFetching || this.anyTogglePending()) return;
      this.toggleTicks++;
      if (this.toggleTicks < this.TOGGLE_TICK_EVERY) return;
      this.toggleTicks = 0;
      this.fetchToggles();
    },
    // A switch we started is resolved once the helper is no longer busy AND
    // has written a result (set_toggle deletes the old one before launching).
    // Not busy and no result is normal for a poll or two (the helper has not
    // taken its lock yet). After TOGGLE_IDLE_GRACE such polls the helper died
    // on the way in and will never write one — stop, instead of waiting out
    // TOGGLE_POLL_MAX.
    toggleResolved(id) {
      var list = (this.toggles && this.toggles.toggles) || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i].id !== id) continue;
        var t = list[i];
        if (t.busy) { this.toggleIdlePolls[id] = 0; return false; }
        if (t.last) return true;
        var n = (this.toggleIdlePolls[id] || 0) + 1;
        this.toggleIdlePolls[id] = n;
        if (n >= (this.TOGGLE_IDLE_GRACE || 3)) {
          this.toggleErr = "The toggle helper stopped without a result. Check toggles.json on the router.";
          return true;
        }
        return false;
      }
      return true;   // entry vanished (file edited): nothing left to wait for
    },
    anyTogglePending() {
      for (var k in this.togglePending) {
        if (Object.prototype.hasOwnProperty.call(this.togglePending, k) && this.togglePending[k]) return true;
      }
      return false;
    },
    pollToggles() {
      var self = this;
      if (this.togglePollTimer) clearTimeout(this.togglePollTimer);
      this.togglePollTimer = setTimeout(function () {
        if (self.pollStopped) return;
        self.togglePolls++;
        self.fetchToggles().then(function (r) {
          if (self.pollStopped) return;
          // A missed poll is not "the helper died". Don't burn the grace window.
          if (!r) {
            if (self.togglePolls >= self.TOGGLE_POLL_MAX) {
              self.togglePending = {};
              self.toggleErr = "No result from the toggle helper - reload the page to see the current state.";
              return;
            }
            self.pollToggles();
            return;
          }
          var pending = {};
          for (var id in self.togglePending) {
            if (Object.prototype.hasOwnProperty.call(self.togglePending, id) &&
                self.togglePending[id] && !self.toggleResolved(id)) pending[id] = true;
          }
          self.togglePending = pending;
          if (!self.anyTogglePending()) return;
          if (self.togglePolls >= self.TOGGLE_POLL_MAX) {
            self.togglePending = {};
            self.toggleErr = "No result from the toggle helper - reload the page to see the current state.";
            return;
          }
          self.pollToggles();
        });
      }, 2000);
    },
    setToggle(id, state) {
      var self = this;
      if (this.togglePending[id] || typeof window === "undefined" || !window.$rpcRequest) return Promise.resolve();
      this.toggleErr = "";
      this.toggleIdlePolls[id] = 0;
      var p = {}; for (var k in this.togglePending) p[k] = this.togglePending[k];
      p[id] = true;
      this.togglePending = p;
      return window.$rpcRequest("call", ["sid", "mudimodem", "set_toggle", { id: id, state: state }], { timeout: 10000 })
        .then(function (r) {
          if (!r || !r.ok) {
            var q = {}; for (var k2 in self.togglePending) if (k2 !== id) q[k2] = self.togglePending[k2];
            self.togglePending = q;
            self.toggleErr = (r && r.error) || "could not start the toggle";
            return;
          }
          self.togglePolls = 0;
          self.pollToggles();
        })
        .catch(function (e) {
          var q = {}; for (var k3 in self.togglePending) if (k3 !== id) q[k3] = self.togglePending[k3];
          self.togglePending = q;
          self.toggleErr = (e && (e.message || e.type)) || "request failed";
        });
    },
    // Card for the Config tab. Hidden while loading and when no toggles.json
    // exists (the feature is opt-in); a broken file shows its error instead.
    renderToggles(h) {
      var self = this;
      var tg = this.toggles;
      if (!tg || (!tg.configured && !tg.error)) return null;
      var kids = [h("div", { staticClass: "mm-card-h" }, "Custom toggles")];
      if (tg.error) {
        kids.push(h("div", { staticClass: "mm-note mm-warn" }, tg.error));
        kids.push(h("div", { staticClass: "mm-note" },
          "Fix the file on the router; the switches stay hidden until it is valid."));
        return h("div", { staticClass: "mm-card" }, kids);
      }
      var list = tg.toggles || [];
      if (!list.length) {
        kids.push(h("div", { staticClass: "mm-note" }, "toggles.json has no entries."));
      }
      var rows = [];
      // The detail column exists only while some row has a line to show, so a
      // file without "detail" keeps the plain name | state | button layout.
      var detailOf = function (t) {
        var pending = !!self.togglePending[t.id] || !!t.busy;
        return (!pending && t.state === "on" && typeof t.detail === "string" && t.detail) ? t.detail : "";
      };
      var anyDetail = list.some(function (t) { return detailOf(t) !== ""; });
      list.forEach(function (t) {
        var pending = !!self.togglePending[t.id] || !!t.busy;
        var label = pending ? "Switching..." :
          (t.state === "on" ? "On" : t.state === "off" ? "Off" : "Unknown");
        var badge = "mm-badge" + (pending ? " b-warn" : t.state === "on" ? " b-sel" : " b-off");
        var target = t.state === "on" ? "off" : "on";
        var btnText = t.state === "on" ? "Turn off" : "Turn on";
        rows.push(h("span", { key: "tg-k-" + t.id, staticClass: "mm-k" }, t.name || t.id));
        rows.push(h("span", { key: "tg-b-" + t.id }, [h("span", { staticClass: badge }, label)]));
        if (anyDetail) rows.push(h("span", { key: "tg-d-" + t.id, staticClass: "mm-tg-d" }, detailOf(t)));
        rows.push(h("span", { key: "tg-a-" + t.id }, [
          h("button", {
            staticClass: "mm-btn primary",
            attrs: { disabled: pending },
            on: { click: function () { self.setToggle(t.id, target); } }
          }, btnText)
        ]));
        var last = t.last;
        if (!pending && last && last.ok === false) {
          rows.push(h("div", { key: "tg-e-" + t.id, staticClass: "mm-note mm-warn mm-tg-full" },
            "Last " + (last.action || "run") + " failed" +
            (last.timed_out ? " (timed out)" : (last.rc != null ? " (exit " + last.rc + ")" : "")) +
            (last.output ? ": " + last.output : "")));
        }
      });
      if (rows.length) kids.push(h("div", { staticClass: "mm-tg" + (anyDetail ? " mm-tg4" : "") }, rows));
      if (this.toggleErr) kids.push(h("div", { staticClass: "mm-note mm-warn" }, this.toggleErr));
      kids.push(h("div", { staticClass: "mm-note" },
        "Defined in /etc/mudimodem/toggles.json on the router. Commands cannot be changed here."));
      return h("div", { staticClass: "mm-card" }, kids);
    },
    fmtHistSize(bytes) {
      var n = Number(bytes) || 0;
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
      return (n / (1024 * 1024)).toFixed(2) + " MiB";
    },
    armUpdate() {
      var self = this;
      if (this.updateConfirm || this.updating || this.updateDone) return;
      this.updateConfirm = true;
      if (this.updateConfirmTimer) clearTimeout(this.updateConfirmTimer);
      this.updateConfirmTimer = setTimeout(function () { self.updateConfirm = false; }, 5000);
    },
    confirmUpdate() {
      var self = this;
      this.updateConfirm = false;
      if (this.updateConfirmTimer) { clearTimeout(this.updateConfirmTimer); this.updateConfirmTimer = null; }
      if (this.updating || this.updateDone) return Promise.resolve();
      if (typeof window === "undefined" || !window.$rpcRequest) return Promise.resolve();
      // The offer disappears from here on; the target version moves into the
      // status line so it stays visible without an actionable link beside it.
      var target = (this.appVer && this.appVer.latest) || "";
      this.updating = true;
      this.updateMsg = "Updating" + (target ? " to v" + target : "") + "…";
      this.pollStopped = false; this.pollAttempts = 0;   // fresh run — a prior update may have stopped/capped it
      return window.$rpcRequest("call", ["sid", "mudimodem", "self_update", {}], { timeout: 12000 })
        .then(function () { self.pollUpdate(); })
        .catch(function (e) {
          self.updating = false;
          self.updateMsg = "Couldn't start update: " + ((e && (e.message || e.type)) || "error");
        });
    },
    // Polls update_status every 3s until a terminal result, a give-up cap
    // (POLL_MAX attempts), or the component tears down. `pollStopped` is the
    // teardown guard: `updatePollTimer` only ever holds the id of the NEXT
    // scheduled timer, so once a timer fires and its RPC is in flight, a plain
    // clearTimeout in beforeDestroy can no longer cancel anything — the async
    // continuation below is what must notice and stop rescheduling.
    pollUpdate() {
      var self = this;
      if (this.updatePollTimer) clearTimeout(this.updatePollTimer);
      this.updatePollTimer = setTimeout(function () {
        if (self.pollStopped) return;   // torn down while this timer was pending
        self.pollAttempts++;
        // ⚠️ SILENT transport, not $rpcRequest. The install restarts nginx about
        // 6s into a ~9s update, so a poll landing in that window is guaranteed to
        // fail — and $rpcRequest's interceptor raises GL's global timeout banner
        // before our .catch can suppress it. That banner was the whole bug: the
        // update succeeded, the retry a few seconds later saw ok, and the user
        // still got a scary timeout. Failure now returns null and just retries.
        self.rpcSilent("update_status", {}, 8000)
          .then(function (s) {
            if (self.pollStopped) return;   // torn down while the request was in flight
            if (s && s.result) {
              self.updating = false;
              if (s.result.ok) {
                var v = (self.appVer && self.appVer.latest) || "";
                self.updateDone = true;   // spent: this page can't offer it again
                self.updateMsg = "Updated" + (v ? " to v" + v : "") +
                  ". The page is still running the old interface —";
                self.refreshVersionAfterUpdate(v, 4);
              } else {
                self.updateMsg = "Update failed: " + (s.result.error || "unknown") +
                  " — see /var/log/mudimodem-update.log";
              }
            } else if (self.pollAttempts >= self.POLL_MAX) {
              self.updating = false;
              self.updateMsg = "Update is taking longer than expected — check /var/log/mudimodem-update.log, then reload the page.";
            } else {
              self.pollUpdate();   // still running (or nginx mid-restart) — keep polling
            }
          })
          .catch(function () {
            if (self.pollStopped) return;   // torn down while the request was in flight
            if (self.pollAttempts >= self.POLL_MAX) {
              self.updating = false;
              self.updateMsg = "Update is taking longer than expected — check /var/log/mudimodem-update.log, then reload the page.";
            } else {
              self.pollUpdate();   // nginx restart drops a request; retry
            }
          });
      }, 3000);
    },
    renderConfig(h) {
      var self = this;
      var row = function (label, value) {
        return h("div", { staticClass: "mm-kv" }, [
          h("span", { staticClass: "mm-k" }, label),
          h("span", { staticClass: "mm-v" }, value || "—")
        ]);
      };

      // --- Device card ---
      var di = this.deviceInfo || {};
      var device = h("div", { staticClass: "mm-card" }, [
        h("div", { staticClass: "mm-card-h" }, "Device"),
        row("Model", di.model),
        row("CPU", di.cpu),
        row("Modem", this.modemName())
      ]);

      // --- MudiModem / version card ---
      var av = this.appVer || {};
      var installed = av.installed || "unknown";
      var verNodes = [h("span", {}, "MudiModem "
        + (installed === "unknown" ? "(version unknown)" : "v" + installed))];
      // The offer shows only while it is actionable: not mid-update (the click
      // would do nothing, and the status line already says what's happening),
      // and not after a successful one (this page is still running the OLD
      // chunk, so its "available" flag is stale until reload).
      if (av.checked && av.update_available && av.latest && !this.updating && !this.updateDone) {
        verNodes.push(h("span", { staticClass: "mm-upd" }, [
          " (v" + av.latest + " available — ",
          this.updateConfirm
            ? h("a", { staticClass: "mm-link mm-warn", attrs: { href: "#" },
                on: { click: function (e) { if (e.preventDefault) e.preventDefault(); self.confirmUpdate(); } } },
                "click to confirm — briefly restarts the admin panel")
            : h("a", { staticClass: "mm-link", attrs: { href: "#" },
                on: { click: function (e) { if (e.preventDefault) e.preventDefault(); self.armUpdate(); } } },
                "Update now"),
          ")"
        ]));
      }
      var verLine = h("div", { staticClass: "mm-kv" }, verNodes);

      var cardKids = [h("div", { staticClass: "mm-card-h" }, "MudiModem"), verLine];
      if (this.updateMsg) {
        // On success the version line above already shows the newly installed
        // version; what's left is swapping THIS page for the new chunk, so the
        // note carries the reload as an action rather than an instruction.
        cardKids.push(h("div", { staticClass: "mm-note" }, this.updateDone
          ? [this.updateMsg + " ",
             h("a", { staticClass: "mm-link", attrs: { href: "#" },
               on: { click: function (e) { if (e.preventDefault) e.preventDefault(); self.reloadPage(); } } },
               "reload now")]
          : this.updateMsg));
      }
      var app = h("div", { staticClass: "mm-card" }, cardKids);

      // --- History persistence (eMMC backup, approach #2) ---
      var hp = this.histPersist;
      var histKids = [h("div", { staticClass: "mm-card-h" }, "History across reboots")];
      if (!hp) {
        histKids.push(h("div", { staticClass: "mm-note" },
          this.histPersistErr || "Loading…"));
      } else {
        histKids.push(h("div", { staticClass: "mm-kv" }, [
          h("label", { staticClass: "mm-k" }, [
            h("input", {
              attrs: { type: "checkbox", disabled: !!self.histPersistBusy },
              domProps: { checked: !!hp.enabled },
              on: { change: function (e) {
                self.applyHistoryPersist(!!(e.target && e.target.checked));
              } }
            }),
            " Keep signal & battery history across reboots"
          ])
        ]));
        histKids.push(h("div", { staticClass: "mm-note" },
          "Live charts still use RAM. When this is on, the collector appends new "
          + "samples to eMMC about every "
          + ((hp.flush_interval_s && Math.round(hp.flush_interval_s / 60)) || 10)
          + " minutes (~6 MiB for a full day of signal + battery). Off by default."));
        if (hp.enabled || (hp.size_bytes && hp.size_bytes > 0)) {
          histKids.push(row("Backup size", self.fmtHistSize(hp.size_bytes)));
        }
        if (this.histPersistErr) {
          histKids.push(h("div", { staticClass: "mm-note" }, this.histPersistErr));
        }
      }
      var hist = h("div", { staticClass: "mm-card" }, histKids);

      var toggles = this.renderToggles(h);
      return h("div", {}, toggles ? [device, app, hist, toggles] : [device, app, hist]);
    },
    renderLcd(h) {
      var self = this;
      var row = function (label, value) {
        return h("div", { staticClass: "mm-kv" }, [
          h("span", { staticClass: "mm-k" }, label),
          h("span", { staticClass: "mm-v" }, value || "—")
        ]);
      };
      var lc = this.lcd;
      var kids = [h("div", { staticClass: "mm-card-h" }, "LCD Display (front panel)")];
      if (!lc) {
        kids.push(h("div", { staticClass: "mm-note" }, this.lcdErr || "Loading…"));
      } else if (lc.available === false) {
        kids.push(h("div", { staticClass: "mm-note" }, "Front panel not available on this device."));
        if (this.lcdErr) kids.push(h("div", { staticClass: "mm-note" }, this.lcdErr));
      } else {
        kids.push(h("div", { staticClass: "mm-kv" }, [
          h("label", { staticClass: "mm-k" }, [
            h("input", {
              attrs: { type: "checkbox", disabled: !!self.lcdBusy },
              domProps: { checked: !!lc.enabled },
              on: { change: function (e) {
                self.applyLcd({ enabled: !!(e.target && e.target.checked) });
              } }
            }),
            " Show status on the front LCD"
          ])
        ]));
        kids.push(h("div", { staticClass: "mm-kv" }, [
          h("span", { staticClass: "mm-k" }, "Brightness"),
          h("span", { staticClass: "mm-v" }, [
            h("input", {
              attrs: { type: "number", min: 20, max: 120, step: 1,
                       disabled: !lc.enabled || !!self.lcdBusy },
              domProps: { value: self.lcdBrightnessDraft },
              on: {
                input: function (e) {
                  self.lcdBrightnessDraft = Number(e.target && e.target.value);
                  self.lcdBrightnessDirty = true;
                },
                change: function () { self.applyLcd({ brightness: self.lcdBrightnessDraft }); }
              }
            })
          ])
        ]));
        var TO = [["30", "30s"], ["60", "1m"], ["300", "5m"], ["600", "10m"],
                  ["1200", "20m"], ["3600", "60m"], ["0", "Never"]];
        kids.push(h("div", { staticClass: "mm-kv" }, [
          h("span", { staticClass: "mm-k" }, "Screen timeout"),
          h("span", { staticClass: "mm-v" }, [
            h("select", {
              attrs: { disabled: !lc.enabled || !!self.lcdBusy },
              on: { change: function (e) { self.applyLcd({ screen_timeout: Number(e.target.value) }); } }
            }, TO.map(function (o) {
              return h("option",
                { attrs: { value: o[0], selected: String(lc.screen_timeout) === o[0] } }, o[1]);
            }))
          ])
        ]));
        kids.push(h("div", { staticClass: "mm-kv" }, [
          h("label", { staticClass: "mm-k" }, [
            h("input", {
              attrs: { type: "checkbox", disabled: !lc.enabled || !!self.lcdBusy },
              domProps: { checked: lc.stay_awake_charging !== false },
              on: { change: function (e) {
                self.applyLcd({ stay_awake_charging: !!(e.target && e.target.checked) });
              } }
            }),
            " Stay awake while charging"
          ])
        ]));
        kids.push(h("div", { staticClass: "mm-note" },
          "While the router is charging, this keeps the panel on and overrides Screen timeout."));
        if (lc.single_page === false) {
          var PG = [["0", "Signal"], ["1", "WiFi"], ["2", "System"], ["3", "Ethernet"]];
          kids.push(h("div", { staticClass: "mm-kv" }, [
            h("span", { staticClass: "mm-k" }, "Default page"),
            h("span", { staticClass: "mm-v" }, [
              h("select", {
                attrs: { disabled: !lc.enabled || !!self.lcdBusy },
                on: { change: function (e) { self.applyLcd({ default_page: Number(e.target.value) }); } }
              }, PG.map(function (o) {
                return h("option",
                  { attrs: { value: o[0], selected: String(lc.default_page) === o[0] } }, o[1]);
              }))
            ])
          ]));
        } else {
          kids.push(h("div", { staticClass: "mm-note" },
            "The front panel currently shows only the Signal page, so Default page has no effect."));
        }
        var stText = self.lcdPollTarget === true ? "Starting…"
          : (self.lcdPollTarget === false ? "Stopping…"
            : (lc.running ? "Running" : "Stopped"));
        kids.push(row("Status", stText));
        kids.push(h("div", { staticClass: "mm-note", style: { fontWeight: "700", color: "#000" } },
          "Enabling takes over the front panel from GL's stock screen. Long-press the panel (~1.6s) to toggle back and forth. GL screen needs to be loaded from scratch, will take a couple of seconds to appear."));
        if (this.lcdErr) kids.push(h("div", { staticClass: "mm-note" }, this.lcdErr));
      }
      return h("div", {}, [h("div", { staticClass: "mm-card" }, kids)]);
    },
    askSwitch(slot) { this.switchConfirm = slot; this.switchErr = ""; },
    clearSwitchState() {
      this.switchTarget = 0;
      if (this.switchTimer) { clearTimeout(this.switchTimer); this.switchTimer = null; }
    },
    // GL's own UI switches slots by applying the failover config with
    // current_sim set — QUIMSLOT does not exist on this modem (GL-layer only).
    doSwitch(slot) {
      var self = this;
      if (this.switchTarget || typeof window === "undefined" || !window.$rpcRequest) return;
      this.switchConfirm = 0;
      this.switchErr = "";
      this.switchTarget = slot;
      window.$rpcRequest("call", ["sid", "modem", "get_slot_failover_config",
        { bus: this.modem.bus }], { timeout: 30000 })
        .then(function (cfg) {
          var payload = {};
          for (var k in cfg) payload[k] = cfg[k];        // esim2_enable, slot_type… intact
          payload.bus = self.modem.bus;
          payload.current_sim = slot;
          // GL's invariant: with auto-switch on, current_sim == slot_priority[0].
          if (payload.enable_switch) payload.slot_priority = [slot, slot === 1 ? 2 : 1];
          return window.$rpcRequest("call", ["sid", "modem", "set_slot_failover_config",
            payload], { timeout: 30000 });
        })
        .then(function () { self.armSwitchFallback(); })
        .catch(function (e) {
          // The data link drops mid-switch; a timeout here means "in progress",
          // not "failed" — keep waiting for the websocket to confirm.
          if (e && e.type === "timeout") { self.armSwitchFallback(); return; }
          self.clearSwitchState();
          self.switchErr = (e && (e.type || e.message)) || "request failed";
        });
    },
    armSwitchFallback() {
      var self = this;
      if (this.switchTimer) clearTimeout(this.switchTimer);
      // If the websocket never confirms (switch failed silently), stop showing
      // "Switching…" after 90 s and let the cards tell the truth again.
      this.switchTimer = setTimeout(function () { self.clearSwitchState(); }, 90000);
    },
    AUTHS() { return ["NONE", "PAP", "CHAP", "PAP/CHAP"]; },
    simDirty(slot) {
      var cfg = this.simCfg[slot], ed = this.simEdit[slot];
      if (!cfg || !ed) return false;
      return ed.apn !== (cfg.apn || "") || ed.auth !== (cfg.auth || "NONE") ||
        ed.username !== (cfg.username || "") || ed.password !== (cfg.password || "") ||
        Number(ed.ip_type) !== Number(cfg.ip_type || 0) || !!ed.roaming !== !!cfg.roaming;
    },
    applySim(slot) {
      var self = this;
      if (this.simApplying || typeof window === "undefined" || !window.$rpcRequest) return;
      var card = this.slotCards[slot - 1];
      if (!card.iccid || !this.simEdit[slot]) return;
      this.simApplying = slot;
      this.simApplyErr[slot] = "";
      // Fresh read immediately before the write, so every passthrough field
      // (band config included) is current — never write from a stale base.
      window.$rpcRequest("call", ["sid", "modem", "get_sim_config",
        { slot: slot, bus: this.modem.bus, iccid: card.iccid }], { timeout: 30000 })
        .then(function (fresh) {
          self.simCfg[slot] = fresh;
          var payload = self.mergeSimConfig(fresh, self.simEdit[slot]);
          payload.slot = slot;
          payload.bus = self.modem.bus;
          payload.iccid = card.iccid;
          return window.$rpcRequest("call", ["sid", "modem", "set_sim_config", payload],
            { timeout: 30000 });
        })
        .then(function () {
          self.simApplying = 0;
          self.fetchSimCfg(slot);   // re-seed edits from what actually stuck
        })
        .catch(function (e) {
          self.simApplying = 0;
          self.simApplyErr[slot] = (e && (e.type || e.message)) || "request failed";
        });
    },
    applyFailover(confirmed) {
      var self = this;
      if (this.failoverApplying || !this.failoverEdit ||
          typeof window === "undefined" || !window.$rpcRequest) return;
      var ed = this.failoverEdit;
      var base = this.failover || {};
      var payload = {};
      for (var k in base) payload[k] = base[k];          // esim2_enable, slot_type… intact
      payload.bus = this.modem.bus;
      payload.enable_switch = !!ed.enable_switch;
      payload.slot_priority = ed.slot_priority.slice();
      payload.enable_timing = !!ed.enable_timing;
      payload.hour = String(ed.hour);
      payload.min = String(ed.min);
      // GL's invariant: with auto-switch on, the preferred slot IS the current one.
      if (payload.enable_switch) payload.current_sim = payload.slot_priority[0];
      // If this apply would change the selected slot, it's a switch — same
      // consequence, same confirmation, no back door.
      var wouldSwitch = payload.current_sim &&
        String(payload.current_sim) !== String(this.activeSlot);
      if (wouldSwitch && !confirmed) { this.failoverConfirm = true; return; }
      this.failoverConfirm = false;
      this.failoverApplying = true;
      this.failoverErr = "";
      if (wouldSwitch) this.switchTarget = Number(payload.current_sim);
      window.$rpcRequest("call", ["sid", "modem", "set_slot_failover_config", payload],
        { timeout: 30000 })
        .then(function () {
          self.failoverApplying = false;
          if (wouldSwitch) self.armSwitchFallback(); else self.fetchFailover();
        })
        .catch(function (e) {
          self.failoverApplying = false;
          if (wouldSwitch && e && e.type === "timeout") { self.armSwitchFallback(); return; }
          if (wouldSwitch) self.clearSwitchState();
          self.failoverErr = (e && (e.type || e.message)) || "request failed";
        });
    },
    renderFailoverCard(h) {
      var self = this, ed = this.failoverEdit;
      var kids = [h("span", { staticClass: "mm-sect" }, "Failover")];
      if (!ed) {
        kids.push(h("div", { staticClass: "mm-hint" },
          this.failoverErr ? "Couldn't load failover config: " + this.failoverErr
            : "Loading failover config…"));
        return h("div", { staticClass: "mm-card", staticStyle: { marginTop: "11px" } }, kids);
      }
      var frow = function (label, ctl) {
        return h("div", { staticClass: "mm-frow" }, [h("span", { staticClass: "k" }, label), ctl]);
      };
      kids.push(frow("Auto failover", h("button", {
        staticClass: "mm-apnchip" + (ed.enable_switch ? " on" : ""),
        attrs: { "aria-pressed": String(!!ed.enable_switch) },
        on: { click: function () { ed.enable_switch = !ed.enable_switch; } }
      }, ed.enable_switch ? "On" : "Off")));
      var names = this.slotCards.map(function (c) {
        return "Slot " + c.slot + (c.carrier ? " · " + c.carrier : "");
      });
      kids.push(frow("Preferred order", h("button", {
        staticClass: "mm-apnchip",
        attrs: { title: "Swap priority" },
        on: { click: function () { ed.slot_priority = ed.slot_priority.slice().reverse(); } }
      }, ed.slot_priority.map(function (s) { return names[s - 1]; }).join("  →  "))));
      kids.push(frow("Scheduled switch to preferred", h("button", {
        staticClass: "mm-apnchip" + (ed.enable_timing ? " on" : ""),
        attrs: { "aria-pressed": String(!!ed.enable_timing) },
        on: { click: function () { ed.enable_timing = !ed.enable_timing; } }
      }, ed.enable_timing ? "On" : "Off")));
      if (ed.enable_timing) {
        kids.push(frow("At", h("input", {
          staticClass: "mm-input",
          attrs: { type: "time", value: ed.hour + ":" + ed.min },
          on: { input: function (ev) {
            var p = String(ev.target.value || "00:00").split(":");
            ed.hour = p[0] || "00"; ed.min = p[1] || "00";
          } }
        })));
      }
      if (this.failoverConfirm) {
        kids.push(h("div", { staticClass: "mm-switchbox" }, [
          h("div", "This change makes slot " + (ed.slot_priority[0]) + " the active SIM — " +
            "it drops connectivity for ~30 seconds."),
          h("div", { staticStyle: { display: "flex", gap: "9px", marginTop: "7px" } }, [
            h("button", { staticClass: "mm-apply", on: { click: function () { self.applyFailover(true); } } }, "Apply anyway"),
            h("button", { staticClass: "mm-reveal", on: { click: function () { self.failoverConfirm = false; } } }, "Cancel")
          ])
        ]));
      } else {
        kids.push(h("button", {
          staticClass: "mm-apply",
          attrs: { disabled: this.failoverApplying },
          on: { click: function () { self.applyFailover(); } }
        }, this.failoverApplying ? "Applying…" : "Apply"));
      }
      if (this.failoverErr && ed) {
        kids.push(h("div", { staticClass: "mm-hint", staticStyle: { color: "var(--error)" } },
          "Failover apply failed: " + this.failoverErr));
      }
      return h("div", { staticClass: "mm-card", staticStyle: { marginTop: "11px" } }, kids);
    },
    maskId(v) { return v ? String(v).slice(0, 4) + "…" : "—"; },
    renderSlotCard(h, card) {
      var self = this, slot = card.slot;
      var revealed = this.simReveal[slot];
      // Fact badges: Selected (mint) and Carrying data (indigo) are different
      // facts and never share a colour (spec §4). Registration is neutral/amber.
      var badges = [];
      if (card.selected) badges.push(h("span", { staticClass: "mm-badge b-sel" }, "Selected"));
      if (card.data) badges.push(h("span", { staticClass: "mm-badge b-data" }, "Carrying data"));
      badges.push(h("span", {
        staticClass: "mm-badge " + (card.reg === 6 ? "b-reg" : card.reg === 5 ? "b-warn" : "b-off")
      }, this.regLabel(card.reg)));

      var idRow = function (label, val) {
        return h("div", { staticClass: "mm-idrow" }, [
          h("span", { staticClass: "k" }, label),
          h("b", revealed ? (val || "—") : self.maskId(val))
        ]);
      };

      var kids = [
        h("div", { staticStyle: { display: "flex", justifyContent: "space-between", alignItems: "baseline" } }, [
          h("span", { staticClass: "mm-sect" }, card.present ? (card.carrier || card.home || ("SIM " + slot)) : "Empty"),
          h("span", { staticClass: "mm-hint" }, "Slot " + slot)
        ]),
        h("div", { staticClass: "mm-badges" }, badges)
      ];

      // Identity + form only when a SIM is actually present (status 5/6). A
      // status-0 slot renders as a clean Empty card even if the modem is still
      // reporting a stale iccid mid-rescan.
      if (card.present) {
        if (card.home) {
          kids.push(h("div", { staticClass: "mm-idrow" }, [
            h("span", { staticClass: "k" }, "Home operator"),
            h("b", card.home)
          ]));
        }
        if (card.roaming) {
          kids.push(h("div", {
            staticClass: "mm-hint",
            staticStyle: { color: "var(--warning)", margin: "2px 0 6px" }
          }, "Roaming on " + card.carrier));
        }
        kids.push(idRow("ICCID", card.iccid));
        kids.push(idRow("IMSI", card.imsi));
        if (card.phone) kids.push(idRow("Phone", card.phone));
        kids.push(h("button", {
          staticClass: "mm-reveal",
          on: { click: function () { self.simReveal[slot] = !revealed; } }
        }, revealed ? "Hide identifiers" : "Show identifiers"));
        kids.push(h("div", { staticClass: "mm-idrow" }, [
          h("span", { staticClass: "k" }, "APN in use"),
          h("b", card.apn || "—")
        ]));

        var ed = self.simEdit[slot];
        if (ed) {
          var frow = function (label, ctl) {
            return h("div", { staticClass: "mm-frow" }, [h("span", { staticClass: "k" }, label), ctl]);
          };
          var form = [
            frow("APN", h("input", {
              staticClass: "mm-input",
              attrs: { value: ed.apn, maxlength: 128, placeholder: "APN" },
              on: { input: function (ev) { ed.apn = ev.target.value; } }
            })),
            h("div", { staticClass: "mm-apnchips" }, card.apnList.map(function (a) {
              return h("button", {
                key: a,
                staticClass: "mm-apnchip" + (ed.apn === a ? " on" : ""),
                on: { click: function () { ed.apn = a; } }
              }, a);
            })),
            frow("Auth", h("select", {
              staticClass: "mm-select",
              attrs: { value: ed.auth },
              on: { change: function (ev) { ed.auth = ev.target.value; } }
            }, self.AUTHS().map(function (a) {
              return h("option", { key: a, attrs: { value: a, selected: ed.auth === a } }, a);
            })))
          ];
          if (ed.auth !== "NONE") {
            form.push(frow("Username", h("input", {
              staticClass: "mm-input", attrs: { value: ed.username, placeholder: "Username" },
              on: { input: function (ev) { ed.username = ev.target.value; } }
            })));
            form.push(frow("Password", h("input", {
              staticClass: "mm-input", attrs: { value: ed.password, type: "password", placeholder: "Password" },
              on: { input: function (ev) { ed.password = ev.target.value; } }
            })));
          }
          form.push(frow("IP type", h("select", {
            staticClass: "mm-select",
            attrs: { value: String(ed.ip_type) },
            on: { change: function (ev) { ed.ip_type = Number(ev.target.value); } }
          }, self.ipTypeOptions.map(function (o) {
            return h("option", { key: o.value, attrs: { value: String(o.value), selected: Number(ed.ip_type) === o.value } }, o.label);
          }))));
          form.push(frow("Data roaming", h("button", {
            staticClass: "mm-apnchip" + (ed.roaming ? " on" : ""),
            attrs: { "aria-pressed": String(!!ed.roaming) },
            on: { click: function () { ed.roaming = !ed.roaming; } }
          }, ed.roaming ? "Allowed" : "Blocked")));
          form.push(h("button", {
            staticClass: "mm-apply",
            attrs: { disabled: self.simApplying === slot || !self.simDirty(slot) },
            on: { click: function () { self.applySim(slot); } }
          }, self.simApplying === slot ? "Applying…" : "Apply"));
          if (self.simApplyErr[slot]) {
            form.push(h("div", { staticClass: "mm-hint", staticStyle: { color: "var(--error)" } },
              "Apply failed: " + self.simApplyErr[slot]));
          }
          kids.push(h("div", { staticClass: "mm-form" }, form));
        }

        if (!card.selected) {
          if (self.switchConfirm === slot) {
            kids.push(h("div", { staticClass: "mm-switchbox" }, [
              h("div", "Switching drops connectivity for ~30 seconds while slot " + slot +
                " connects. This admin session will stall until it does."),
              h("div", { staticStyle: { display: "flex", gap: "9px", marginTop: "7px" } }, [
                h("button", { staticClass: "mm-apply", on: { click: function () { self.doSwitch(slot); } } }, "Switch"),
                h("button", { staticClass: "mm-reveal", on: { click: function () { self.switchConfirm = 0; } } }, "Cancel")
              ])
            ]));
          } else {
            kids.push(h("button", {
              staticClass: "mm-apply",
              staticStyle: { marginTop: "9px" },
              attrs: { disabled: !!self.switchTarget },
              on: { click: function () { self.askSwitch(slot); } }
            }, self.switchTarget === slot ? "Switching…" : "Use this SIM"));
          }
        }
        if (self.switchErr && !card.selected) {
          kids.push(h("div", { staticClass: "mm-hint", staticStyle: { color: "var(--error)" } },
            "Switch failed: " + self.switchErr));
        }
      }
      if (this.simCfgErr[slot]) {
        kids.push(h("div", { staticClass: "mm-hint", staticStyle: { color: "var(--error)" } },
          "Couldn't load dial config: " + this.simCfgErr[slot]));
      }
      return h("div", { key: slot, staticClass: "mm-card mm-slot" + (card.selected ? " sel" : "") }, kids);
    },
    renderSim(h) {
      var self = this;
      return h("div", [
        h("div", { staticClass: "mm-simgrid" },
          this.slotCards.map(function (c) { return self.renderSlotCard(h, c); })),
        this.renderFailoverCard(h),
        h("div", { staticClass: "mm-hint", staticStyle: { marginTop: "9px" } },
          "DSDS: both SIMs stay registered; exactly one carries data at a time. " +
          "The selected slot and the data-carrying slot can differ during failover — " +
          "both facts are shown above. (AT users: sub_id must follow the active " +
          "subscription; sub_id=0 answers for the wrong SIM.)")
      ]);
    },

    // The interactive RATs (each maps to a set_bands arg).
    interactive(group) { return group === "sa" || group === "nsa" || group === "LTE"; },
    argKey(group) { return group === "LTE" ? "lte" : group; },   // set_bands arg name
    // Which RATs a given network mode actually enables (NSA needs an LTE anchor).
    modeEnables(group, mode) {
      if (group === "sa") return mode === "AUTO" || mode === "NR5G";
      if (group === "nsa") return mode === "AUTO";
      if (group === "LTE") return mode === "AUTO" || mode === "LTE";
      return false;
    },
    ratActive(group) { return this.modeEnables(group, this.selMode); },
    // --- network-type lock conflict ---------------------------------------
    // A cell/tower lock names a RAT (LTE or NR5G). If the network mode excludes
    // that RAT the lock is stranded: stored, reported, but inert (an LTE lock
    // under 5G-only never binds). meta.lock rides on get_bands' feat.tower.
    lockInfo() {
      var lk = this.bands && this.bands.meta && this.bands.meta.lock;
      return (lk && lk.active) ? lk : null;
    },
    appliedMode() { return (this.bands && this.bands.meta && this.bands.meta.mode) || "AUTO"; },
    // Would `mode` strand the active lock? Reuse the band-group RAT gate:
    // a 4g lock needs LTE enabled, a 5g lock needs SA enabled.
    modeStrands(mode) {
      var lk = this.lockInfo();
      if (!lk) return false;
      return !this.modeEnables(lk.rat === "4g" ? "LTE" : "sa", mode);
    },
    lockConflict() { return this.modeStrands(this.appliedMode()); },
    // "LTE B12 / PCI 115" or "5G n71 / PCI 516" for the warning banner + tooltip.
    lockLabel() {
      var lk = this.lockInfo();
      if (!lk) return "";
      var rat = lk.rat === "4g" ? "LTE" : "5G";
      var band = (lk.band !== undefined && lk.band !== null && lk.band !== "")
        ? " " + (lk.rat === "4g" ? "B" : "n") + lk.band : "";
      var pci = (lk.pci !== undefined && lk.pci !== null) ? " / PCI " + lk.pci : "";
      return rat + band + pci;
    },
    // --- banner control-state badges (mode lock + tower lock) ------------
    // Both ride on this.bands (get_bands). Return null until it has loaded, so
    // the strip never asserts a state we don't yet know (a false "Unlocked").
    modeBadge() {
      if (!this.bands) return null;
      var m = this.appliedMode();
      if (m === "LTE") return { text: "4G only", active: true };
      if (m === "NR5G") return { text: "5G only", active: true };
      return { text: "Auto", active: false };
    },
    towerBadge() {
      if (!this.bands) return null;
      var lk = this.lockInfo();
      if (!lk) return { text: "Unlocked", locked: false };
      var rat = lk.rat === "4g" ? "LTE" : "5G";
      var tag = (lk.band !== undefined && lk.band !== null && lk.band !== "")
        ? (lk.rat === "4g" ? "B" : "n") + lk.band
        : (lk.pci !== undefined && lk.pci !== null ? "PCI " + lk.pci : "");
      return { text: rat + (tag ? " " + tag : ""), locked: true, title: this.lockLabel() };
    },
    // Two clickable status badges for the trace header. Each jumps to its tab.
    renderLockBadges(h) {
      var self = this, mb = this.modeBadge(), tb = this.towerBadge();
      if (!mb && !tb) return h("span");   // bands not loaded yet — assert nothing
      var kids = [];
      if (mb) kids.push(h("button", {
        staticClass: "mm-lockbadge" + (mb.active ? " mode" : ""),
        attrs: { type: "button", title: "Network mode — open Bands" },
        on: { click: function () { self.tab = "bands"; } }
      }, mb.text));
      if (tb) kids.push(h("button", {
        staticClass: "mm-lockbadge" + (tb.locked ? " lock" : ""),
        attrs: { type: "button",
                 title: (tb.locked ? tb.title + " — " : "") + "Cell lock — open Cell lock tab" },
        on: { click: function () { self.tab = "lock"; } }
      }, (tb.locked ? "🔒 " : "🔓 ") + tb.text));
      return h("div", { staticClass: "mm-lockbadges" }, kids);
    },
    setMode(m) {
      // Block moving INTO a mode that would strand the lock. The mode the modem
      // is already in is exempt — we never auto-write it away; only a NEW
      // stranding selection is refused (the banner tells the user how to fix it).
      if (this.pending) return;
      if (this.modeStrands(m) && m !== this.appliedMode()) return;
      this.clearResetNote();
      this.selMode = m;
    },
    modeChanged() { return this.bands && this.selMode !== ((this.bands.meta && this.bands.meta.mode) || "AUTO"); },
    // Only policy-permitted bands are selectable; blocked ones never take.
    selectable(group, b) {
      if (!this.interactive(group) || !this.bands) return false;
      return (this.bands.policy[group] || []).indexOf(b) !== -1;
    },
    isSelected(group, b) {
      var s = this.sel[group];
      return s && s.indexOf(b) !== -1;
    },
    toggleBand(group, b) {
      if (this.pending || !this.sel[group]) return;   // locked during a pending revert
      this.clearResetNote();
      var i = this.sel[group].indexOf(b);
      if (i === -1) this.sel[group].push(b); else this.sel[group].splice(i, 1);
    },
    selectAll(group) {
      if (this.pending || !this.bands) return;
      this.clearResetNote();
      this.sel[group] = (this.bands.policy[group] || []).slice();   // all permitted
    },
    selectNone(group) {
      if (this.pending) return;
      this.clearResetNote();
      this.sel[group] = [];
    },
    invertSel(group) {
      if (this.pending || !this.bands) return;
      this.clearResetNote();
      var perm = this.bands.policy[group] || [], cur = this.sel[group] || [];
      this.sel[group] = perm.filter(function (b) { return cur.indexOf(b) === -1; });
    },
    resetDefault() {
      // Restore the modem's sane default: AUTO mode + every permitted band in
      // each group — and ALWAYS write it, even when the grid already matches.
      // The config often already equals the policy set, so a "stage only" button
      // would sit there doing visibly nothing; pressing it must reach the modem.
      // The write goes through the normal confirm-or-revert path (60s countdown).
      if (this.applying) return;
      if (this.pending) return this.flashReset("A change is already pending - Keep or Revert it first.");
      if (!this.bands) return this.flashReset("Bands haven't loaded yet - hit refresh.");
      this.applyError = "";
      this.setMode("AUTO");
      this.selectAll("sa");
      this.selectAll("nsa");
      this.selectAll("LTE");
      var differs = this.changedAny();
      this.applyBands(true);            // clears the note, so flash AFTER it
      this.flashReset(differs
        ? "Sending the default to the modem: Auto mode + every carrier-permitted band."
        : "Already at the default - re-sending Auto mode + every carrier-permitted band to the modem anyway.");
    },
    // Transient one-line feedback under the Bands footer. Any later edit clears
    // it, so the note never describes a state the user has since moved off.
    flashReset(msg) {
      var self = this;
      this.clearResetNote();
      this.resetNote = msg;
      this.resetTimer = setTimeout(function () {
        self.resetNote = ""; self.resetTimer = null;
      }, 8000);
    },
    clearResetNote() {
      if (this.resetTimer) { clearTimeout(this.resetTimer); this.resetTimer = null; }
      this.resetNote = "";
    },
    changed(group) {
      if (!this.bands || !this.sel[group]) return false;
      var cur = this.seedFor(group).sort(function (a, b) { return a - b; });
      var sel = this.sel[group].slice().sort(function (a, b) { return a - b; });
      if (cur.length !== sel.length) return true;
      for (var i = 0; i < cur.length; i++) if (cur[i] !== sel[i]) return true;
      return false;
    },
    changedAny() {
      return this.changed("sa") || this.changed("nsa") || this.changed("LTE") || this.modeChanged();
    },
    emptyChange() {
      // an edited RAT with zero bands selected — not allowed (would drop the RAT)
      return (this.changed("sa") && this.sel.sa.length === 0) ||
             (this.changed("nsa") && this.sel.nsa.length === 0) ||
             (this.changed("LTE") && this.sel.LTE.length === 0);
    },

    // force=true sends every group + the mode even when nothing differs from the
    // current config — that's the "Reset to default" contract: press it and the
    // modem is written, so the result is never ambiguous. Still confirm-or-revert.
    applyBands(force) {
      var self = this;
      if (this.applying || this.pending) return;
      if (!force && (!this.changedAny() || this.emptyChange())) return;
      if (typeof window === "undefined" || !window.$rpcRequest) return;
      var payload = {};
      var include = function (group, key) {
        var sel = self.sel[group] || [];
        // A forced send still skips an empty group — writing an empty allowlist
        // would drop that RAT entirely (e.g. a SIM whose SA policy is empty).
        if (force ? sel.length > 0 : self.changed(group)) payload[key] = sel.slice();
      };
      include("sa", "sa");
      include("nsa", "nsa");
      include("LTE", "lte");
      if (force || this.modeChanged()) payload.mode = this.selMode;
      this.applying = true;
      this.applyError = "";
      this.clearResetNote();
      window.$rpcRequest("call", ["sid", "mudimodem", "set_bands", payload], { timeout: 20000 })
        .then(function (res) {
          if (!res || res.error) { self.applyError = (res && res.error) || "apply failed"; return; }
          self.startCountdown(res.window || 60, res.applied);
        })
        .catch(function (e) { self.applyError = (e && (e.type || e.message)) || "apply failed"; })
        .then(function () { self.applying = false; });
    },
    // kind defaults to "bands" so the existing bands call sites keep working
    // unchanged; the cell-lock flow passes "cell" so the banner + refetch land
    // on the right tab (§renderRevert / renderBands / renderLock).
    startCountdown(window_s, applied, kind) {
      var self = this;
      this.clearCountdown();
      this.pending = { kind: kind || "bands", remaining: window_s, window: window_s,
                       applied: applied, done: false };
      this.cdTimer = setInterval(function () {
        if (!self.pending) return;
        self.pending.remaining -= 1;
        if (self.pending.remaining <= 0) {
          // The watchdog has reverted server-side. Reflect it and re-read.
          var k = self.pending.kind;
          self.clearCountdown();
          self.pending = { kind: k, done: true, reverted: true };
          self.fetchBands(); if (k === "cell") self.fetchLock();
          setTimeout(function () { self.pending = null; }, 4000);
        }
      }, 1000);
    },
    clearCountdown() {
      if (this.cdTimer) { clearInterval(this.cdTimer); this.cdTimer = null; }
    },
    keepBands() {
      var self = this;
      this.clearCountdown();
      window.$rpcRequest("call", ["sid", "mudimodem", "confirm", {}])
        .then(function () {}).catch(function () {})
        .then(function () {
          var k = self.pending && self.pending.kind;
          self.pending = null;
          self.fetchBands(); if (k === "cell") self.fetchLock();
        });
    },
    revertBands() {
      var self = this;
      this.clearCountdown();
      var k = this.pending && this.pending.kind;
      this.pending = { kind: k, done: true, reverting: true };
      window.$rpcRequest("call", ["sid", "mudimodem", "revert_now", {}], { timeout: 20000 })
        .then(function () {}).catch(function () {})
        .then(function () {
          self.pending = null;
          self.fetchBands(); if (k === "cell") self.fetchLock();
        });
    },

    // Classify one band for the read-only groups: active / permitted / blocked.
    bandState(group, b) {
      var d = this.bands;
      var has = function (list, x) { return (list || []).indexOf(x) !== -1; };
      if (has(d.capability[group], b)) return "active";
      if (has(d.policy[group], b)) return "permitted";
      return "blocked";
    },
    // Numeric status, or undefined. "6" and 6 are the same GL code; a blank
    // is unknown, not zero.
    numStatus(v) {
      if (v === undefined || v === null || v === "") return undefined;
      var n = Number(v);
      return isNaN(n) ? undefined : n;
    },
    cellHasMetrics(cell) {
      if (!cell) return false;
      if (cell.rsrp !== undefined && cell.rsrp !== null && cell.rsrp !== "") return true;
      if (cell.id !== undefined && cell.id !== null && cell.id !== "") return true;
      if (cell.band !== undefined && cell.band !== null && cell.band !== "") return true;
      return false;
    },
    // Websocket list, or null when that publication is missing / empty so the
    // caller can fall back to get_radio. Also accepts the 4.10 flat object
    // (no .modems / .sims wrapper) and a bare array.
    wsList(name, key) {
      var block = this.ms(name) || {};
      if (Object.prototype.toString.call(block) === "[object Array]") {
        return block.length ? block : null;
      }
      var rows = block[key];
      if (rows && rows.length) return rows;
      if (key === "modems" && block.modems == null &&
          (block.current_sim_slot != null || block.name || block.band || block.type != null)) {
        return [block];
      }
      if ((key === "sims" || key === "networks") && block[key] == null &&
          (block.slot != null || block.status != null || block.iccid != null || block.carrier != null)) {
        return [block];
      }
      return null;
    },
    // SIM identity ("info") or registration ("status"). The websocket wins
    // when it actually has rows; otherwise the normalized get_radio snapshot,
    // whose sims[] carry both.
    simRows(kind) {
      var name = kind === "info" ? "cellular.sims_info" : "cellular.sims_status";
      var ws = this.wsList(name, "sims");
      if (ws) return ws;
      return (this.radio && this.radio.sims) || [];
    },
    netLinkRows() {
      var ws = this.wsList("cellular.networks_status", "networks");
      if (ws) return ws;
      return (this.radio && this.radio.networks) || [];
    },
    // True only when the WEBSOCKET (not the radio snapshot) is missing the
    // slot, the SIM rows, or a serving cell for a SIM we already know is
    // registered. Keeping the check on the websocket means a filled-in radio
    // snapshot does not stop the poll — 4.10.4 never grows cell_info back.
    // A complete 4.8 / 4.10.2 store returns false and get_radio is not called.
    wsNeedsRadio() {
      var st = this.ms("cellular.modems_status") || {};
      var slot = null;
      var modems = st.modems;
      if (modems && modems.length && modems[0] && modems[0].current_sim_slot != null) {
        slot = modems[0].current_sim_slot;
      } else if (!modems && st.current_sim_slot != null) {
        slot = st.current_sim_slot;
      }
      var sims = (this.ms("cellular.sims_status") || {}).sims || [];
      var hasSim = false;
      var code;
      for (var i = 0; i < sims.length; i++) {
        if (!sims[i] || sims[i].status === undefined || sims[i].status === null || sims[i].status === "") continue;
        hasSim = true;
        if (slot != null && String(sims[i].slot) === String(slot)) code = Number(sims[i].status);
      }
      if (slot == null || !hasSim) return true;
      if (code === 6) {
        var nets = (this.ms("cellular.networks_info") || {}).networks || [];
        var cell = {};
        for (var k = 0; k < nets.length; k++) {
          if (String(nets[k].slot) === String(slot)) { cell = nets[k].cell_info || {}; break; }
        }
        if (!this.cellHasMetrics(cell)) return true;
      }
      return false;
    },
    fetchRadio() {
      var self = this;
      if (this.radioFetching || this.pollStopped) return Promise.resolve(null);
      if (!this.wsNeedsRadio()) return Promise.resolve(null);
      if (typeof window === "undefined" || !window.$axios) return Promise.resolve(null);
      this.radioFetching = true;
      return this.rpcSilent("get_radio", {}, 8000).then(function (res) {
        self.radioFetching = false;
        if (self.pollStopped || !res) return null;
        self.radio = res;
        return res;
      });
    },
    startRadioPoll() {
      var self = this;
      if (this.radioTimer || typeof window === "undefined") return;
      this.fetchRadio();
      this.radioTimer = setInterval(function () { self.fetchRadio(); }, this.RADIO_POLL_MS);
    },
    stopRadioPoll() {
      if (this.radioTimer) { clearInterval(this.radioTimer); this.radioTimer = null; }
    },

    // ---- strip trace, fed by mudimodem-collectd via get_history ----

    // Post to /rpc via $axios DIRECTLY, not $rpcRequest. $rpcRequest's axios
    // interceptor pops GL's global error/timeout banner on any failure BEFORE
    // our .catch can run — unacceptable for a background poll, which on this box
    // is GUARANTEED to hit a dead socket at some point (the self-update restarts
    // nginx; a cellular link drops requests on its own). Same reasoning and shape
    // as the tracking chunk's rpcSilent. Resolves null on any failure: the caller
    // treats that as "no answer yet" and tries again.
    rpcSilent(method, params, timeoutMs) {
      if (typeof window === "undefined" || !window.$axios) return Promise.resolve(null);
      var sid = (window.$getCookie && window.$getCookie("Admin-Token")) || "";
      return window.$axios.post("/rpc", {
        jsonrpc: "2.0", id: 1, method: "call",
        params: [sid, "mudimodem", method, params || {}]
      }, { timeout: timeoutMs || 15000 })
        .then(function (r) { return (r && r.data && r.data.result) || null; })
        .catch(function () { return null; });
    },
    stripRpc(params) { return this.rpcSilent("get_history", params, 15000); },
    // First call asks for the whole window; every later one rides on histLastT
    // and fetches only the new tail (get_history's `since` is exclusive, so the
    // merge can't duplicate the boundary sample).
    //
    // ⚠️ The window is sent as a DURATION (window_ms), never as a browser-computed
    // absolute cutoff: box and browser clocks disagree on a travel router, and an
    // absolute cutoff mis-sizes the window by exactly that skew. `since` is exempt
    // — it's a timestamp the BOX stamped, so it needs no clock agreement.
    fetchStripHistory() {
      var self = this;
      if (this.histFetching || this.pollStopped) return;
      if (typeof window === "undefined" || !window.$axios) return;
      var span = this.STRIP_MIN * 60000;
      var params = this.histLastT > 0 ? { since: this.histLastT } : { window_ms: span };
      this.histFetching = true;
      this.stripRpc(params).then(function (res) {
        self.histFetching = false;
        if (self.pollStopped || !res) return;         // teardown, or a failed poll: keep what we have
        var fresh = [];
        var ns = res.samples || [];
        for (var i = 0; i < ns.length; i++) {
          var v = parseFloat(ns[i] && ns[i].rsrp);
          // Drop samples with no reading (out of service): a hole in the data is
          // drawn as a hole, not interpolated across.
          if (!isNaN(v) && ns[i].t) fresh.push({ t: ns[i].t, v: v });
        }
        self.histNow = res.now || Date.now();
        self.histNowAt = Date.now();
        var merged = (params.since ? self.hist.concat(fresh) : fresh);
        var cut = self.histNow - span;
        self.hist = merged.filter(function (p) { return p.t >= cut; });
        // Cursor advances off the RAW reply, not the filtered points — a tail of
        // rsrp-less samples must still move it, or every poll refetches them.
        if (ns.length) {
          var newest = ns[ns.length - 1].t;
          if (newest > self.histLastT) self.histLastT = newest;
        }
      });
    },
    startStripPoll() {
      var self = this;
      if (this.histTimer || typeof window === "undefined") return;
      this.fetchStripHistory();
      this.histTimer = setInterval(function () { self.fetchStripHistory(); self.toggleTick(); }, this.STRIP_POLL_MS);
    },
    stopStripPoll() {
      if (this.histTimer) { clearInterval(this.histTimer); this.histTimer = null; }
    },
    // "Now" on the BOX's clock: the last reply's os.time() advanced by however
    // long ago it landed. Used for both ends of the x-axis so the window is
    // sized in box time, matching the timestamps being plotted.
    stripEnd() {
      if (!this.histNow) return Date.now();
      return this.histNow + (Date.now() - this.histNowAt);
    },
    // Daemon points inside the visible window, or null when there aren't enough
    // to draw — which is what makes the strip fall back to the websocket trace.
    stripPoints() {
      if (!this.hist.length) return null;
      var end = this.stripEnd(), start = end - this.STRIP_MIN * 60000;
      var out = [];
      for (var i = 0; i < this.hist.length; i++) {
        if (this.hist[i].t >= start) out.push(this.hist[i]);
      }
      return out.length >= 2 ? out : null;
    },
    stripFromDaemon() { return !!this.stripPoints(); },
    // RSRP field-test base is −120…−80 dBm. Expand (never shrink) when a point
    // sits outside so a strong signal isn't clamped flat to the top of the strip
    // — same rule as Tracking's domainFor. Absolute scale stays absolute for
    // in-range data; noise is not auto-zoomed into a full-height wiggle.
    stripRsrpDomain(vals) {
      var FLOOR = -120, CEIL = -80;
      for (var i = 0; i < vals.length; i++) {
        var v = vals[i];
        if (v == null || v === "" || isNaN(v)) continue;
        v = +v;
        if (v < FLOOR) FLOOR = v;
        if (v > CEIL) CEIL = v;
      }
      return [FLOOR, CEIL];
    },
    stripAxisDomain() {
      var pts = this.stripPoints();
      if (pts) return this.stripRsrpDomain(pts.map(function (p) { return p.v; }));
      return this.stripRsrpDomain(this.trace);
    },
    tracePath() {
      var pts = this.stripPoints();
      return pts ? this.tracePathTimed(pts) : this.tracePathIndexed();
    },
    // Daemon path: x is real time across [now-window, now], so an outage or a
    // stopped collector leaves a visible hole instead of a straight line drawn
    // across it.
    tracePathTimed(pts) {
      var dom = this.stripRsrpDomain(pts.map(function (p) { return p.v; }));
      var FLOOR = dom[0], CEIL = dom[1], W = 320, H = 40, ySpan = CEIL - FLOOR;
      var span = this.STRIP_MIN * 60000, end = this.stripEnd(), start = end - span;
      var d = "", prev = null;
      for (var i = 0; i < pts.length; i++) {
        var t = pts[i].t;
        var x = ((t - start) / span) * W;
        if (x < 0) x = 0; else if (x > W) x = W;
        var cl = Math.max(FLOOR, Math.min(CEIL, pts[i].v));
        var y = ySpan ? H - ((cl - FLOOR) / ySpan) * H : H / 2;
        d += ((prev === null || t - prev > this.STRIP_GAP_MS) ? "M" : "L") +
             x.toFixed(1) + "," + y.toFixed(1);
        prev = t;
      }
      return d;
    },
    // Fallback path: evenly spaced websocket samples, right-aligned. Unchanged
    // from before the daemon fed the strip (domain now expands for strong RSRP).
    tracePathIndexed() {
      var pts = this.trace, n = pts.length;
      if (n < 2) return "";
      var dom = this.stripRsrpDomain(pts);
      var FLOOR = dom[0], CEIL = dom[1], W = 320, H = 40, ySpan = CEIL - FLOOR;
      var step = W / (this.TRACE_MAX - 1);
      var y = function (v) {
        var cl = Math.max(FLOOR, Math.min(CEIL, v));
        return (ySpan ? H - ((cl - FLOOR) / ySpan) * H : H / 2).toFixed(1);
      };
      var off = this.TRACE_MAX - n, d = "";
      for (var i = 0; i < n; i++) {
        d += (i === 0 ? "M" : "L") + ((off + i) * step).toFixed(1) + "," + y(pts[i]);
      }
      return d;
    },
    injectStyle() {
      if (typeof document === "undefined") return;
      if (document.getElementById(this.styleId)) return;
      var css =
        '.mm{color:var(--text-regular);font-variant-numeric:tabular-nums}' +
        '.mm-strip{display:flex;align-items:stretch;background:var(--background-card);border-radius:4px;box-shadow:0 1px 5px rgba(0,0,0,.06);margin-bottom:11px;overflow:hidden}' +
        '.mm-trace{flex:1;min-width:0;padding:9px 0 6px 13px}' +
        '.mm-eyebrow{font-size:10px;letter-spacing:.05em;text-transform:uppercase;color:var(--text-badge)}' +
        '.mm-plot{height:40px;margin-top:3px}.mm-plot svg{display:block;width:100%;height:100%;overflow:visible}' +
        '.mm-axis{display:flex;justify-content:space-between;font-size:9.5px;color:var(--text-hint);margin-top:2px}' +
        '.mm-read{flex:none;min-width:120px;padding:10px 14px 9px 15px;text-align:right;border-left:1px solid var(--divider);display:flex;flex-direction:column;justify-content:center}' +
        '.mm-rsrp{font-size:29px;font-weight:600;line-height:1;letter-spacing:-.025em}.mm-rsrp .u{font-size:11px;font-weight:500;color:var(--text-hint);margin-left:2px}' +
        '.mm-facts{display:flex;flex-wrap:wrap;gap:5px 13px;justify-content:flex-end;margin-top:7px}' +
        '.mm-facts .k{display:block;font-size:9px;letter-spacing:.04em;text-transform:uppercase;color:var(--text-badge)}.mm-facts b{font-size:12.5px;font-weight:600}' +
        // Control-state badges on the trace header: mode lock + tower lock. Muted
        // when idle (Auto / Unlocked), tinted when a restriction is in force.
        '.mm-lockbadges{display:flex;gap:6px;align-items:center}' +
        '.mm-lockbadge{background:var(--background-3,rgba(0,0,0,.04));border:1px solid transparent;border-radius:9px;padding:1px 8px;font:inherit;font-size:10px;font-weight:600;letter-spacing:.02em;color:var(--text-hint);cursor:pointer;white-space:nowrap}' +
        '.mm-lockbadge.mode{color:var(--warning);border-color:var(--warning-disabled,var(--warning));background:var(--warning-disabled,transparent)}' +
        '.mm-lockbadge.lock{color:var(--error);border-color:var(--error);background:transparent}' +
        '.mm-tabs{display:flex;gap:22px;border-bottom:1px solid var(--divider);margin-bottom:11px;padding:0 4px}' +
        '.mm-tab{background:none;border:0;padding:9px 0 8px;font:inherit;font-size:13px;cursor:pointer;color:var(--text-weak);border-bottom:2px solid transparent;margin-bottom:-1px}' +
        '.mm-tab.on{color:var(--primary);border-bottom-color:var(--primary);font-weight:600}' +
        '.mm-tab:disabled{color:var(--text-hint);cursor:default}' +
        '.mm-card{background:var(--background-card);border-radius:4px;box-shadow:0 1px 5px rgba(0,0,0,.06);padding:13px 14px}' +
        '.mm-sect{font-size:13px;font-weight:600;color:var(--text-title)}.mm-hint{font-size:11.5px;color:var(--text-badge)}' +
        '.mm-dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px 16px;margin-top:11px}' +
        '.mm-dl .k{display:block;font-size:9px;letter-spacing:.05em;text-transform:uppercase;color:var(--text-badge)}.mm-dl b{font-size:13px;font-weight:600;color:var(--text-title)}' +
        '.mm-soon{padding:26px 14px;text-align:center;color:var(--text-hint);font-size:12px;line-height:1.6}' +
        '.mm-empty{padding:30px 14px;text-align:center;color:var(--text-hint);font-size:12.5px}' +
        // SIM tab
        '.mm-simgrid{display:grid;grid-template-columns:1fr 1fr;gap:11px}' +
        '@media (max-width:720px){.mm-simgrid{grid-template-columns:1fr}}' +
        '.mm-slot.sel{box-shadow:0 0 0 1.5px var(--success) inset}' +
        '.mm-badges{display:flex;gap:6px;flex-wrap:wrap;margin:7px 0 9px}' +
        '.mm-badge{font-size:11px;padding:2px 8px;border-radius:9px;border:1px solid var(--divider);color:var(--text-secondary)}' +
        '.mm-badge.b-sel{border-color:var(--success);color:var(--success)}' +
        '.mm-badge.b-data{background:var(--primary);border-color:var(--primary);color:#fff}' +
        '.mm-badge.b-warn{border-color:var(--warning);color:var(--warning)}' +
        '.mm-badge.b-off{color:var(--text-hint)}' +
        '.mm-idrow{display:flex;justify-content:space-between;gap:9px;padding:3px 0;font-size:12.5px}' +
        '.mm-idrow .k{color:var(--text-hint)}' +
        '.mm-reveal{background:none;border:none;color:var(--primary);font-size:12px;padding:2px 0;cursor:pointer}' +
        '.mm-form{margin-top:9px;border-top:1px solid var(--divider);padding-top:7px}' +
        '.mm-frow{display:flex;justify-content:space-between;align-items:center;gap:9px;padding:3px 0;font-size:12.5px}' +
        '.mm-frow .k{color:var(--text-hint);flex:none}' +
        '.mm-input,.mm-select{background:var(--background-title);border:1px solid var(--divider);border-radius:6px;color:var(--text-primary);font-size:12.5px;padding:4px 8px;min-width:0;flex:1;max-width:200px}' +
        '.mm-apnchips{display:flex;gap:5px;flex-wrap:wrap;margin:3px 0 5px}' +
        '.mm-apnchip{font-size:11px;padding:2px 8px;border-radius:9px;border:1px solid var(--divider);background:none;color:var(--text-secondary);cursor:pointer}' +
        '.mm-apnchip.on{border-color:var(--primary);color:var(--primary)}' +
        '.mm-apply{margin-top:7px;padding:5px 14px;border-radius:6px;border:none;background:var(--primary);color:#fff;font-size:12.5px;cursor:pointer}' +
        '.mm-apply:disabled{opacity:.45;cursor:default}' +
        '.mm-switchbox{margin-top:9px;padding:9px;border:1px solid var(--warning);border-radius:8px;font-size:12.5px;color:var(--text-secondary)}' +
        // band grid
        '.mm-grp{margin-bottom:15px}.mm-grp:last-child{margin-bottom:2px}' +
        '.mm-grp-h{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:7px}' +
        '.mm-grp-t{font-size:12px;font-weight:600;color:var(--text-title)}' +
        '.mm-acts{display:flex;gap:2px}' +
        '.mm-act{background:none;border:0;font:inherit;font-size:10.5px;cursor:pointer;color:var(--primary);padding:2px 6px;border-radius:3px}' +
        '.mm-act:hover{background:var(--primary-background)}' +
        '.mm-grp-off .mm-wrap{opacity:.5}' +
        '.mm-gate{font-size:10.5px;color:var(--warning-hover);background:var(--warning-background);border:1px solid var(--warning-disabled);border-radius:3px;padding:4px 8px;margin-bottom:6px}' +
        '.mm-seg{display:inline-flex;border:1px solid var(--border);border-radius:4px;overflow:hidden}' +
        '.mm-seg-b{font:inherit;font-size:12px;background:transparent;border:0;padding:5px 14px;cursor:pointer;color:var(--text-weak);border-right:1px solid var(--border)}' +
        '.mm-seg-b:last-child{border-right:0}' +
        '.mm-seg-b.on{background:var(--primary);color:#fff;font-weight:600}' +
        '.mm-seg-b:disabled{cursor:default;opacity:.6}' +
        '.mm-wrap{display:flex;gap:4px;flex-wrap:wrap}' +
        '.mm-band{position:relative;min-width:44px;padding:4px 6px 3px;text-align:center;border:1px solid var(--border);border-radius:4px;background:var(--background-card);transition:border-color .1s,background .1s}' +
        '.mm-band b{display:block;font-size:12px;font-weight:600;line-height:1.2}.mm-band s{display:block;font-size:9px;line-height:1.2;color:var(--text-hint);text-decoration:none}' +
        // read-only states
        '.mm-band.active{background:var(--success);border-color:var(--success)}.mm-band.active b{color:#fff}.mm-band.active s{color:rgba(255,255,255,.75)}' +
        '.mm-band.permitted{border-color:var(--primary)}.mm-band.permitted b{color:var(--primary)}' +
        // interactive states
        '.mm-band.sel{background:var(--success);border-color:var(--success)}.mm-band.sel b{color:#fff}.mm-band.sel s{color:rgba(255,255,255,.75)}' +
        '.mm-band.unsel b{color:var(--text-regular)}' +
        '.mm-band.blocked{opacity:.5}.mm-band.blocked b{color:var(--text-hint);text-decoration:line-through}' +
        '.mm-band.clickable{cursor:pointer}.mm-band.clickable:hover{border-color:var(--primary)}' +
        '.mm-band.serving{box-shadow:0 0 0 2px var(--success)}' +
        '.mm-band.serving::after{content:"";position:absolute;top:-3px;right:-3px;width:7px;height:7px;border-radius:50%;background:var(--success);border:1.5px solid var(--background-card)}' +
        '.mm-axis2{display:flex;justify-content:space-between;font-size:9.5px;color:var(--text-hint);margin-top:6px}' +
        '.mm-legend{display:flex;gap:14px;flex-wrap:wrap;font-size:10.5px;color:var(--text-badge);margin-top:12px;padding-top:10px;border-top:1px solid var(--divider)}' +
        '.mm-legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:4px;vertical-align:-1px}' +
        // apply + revert
        '.mm-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid var(--divider);padding-top:11px;margin-top:11px}' +
        '.mm-tg{display:grid;grid-template-columns:repeat(3,max-content);column-gap:12px;row-gap:8px;align-items:center;padding:4px 0;font-size:14px}' +
        '.mm-tg.mm-tg4{grid-template-columns:repeat(4,max-content)}' +
        '.mm-tg-full{grid-column:1/-1}' +
        '.mm-tg-d{color:var(--text-hint);font-size:12.5px;font-variant-numeric:tabular-nums}' +
        '.mm-btn{font:inherit;font-size:11.5px;font-weight:600;border-radius:3px;padding:6px 13px;cursor:pointer;border:1px solid transparent}' +
        '.mm-btn.primary{background:var(--primary);color:#fff;border-color:var(--primary)}' +
        '.mm-btn.primary:disabled{background:var(--primary-disabled);border-color:transparent;cursor:default}' +
        '.mm-btn.keep{background:var(--warning);color:#fff;border-color:var(--warning)}' +
        '.mm-btn.danger{background:transparent;color:var(--error);border-color:var(--error)}' +
        '.mm-revert{background:var(--warning-background);border:1px solid var(--warning);border-radius:3px;padding:9px 11px;margin:0 0 12px}' +
        '.mm-revert-row{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:11.5px;color:var(--warning-hover)}' +
        '.mm-revert b{font-weight:600}.mm-cd{font-variant-numeric:tabular-nums}' +
        '.mm-bar{height:2px;background:var(--warning-disabled);border-radius:1px;margin-top:8px;overflow:hidden}.mm-bar i{display:block;height:100%;background:var(--warning);transition:width 1s linear}' +
        // nearby-cells scan card
        '.mm-scan-row{display:flex;gap:10px;align-items:center;padding:7px 4px;border-bottom:1px solid var(--divider);font-size:12px}' +
        '.mm-scan-row>span{min-width:0}.mm-scan-row>span:nth-child(2){flex:1}' +
        '.mm-scan-badge{flex:none;font-size:10px;padding:1px 6px;border:1px solid var(--border);border-radius:3px;color:var(--text-badge)}' +
        '@media(max-width:640px){.mm-strip{flex-direction:column}.mm-read{border-left:0;border-top:1px solid var(--divider);text-align:left;align-items:flex-start}.mm-facts{justify-content:flex-start}.mm-revert-row{flex-direction:column;align-items:flex-start}}' +
        // Config tab
        '.mm-card+.mm-card{margin-top:11px}' +
        '.mm-card-h{font-size:13px;font-weight:600;color:var(--text-title);margin-bottom:6px}' +
        '.mm-kv{display:flex;gap:12px;padding:4px 0;font-size:14px}' +
        '.mm-k{color:var(--text-hint);min-width:64px}' +
        '.mm-v{color:var(--text)}' +
        '.mm-link{color:var(--primary);cursor:pointer;text-decoration:underline}' +
        '.mm-warn{color:var(--warning)}' +
        '.mm-upd{color:var(--text-hint)}' +
        '.mm-note{margin-top:8px;color:var(--text-hint);font-size:13px}';
      var el = document.createElement("style");
      el.id = this.styleId; el.textContent = css;
      document.head.appendChild(el);
    },

    // ---- band grid render helpers ----
    // sa + LTE are interactive (set_bands writes them); nsa stays read-only.
    renderGroup(h, group, title) {
      var self = this, d = this.bands;
      var interactive = this.interactive(group);
      var supported = (d.supported[group] || []).slice();
      supported.sort(function (a, b) {
        var fa = self.freqOf(group, a), fb = self.freqOf(group, b);
        if (fa === undefined) fa = 1e9; if (fb === undefined) fb = 1e9;
        return (fa - fb) || (a - b);
      });
      if (supported.length === 0) return null;
      var pre = this.prefixOf(group);
      var chips = supported.map(function (b) {
        var serving = (self.servingGroup === group && String(self.serving.band) === String(b));
        var f = self.freqOf(group, b);
        var cls, tip;
        if (interactive) {
          if (!self.selectable(group, b)) {
            cls = "blocked"; tip = pre + b + " blocked by carrier policy; selecting has no effect";
          } else if (self.isSelected(group, b)) {
            cls = "sel"; tip = pre + b + " allowed (click to remove)";
          } else {
            cls = "unsel"; tip = pre + b + " permitted (click to allow)";
          }
        } else {
          var st = self.bandState(group, b);
          cls = st;
          tip = pre + b + " " + ({ active: "in use", permitted: "permitted, not active", blocked: "blocked by carrier policy" })[st];
        }
        var clickable = interactive && cls !== "blocked" && !self.pending;
        return h("span", {
          key: b,
          staticClass: "mm-band " + cls + (serving ? " serving" : "") + (clickable ? " clickable" : ""),
          attrs: { title: tip },
          on: clickable ? { click: function () { self.toggleBand(group, b); } } : {}
        }, [h("b", pre + b), h("s", f ? String(f) : " ")]);
      });
      // per-group actions (interactive groups only): All / None / Invert
      var actions = null;
      if (interactive && !this.pending) {
        var mkAct = function (label, fn) {
          return h("button", { staticClass: "mm-act", on: { click: fn } }, label);
        };
        actions = h("span", { staticClass: "mm-acts" }, [
          mkAct("All", function () { self.selectAll(group); }),
          mkAct("None", function () { self.selectNone(group); }),
          mkAct("Invert", function () { self.invertSel(group); })
        ]);
      }
      var counts = (d.supported[group] || []).length + " supported / " +
        (d.policy[group] || []).length + " permitted / " + (d.capability[group] || []).length + " active";
      // Mode gate: if the selected mode doesn't enable this RAT, say so — the
      // selections are inert until the mode includes it.
      var gate = null;
      if (interactive && !this.ratActive(group)) {
        var need = group === "nsa" ? "Auto" : (group === "LTE" ? "Auto or 4G only" : "Auto or 5G only");
        gate = h("div", { staticClass: "mm-gate" },
          "Off under " + this.selMode + " mode - these won't apply. Set mode to " + need + " to use them.");
      }
      return h("div", { staticClass: "mm-grp" + (gate ? " mm-grp-off" : ""), key: group }, [
        h("div", { staticClass: "mm-grp-h" }, [
          h("span", { staticClass: "mm-grp-t" }, title + (interactive ? "" : "  (read-only)")),
          actions || h("span", { staticClass: "mm-hint" }, counts)
        ]),
        interactive ? h("div", { staticClass: "mm-hint", staticStyle: { margin: "-3px 0 6px" } }, counts) : null,
        gate,
        h("div", { staticClass: "mm-wrap" }, chips),
        h("div", { staticClass: "mm-axis2" }, [
          h("span", "low band, reaches far"),
          h("span", "high band, fast + short range")
        ])
      ]);
    },

    // The network-mode selector (Auto / 5G only / 4G only).
    renderMode(h) {
      var self = this, cur = this.selMode;
      var opts = [["AUTO", "Auto"], ["NR5G", "5G only"], ["LTE", "4G only"]];
      return h("div", { staticClass: "mm-grp" }, [
        h("div", { staticClass: "mm-grp-h" }, [
          h("span", { staticClass: "mm-grp-t" }, "Network mode"),
          this.modeChanged()
            ? h("span", { staticClass: "mm-hint", staticStyle: { color: "var(--warning)" } }, "changed")
            : h("span", { staticClass: "mm-hint" }, "which radios the modem may use")
        ]),
        h("div", { staticClass: "mm-seg" }, opts.map(function (o) {
          // Block the mode that would strand an active cell lock — but never the
          // mode the modem is already in (greying the current option reads as broken).
          var blocked = self.modeStrands(o[0]) && o[0] !== self.appliedMode();
          return h("button", {
            key: o[0],
            staticClass: "mm-seg-b" + (cur === o[0] ? " on" : ""),
            attrs: {
              disabled: !!self.pending || blocked,
              title: blocked
                ? ("Would strand your " + (self.lockInfo().rat === "4g" ? "LTE" : "5G") +
                   " cell lock - clear the lock first")
                : undefined
            },
            on: { click: function () { self.setMode(o[0]); } }
          }, o[1]);
        }))
      ]);
    },

    // Confirm-or-revert banner (design C1: inline, on the tab that caused it).
    renderRevert(h) {
      var self = this, p = this.pending;
      if (p.done) {
        var doneMsg = p.reverting ? "Reverting..." :
          (p.reverted ? (p.kind === "cell" ? "Reverted - cell lock removed." : "Reverted - restored your previous bands.") : "");
        return h("div", { staticClass: "mm-revert" }, [
          h("span", { staticClass: "mm-revert-row" }, doneMsg)
        ]);
      }
      // The set_cell_lock reply never came back (the lock bounced our own remote
      // tunnel). We're re-querying to learn the real state - hold this panel.
      if (p.verifying) {
        return h("div", { staticClass: "mm-revert" }, [
          h("span", { staticClass: "mm-revert-row" },
            "Connection dropped while applying the lock - checking whether it took...")
        ]);
      }
      // Verified: a lock IS present, but the drop cost us the exact countdown.
      // Offer Keep / Revert without a false timer.
      if (p.uncertain) {
        var ua = p.applied || {};
        return h("div", { staticClass: "mm-revert" }, [
          h("div", { staticClass: "mm-revert-row" }, [
            h("span", [
              "Your connection dropped during the lock, but the ",
              h("b", (ua.rat === "4g" ? "LTE" : "5G") + " lock PCI " + ua.pci + " / ARFCN " + ua.freq),
              " did apply. If the auto-revert is still running it will undo this within ~60s - ",
              h("b", "Keep"), " to make it stick, or ", h("b", "Revert"), " to remove it now."
            ]),
            h("span", { staticStyle: { flex: "none", display: "flex", gap: "6px" } }, [
              h("button", { staticClass: "mm-btn danger", on: { click: function () { self.revertBands(); } } }, "Revert now"),
              h("button", { staticClass: "mm-btn keep", on: { click: function () { self.keepBands(); } } }, "Keep")
            ])
          ])
        ]);
      }
      // Summarise what changed (applied = { mode, sa, nsa, lte } for bands;
      // { rat, pci, freq } for a cell lock).
      var a = p.applied || {}, bits = [];
      if (p.kind === "cell") {
        bits.push((a.rat === "4g" ? "LTE" : "5G") + " cell PCI " + a.pci + " / ARFCN " + a.freq);
      } else {
        if (a.mode) bits.push("mode " + a.mode);
        if (a.sa) bits.push("5G-SA " + a.sa.split(":").map(function (b) { return "n" + b; }).join(" "));
        if (a.nsa) bits.push("5G-NSA " + a.nsa.split(":").map(function (b) { return "n" + b; }).join(" "));
        if (a.lte) bits.push("LTE " + a.lte.split(":").map(function (b) { return "B" + b; }).join(" "));
      }
      var pct = Math.max(0, Math.min(100, (p.remaining / p.window) * 100));
      return h("div", { staticClass: "mm-revert" }, [
        h("div", { staticClass: "mm-revert-row" }, [
          h("span", [
            "Applied ", h("b", bits.join("; ") || "band change"),
            ". Reverting in ", h("b", { staticClass: "mm-cd" }, String(p.remaining) + "s"),
            " unless you keep it - watch the trace above."
          ]),
          h("span", { staticStyle: { flex: "none", display: "flex", gap: "6px" } }, [
            h("button", { staticClass: "mm-btn danger", on: { click: function () { self.revertBands(); } } }, "Revert now"),
            h("button", { staticClass: "mm-btn keep", on: { click: function () { self.keepBands(); } } }, "Keep")
          ])
        ]),
        h("div", { staticClass: "mm-bar" }, [h("i", { staticStyle: { width: pct.toFixed(1) + "%" } })])
      ]);
    },

    renderBands(h) {
      if (this.bandsLoading) return h("div", { staticClass: "mm-empty" }, "Reading band configuration from the modem...");
      if (this.bandsError) return h("div", { staticClass: "mm-empty" }, "Couldn't read bands: " + this.bandsError);
      if (!this.bands) return h("div", { staticClass: "mm-empty" }, "...");
      var d = this.bands, self = this;
      var groups = [
        this.renderMode(h),
        this.renderGroup(h, "sa", "5G NR standalone"),
        this.renderGroup(h, "nsa", "5G NR non-standalone"),
        this.renderGroup(h, "LTE", "LTE")
      ].filter(Boolean);
      var op = (d.meta && d.meta.plmn) ? d.meta.plmn : "carrier";
      var warn = (d.meta && d.meta.plmn_matched === false)
        ? h("div", { staticClass: "mm-hint", staticStyle: { color: "var(--warning)", marginTop: "2px" } },
            "Couldn't confirm which SIM answered - values may be for the other slot")
        : null;
      // Network-type lock conflict: the modem is cell-locked to a RAT the current
      // mode excludes, so the lock can't take effect. Name the lock + the fix.
      var lockWarn = this.lockConflict()
        ? h("div", { staticClass: "mm-revert" }, [
            h("div", { staticClass: "mm-revert-row", staticStyle: { display: "block", color: "var(--warning-hover)" } }, [
              h("b", "⚠ Modem is cell-locked to " + this.lockLabel() + ", "),
              "but network mode is " +
                ({ NR5G: "5G only", LTE: "4G only", AUTO: "Auto" }[this.appliedMode()] || this.appliedMode()) +
                " - the lock can't take effect. Set mode to " +
                (this.lockInfo().rat === "4g" ? "Auto or 4G only" : "Auto or 5G only") +
                ", or clear the lock on the Cell Lock tab."
            ])
          ])
        : null;
      var head = [
        h("div", { staticStyle: { display: "flex", justifyContent: "space-between", alignItems: "baseline" } }, [
          h("span", { staticClass: "mm-sect" }, "Bands"),
          h("span", [
            h("span", { staticClass: "mm-hint", staticStyle: { marginRight: "10px" } }, "carrier " + op),
            h("button", {
              staticClass: "mm-tab", staticStyle: { fontSize: "11.5px", padding: "2px 0", borderBottom: "0" },
              attrs: { disabled: !!this.pending },
              on: { click: function () { if (!self.pending) self.fetchBands(); } }
            }, self.bandsLoading ? "refreshing..." : "refresh")
          ])
        ]),
        h("div", { staticClass: "mm-hint", staticStyle: { margin: "3px 0 12px" } },
          "Choose the network mode and which 5G/LTE bands the modem may use. Blocked bands are ones " +
          "the module supports but your carrier forbids - they can't be selected because they never take."),
        warn,
        lockWarn,
        (this.pending && this.pending.kind !== "cell") ? this.renderRevert(h) : null
      ];
      var footer = [];
      if (!this.pending) {
        var changed = this.changedAny();
        var empty = this.emptyChange();
        var status;
        if (this.applyError) status = h("span", { staticStyle: { color: "var(--error)" } }, this.applyError);
        else if (empty) status = h("span", { staticStyle: { color: "var(--error)" } }, "Each edited band group needs at least one band");
        else if (changed) {
          var parts = [];
          if (this.modeChanged()) parts.push("mode -> " + this.selMode);
          if (this.changed("sa")) parts.push(this.sel.sa.length + " SA");
          if (this.changed("nsa")) parts.push(this.sel.nsa.length + " NSA");
          if (this.changed("LTE")) parts.push(this.sel.LTE.length + " LTE");
          status = parts.join(" + ") + " changed; applies with a 60s revert";
        } else status = "No changes";
        footer.push(h("div", { staticClass: "mm-foot" }, [
          h("span", { staticClass: "mm-hint" }, [status]),
          h("span", { staticStyle: { display: "flex", gap: "6px" } }, [
            h("button", {
              staticClass: "mm-btn",
              attrs: { disabled: this.applying },
              on: { click: function () { self.resetDefault(); } }
            }, "Reset to default"),
            h("button", {
              staticClass: "mm-btn primary",
              attrs: { disabled: !changed || this.applying || empty },
              on: { click: function () { self.applyBands(); } }
            }, this.applying ? "Applying..." : "Apply")
          ])
        ]));
        if (this.resetNote) footer.push(h("div", { staticClass: "mm-note" }, this.resetNote));
      }
      var legend = [h("div", { staticClass: "mm-legend" }, [
        h("span", [h("i", { staticStyle: { background: "var(--success)" } }), "allowed"]),
        h("span", [h("i", { staticStyle: { background: "transparent", border: "1px solid var(--border)" } }), "permitted, not selected"]),
        h("span", [h("i", { staticStyle: { background: "var(--text-hint)" } }), "blocked by policy"]),
        h("span", "ring = serving now")
      ])];
      return h("div", { staticClass: "mm-card" }, head.filter(Boolean).concat(groups).concat(footer).concat(legend));
    },

    // ---- cell-lock render helpers ----
    renderCurrentCell(h) {
      var self = this, d = this.lockData;
      var s = d.serving || {};
      var l5 = (d.lock && d.lock.l5g) || {}, l4 = (d.lock && d.lock.l4g) || {};
      var locked = !!(l5.locked || l4.locked || (d.gl && d.gl.locked));
      var rows = [];
      var push = function (k, v) { if (v !== undefined && v !== null && v !== "") rows.push([k, v]); };
      push("RAT", s.rat); push("PCI", s.pci); push("ARFCN", s.arfcn);
      push("Band", s.band !== undefined ? ((/NR5G/.test(s.rat || "") ? "n" : "B") + s.band) : null);
      push("Cell ID", s.cell_id);
      push("RSRP", this.serving.rsrp !== undefined ? this.serving.rsrp + " dBm" : null);
      push("SINR", this.serving.sinr !== undefined ? this.serving.sinr + " dB" : null);

      var action;
      if (locked) {
        // Prefer whichever AT-side lock is actually set; if the lock is known
        // only via GL's store (d.gl.locked, with both l4g/l5g reading unlocked
        // — a documented GL/AT disagreement), fall back to GL's stored tower
        // rather than rendering l4g's empty pci/freq as "undefined".
        var lk = l5.locked ? l5 : (l4.locked ? l4 : ((d.gl && d.gl.tower) || {}));
        var hasPci = lk.pci !== undefined && lk.pci !== null;
        var hasFreq = lk.freq !== undefined && lk.freq !== null;
        var lockedDetail;
        if (hasPci && hasFreq) lockedDetail = " to PCI " + lk.pci + " / ARFCN " + lk.freq;
        else if (hasPci) lockedDetail = " to PCI " + lk.pci;
        else if (hasFreq) lockedDetail = " to ARFCN " + lk.freq;
        else lockedDetail = " (details unavailable)";
        var lockedSuffix = (hasPci || hasFreq) && lk.band ? " (n" + lk.band + ")" : "";
        action = h("div", { staticClass: "mm-foot" }, [
          h("span", { staticClass: "mm-hint" }, [
            h("b", { staticStyle: { color: "var(--success)" } }, "Locked"),
            lockedDetail + lockedSuffix + ". The modem will not hand over."
          ]),
          h("button", {
            staticClass: "mm-btn danger",
            attrs: { disabled: this.lockBusy || !!this.pending },
            on: { click: function () { self.unlockCell(); } }
          }, this.lockBusy ? "Unlocking..." : "Unlock")
        ]);
      } else {
        var target = this.pinTarget();
        if (this.lockConfirm && this.lockConfirm.pin) {
          action = h("div", { staticClass: "mm-foot" }, [
            h("span", { staticClass: "mm-hint", staticStyle: { color: "var(--warning)" } },
              "Lock to PCI " + target.pci + "? Network mode switches to " +
              (target.rat === "5g" ? "5G-only" : "4G-preferred") + " until unlocked." +
              (target.scsAssumed ? " SCS " + target.scs + " kHz is assumed from the band." : "") +
              " Auto-reverts in 60s unless kept."),
            h("span", { staticStyle: { flex: "none", display: "flex", gap: "6px" } }, [
              h("button", { staticClass: "mm-btn", on: { click: function () { self.lockConfirm = null; } } }, "Cancel"),
              h("button", {
                staticClass: "mm-btn primary", attrs: { disabled: this.lockBusy || !!this.pending },
                on: { click: function () { self.lockCell(target); } }
              }, this.lockBusy ? "Locking..." : "Lock it")
            ])
          ]);
        } else {
          action = h("div", { staticClass: "mm-foot" }, [
            h("span", { staticClass: "mm-hint" },
              "Pin the modem to the cell it is using now - the safest lock target."),
            h("button", {
              staticClass: "mm-btn primary",
              attrs: { disabled: !target || this.lockBusy || !!this.pending },
              on: { click: function () { self.lockConfirm = { pin: true }; } }
            }, "Lock to this cell")
          ]);
        }
      }
      return h("div", { staticClass: "mm-grp" }, [
        h("div", { staticClass: "mm-grp-h" }, [
          h("span", { staticClass: "mm-grp-t" }, "Current cell"),
          h("span", { staticClass: "mm-hint" }, locked ? "locked" : "serving now")
        ]),
        h("div", { staticClass: "mm-dl" }, rows.map(function (r, i) {
          return h("div", { key: i }, [h("span", { staticClass: "k" }, r[0]), h("b", String(r[1]))]);
        })),
        action
      ]);
    },

    // Nearby-cells scan card. GL's scan_cells is DISRUPTIVE (modem offline up
    // to ~10 minutes), so it never fires without an explicit confirm step, and
    // the empty state is honest that 5G SA exposes no neighbour list at all.
    renderScanCard(h) {
      var self = this;
      var locked = this.lockData && ((this.lockData.lock.l5g || {}).locked ||
                                     (this.lockData.lock.l4g || {}).locked);
      var head = h("div", { staticClass: "mm-grp-h" }, [
        h("span", { staticClass: "mm-grp-t" }, "Nearby cells"),
        this.scan.ts
          ? h("span", { staticClass: "mm-hint" },
              "scanned " + Math.max(1, Math.round((Date.now() - this.scan.ts) / 60000)) + " min ago")
          : h("span", { staticClass: "mm-hint" }, "requires a scan")
      ]);
      var body;
      if (this.scan.running) {
        body = h("div", { staticClass: "mm-empty" },
          "Scanning... the modem is offline until this finishes (up to ~10 minutes). Watch the strip.");
      } else if (this.scan.towers.length) {
        // Our serving carrier's cells float to the very top — those are the ones
        // that can actually work; other carriers' cells almost never will. Match
        // on the serving network NAME (roaming-aware; from sim status) with an
        // MCC+MNC fallback against the active SIM's home PLMN.
        var servingC = this.servingCarrier;
        var simMcc = this.activeSim.mcc, simMnc = this.activeSim.mnc;
        var isOurs = function (t) {
          if (servingC && t.carrier && self.nameOverlap(servingC, t.carrier)) return true;
          return !!simMcc && String(t.mcc) === String(simMcc) && String(t.mnc) === String(simMnc);
        };
        // Then 5G above LTE, then group by carrier (A–Z), then strongest RSRP;
        // cells with no RSRP sink to the bottom of their group. Carrier key
        // mirrors the row's own display fallback (carrier name, else mcc-mnc).
        var ckey = function (t) {
          return (t.carrier || ((t.mcc || "") + "-" + (t.mnc || ""))).toLowerCase();
        };
        var is5g = function (t) { return /5G/.test(t.network_type || "") ? 0 : 1; };
        var sorted = this.scan.towers.slice().sort(function (a, b) {
          var oa = isOurs(a) ? 0 : 1, ob = isOurs(b) ? 0 : 1;
          if (oa !== ob) return oa - ob;   // serving carrier first
          var ra = is5g(a), rb = is5g(b);
          if (ra !== rb) return ra - rb;   // 5G above LTE
          var ca = ckey(a), cb = ckey(b);
          if (ca !== cb) return ca < cb ? -1 : 1;
          if (a.rsrp === undefined && b.rsrp === undefined) return 0;
          if (a.rsrp === undefined) return 1;
          if (b.rsrp === undefined) return -1;
          return b.rsrp - a.rsrp;   // -84 before -95 (strongest first)
        });
        var rows = sorted.map(function (tw, i) {
          var q = tw.rsrp !== undefined ? (tw.rsrp >= -95 ? "good" : (tw.rsrp >= -105 ? "fair" : "poor")) : "none";
          var confirming = self.lockConfirm && self.lockConfirm.scanIdx === i;
          var target = self.scanTarget(tw);
          return h("div", { key: i, staticClass: "mm-scan-row" }, [
            h("span", { staticClass: "mm-scan-badge" }, tw.network_type || "?"),
            h("span", (tw.carrier || ((tw.mcc || "") + "-" + (tw.mnc || ""))) + "  " + (tw.cellid || "")),
            h("span", (/5G/.test(tw.network_type || "") ? "n" : "B") + (tw.band !== undefined ? tw.band : "?") +
              "  ARFCN " + tw.freq + "  PCI " + tw.pci),
            h("span", { style: { color: self.qColor(q) } },
              tw.rsrp !== undefined ? tw.rsrp + " dBm" : ""),
            confirming
              ? h("span", { staticStyle: { display: "flex", gap: "6px" } }, [
                  h("button", { staticClass: "mm-btn", on: { click: function () { self.lockConfirm = null; } } }, "Cancel"),
                  h("button", { staticClass: "mm-btn primary", attrs: { disabled: self.lockBusy || !!self.pending },
                    on: { click: function () { self.lockCell(target); } } },
                    self.lockBusy ? "Locking..." : "Confirm")
                ])
              : h("button", { staticClass: "mm-btn",
                  attrs: { disabled: !!self.pending || self.lockBusy || locked ||
                           (/5G/.test(tw.network_type || "") && tw.scs === undefined) },
                  on: { click: function () { self.lockConfirm = { scanIdx: i }; } } }, "Lock")
          ]);
        });
        body = h("div", rows);
      } else {
        body = h("div", { staticClass: "mm-empty" }, this.scan.error
          ? "Scan failed: " + this.scan.error
          : "5G SA exposes no neighbour list - only the serving cell is visible without a scan, " +
            "and a scan takes the modem offline for up to ~10 minutes.");
      }
      var foot;
      if (!this.scan.running) {
        foot = this.scanConfirm
          ? h("div", { staticClass: "mm-foot" }, [
              h("span", { staticClass: "mm-hint", staticStyle: { color: "var(--warning)" } },
                "Scanning takes the modem OFFLINE for up to ~10 minutes. This connection will drop if it runs over cellular."),
              h("span", { staticStyle: { flex: "none", display: "flex", gap: "6px" } }, [
                h("button", { staticClass: "mm-btn", on: { click: function () { self.scanConfirm = false; } } }, "Cancel"),
                h("button", { staticClass: "mm-btn danger",
                  attrs: { disabled: !!self.pending || self.lockBusy },
                  on: { click: function () { self.scanCells(); } } }, "Scan now")
              ])
            ])
          : h("div", { staticClass: "mm-foot" }, [
              h("span", { staticClass: "mm-hint" }, "Find every cell in range, with lockable details."),
              h("button", { staticClass: "mm-btn primary",
                attrs: { disabled: !!this.pending || this.lockBusy },
                on: { click: function () { self.scanConfirm = true; } } }, "Scan for cells")
            ]);
      }
      return h("div", { staticClass: "mm-grp" }, [head, body, foot].filter(Boolean));
    },

    renderLock(h) {
      if (this.lockLoading && !this.lockData)
        return h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-empty" }, "Reading lock state from the modem...")]);
      if (this.lockError && !this.lockData)
        return h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-empty" }, "Couldn't read lock state: " + this.lockError)]);
      if (!this.lockData)
        return h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-empty" }, "...")]);
      var kids = [
        h("div", { staticStyle: { display: "flex", justifyContent: "space-between", alignItems: "baseline" } }, [
          h("span", { staticClass: "mm-sect" }, "Cell lock"),
          h("button", {
            staticClass: "mm-tab", staticStyle: { fontSize: "11.5px", padding: "2px 0", borderBottom: "0" },
            attrs: { disabled: !!this.pending },
            on: { click: this.fetchLock }
          }, this.lockLoading ? "refreshing..." : "refresh")
        ]),
        (this.pending && this.pending.kind === "cell") ? this.renderRevert(h) : null,
        this.lockError && this.lockData
          ? h("div", { staticClass: "mm-hint", staticStyle: { color: "var(--error)" } }, this.lockError) : null,
        (this.lockData.stale)
          ? h("div", { staticClass: "mm-revert" }, [
              h("div", { staticClass: "mm-revert-row" }, [
                h("span", [
                  "The watchdog reverted a lock, but ", h("b", "GL's stored lock"),
                  " still remembers it - GL may re-apply it later. Clear it to reconcile."
                ]),
                h("button", { staticClass: "mm-btn keep", attrs: { disabled: this.lockBusy },
                  on: { click: this.unlockCell } }, "Clear it")
              ])
            ])
          : null,
        this.renderCurrentCell(h),
        this.renderScanCard(h),
        this.renderRecovery(h)
      ];
      return h("div", { staticClass: "mm-card" }, kids.filter(Boolean));
    },

    renderRecovery(h) {
      return h("div", { staticClass: "mm-grp" }, [
        h("div", { staticClass: "mm-grp-h" }, [
          h("span", { staticClass: "mm-grp-t" }, "Recovery"),
          h("span", { staticClass: "mm-hint" }, "read before locking")
        ]),
        h("div", { staticClass: "mm-hint", staticStyle: { lineHeight: "1.6" } }, [
          "A kept cell lock lives in the modem's own NV (survives reboot, reflash and factory reset) ",
          "and in GL's store. Every lock made here auto-reverts in 60s unless you keep it, and the ",
          "watchdog fires even if this page is closed. If the router ever becomes unreachable over ",
          "the web, the ssh way back is: ", h("b", "ssh root@<router> /usr/sbin/mudimodem-revert panic"),
          " - it unlocks both RATs, resets lock persistence, and restores the known-good bands."
        ]),
        h("div", { staticClass: "mm-hint", staticStyle: { lineHeight: "1.6", marginTop: "8px", color: "var(--warning-hover)" } }, [
          h("b", "Remote sessions: "),
          "applying a lock briefly re-registers the modem, which can drop a remote (Tailscale / VPN) ",
          "connection to this router for a few seconds. It reconnects on its own - if the request ",
          "seems to hang or fail, wait a moment; the lock likely applied and this page will offer to ",
          "keep or revert it once you're back."
        ])
      ]);
    }
  },

  render(h) {
    var self = this, c = this.serving;

    // ---- status strip ----
    var stripKids;
    if (this.hasData) {
      var rsrpColor = this.qColor(this.rsrpQ);
      stripKids = [
        h("div", { staticClass: "mm-trace" }, [
          h("div", { staticStyle: { display: "flex", justifyContent: "space-between", alignItems: "center" } }, [
            h("span", { staticClass: "mm-eyebrow", attrs: {
              title: this.stripFromDaemon()
                ? "Sampled every 4s by the MudiModem collector, last " + this.STRIP_MIN + " minutes"
                : "Live websocket readings since this page opened (collector history unavailable)"
            } }, this.stripFromDaemon() ? "RSRP · last " + this.STRIP_MIN + " min" : "RSRP live"),
            this.renderLockBadges(h)
          ]),
          h("div", { staticClass: "mm-plot" }, [
            h("svg", { attrs: { viewBox: "0 0 320 40", preserveAspectRatio: "none" } }, [
              h("path", { attrs: {
                d: this.tracePath(), fill: "none", stroke: rsrpColor,
                "stroke-width": "1.75", "stroke-linejoin": "round", "stroke-linecap": "round"
              } })
            ])
          ]),
          h("div", { staticClass: "mm-axis" }, [
            h("span", String(this.stripAxisDomain()[0])),
            h("span", (c.mode || "") + (this.servingCarrier ? "  " + this.servingCarrier : "") +
              (this.activeSlot ? "  SIM " + this.activeSlot : "")),
            h("span", this.stripAxisDomain()[1] + " dBm")
          ])
        ]),
        h("div", { staticClass: "mm-read" }, [
          h("div", { staticClass: "mm-rsrp", style: { color: rsrpColor } }, [
            String(c.rsrp), h("span", { staticClass: "u" }, "dBm")
          ]),
          h("div", { staticClass: "mm-facts" }, [
            h("div", [h("span", { staticClass: "k" }, "SINR"),
              h("b", { style: { color: this.qColor(this.sinrQ) } }, c.sinr !== undefined ? String(c.sinr) : "-")]),
            h("div", [h("span", { staticClass: "k" }, "RSRQ"),
              h("b", { style: { color: this.qColor(this.rsrqQ) } }, c.rsrq !== undefined ? String(c.rsrq) : "-")]),
            h("div", [h("span", { staticClass: "k" }, "Band"), h("b", this.bandLabel)])
          ].concat(
            [["BW", c.dl_bandwidth], ["Cell", c.id], ["Ch", c.tx_channel], ["RSSI", c.rssi]]
              .filter(function (f) { return f[1] !== undefined && f[1] !== null && f[1] !== ""; })
              .map(function (f) {
                return h("div", [h("span", { staticClass: "k" }, f[0]), h("b", String(f[1]))]);
              })
          ))
        ])
      ];
    } else if (this.activeRegistered && this.activeSlot) {
      // Registered, but the serving-cell metrics are not in the store yet
      // (4.10.4 moves cell_info off network info). Do not call that "not
      // registered" — status 6 already answered the question.
      stripKids = [h("div", { staticClass: "mm-empty" },
        "SIM " + this.activeSlot + " is registered, but signal readings are not in yet." +
          (this.servingCarrier ? " - " + this.servingCarrier : ""))];
    } else {
      var slot = this.activeSlot;
      stripKids = [h("div", { staticClass: "mm-empty" },
        (slot && this.regKnown)
          ? "SIM " + slot + " (active) is not registered on a network right now" +
            (this.servingCarrier ? " - " + this.servingCarrier : "") + "."
          : "Waiting for the modem's first status push over the websocket...")];
    }
    var strip = h("div", { staticClass: "mm-strip" }, stripKids);

    // ---- tabs ----
    // "tracking" is an in-page tab like the rest — the strip + tab bar stay put;
    // its graph chunk is lazy-loaded into the panel on first open.
    var TABS = [["tracking", "Tracking"], ["sim", "SIM"], ["lock", "Cell lock"],
      ["bands", "Bands"], ["at", "AT console"], ["speedtest", "Speedtest"],
      ["battery", "Battery"], ["config", "Config"], ["lcd", "LCD Display"]];
    var tabs = h("div", { staticClass: "mm-tabs" }, TABS.map(function (t) {
      return h("button", {
        key: t[0], staticClass: "mm-tab" + (self.tab === t[0] ? " on" : ""),
        on: { click: function () {
          if (t[0] === "tracking") self.openTracking();
          else if (t[0] === "speedtest") self.openSpeedtest();
          else if (t[0] === "battery") self.openBattery();
          else self.tab = t[0];
        } }
      }, t[1]);
    }));

    // ---- panel ----
    var panel;
    if (this.tab === "bands") {
      panel = this.renderBands(h);
    } else if (this.tab === "lock") {
      panel = this.renderLock(h);
    } else if (this.tab === "tracking") {
      if (this.trackingComp) {
        // Render the lazy-loaded graph as a child component. `embedded` tells it
        // to drop its own "← Modem" breadcrumb (redundant inside our tab bar).
        panel = h(this.trackingComp, { props: { embedded: true } });
      } else {
        panel = h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-soon" },
          this.trackingErr ? "Couldn't load the graph: " + this.trackingErr
            : "Loading the signal graph…")]);
      }
    } else if (this.tab === "at") {
      if (this.consoleComp) {
        panel = h(this.consoleComp);
      } else {
        panel = h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-soon" },
          this.consoleErr ? "Couldn't load the AT console: " + this.consoleErr
            : "Loading the AT console…")]);
      }
    } else if (this.tab === "sim") {
      panel = this.renderSim(h);
    } else if (this.tab === "config") {
      panel = this.renderConfig(h);
    } else if (this.tab === "speedtest") {
      if (this.speedtestComp) {
        panel = h(this.speedtestComp, { props: { embedded: true } });
      } else {
        panel = h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-soon" },
          this.speedtestErr ? "Couldn't load the speed test: " + this.speedtestErr
            : "Loading the speed test…")]);
      }
    } else if (this.tab === "battery") {
      if (this.batteryComp) {
        panel = h(this.batteryComp, { props: { embedded: true } });
      } else {
        panel = h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-soon" },
          this.batteryErr ? "Couldn't load the battery view: " + this.batteryErr
            : "Loading the battery view…")]);
      }
    } else if (this.tab === "lcd") {
      panel = this.renderLcd(h);
    } else {
      panel = h("div", { staticClass: "mm-card" }, [h("div", { staticClass: "mm-soon" }, "Unknown tab.")]);
    }

    return h("div", { staticClass: "mm" }, [strip, tabs, panel]);
  }
};
