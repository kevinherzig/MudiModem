const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SRC = path.join(__dirname, '..', 'src', 'views', 'mudimodem.js');

// Mirror GL's loader: `const component = eval(res.data)` with `module` in scope.
function loadChunk() {
  const module = { exports: {} };
  const source = fs.readFileSync(SRC, 'utf8');
  return eval(source);
}

// Stub createElement: records (tag, data, children) as a plain tree.
function h(tag, data, children) {
  if (Array.isArray(data) || typeof data === 'string') { children = data; data = {}; }
  return { tag, data: data || {}, children };
}

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.children);
}

// Walk the vnode tree collecting every node for structural assertions.
function walk(node, out) {
  out = out || [];
  if (node == null || typeof node === 'string') return out;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, out)); return out; }
  out.push(node);
  walk(node.children, out);
  return out;
}

// Build a working component instance: data + bound methods + computed getters,
// exactly as Vue would wire them, plus a stub $store feeding the websocket data.
function makeVm(component, statusMap) {
  const vm = Object.assign({}, component.data());
  vm.$store = {
    getters: {
      moduleStatus(name) { return (statusMap && statusMap[name]) || {}; }
    }
  };
  for (const [k, fn] of Object.entries(component.methods || {})) vm[k] = fn.bind(vm);
  for (const [k, fn] of Object.entries(component.computed || {})) {
    Object.defineProperty(vm, k, { get: fn.bind(vm), configurable: true });
  }
  return vm;
}

// Install a window.$rpcRequest stub that records calls and replies from a
// queue of results (or rejects when an Error is queued). Returns the record.
function stubRpc(replies) {
  const calls = [];
  const take = () => replies.shift();
  global.window = {
    $rpcRequest(method, params, opts) {
      calls.push({ method, params, opts });
      const r = take();
      return (r instanceof Error) ? Promise.reject(r) : Promise.resolve(r);
    },
    // Some calls take the SILENT transport ($axios direct, so GL's interceptor
    // can't pop a global banner) — notably the update poll, which is guaranteed
    // to hit nginx mid-restart. Both transports draw from the same reply queue
    // and record in the same shape, so a test doesn't care which one the code
    // picked; a queued Error becomes a rejected request either way.
    $getCookie: () => 'tok',
    $axios: {
      post(url, body, opts) {
        calls.push({ method: body.method, params: body.params, opts });
        const r = take();
        return (r instanceof Error)
          ? Promise.reject(r)
          : Promise.resolve({ data: { result: r } });
      }
    }
  };
  return calls;
}
function unstubRpc() { delete global.window; }

// The strip's history poll goes through $axios directly (not $rpcRequest), so
// GL's global error banner can't fire on a background poll. Stub that path:
// each queued reply is delivered as the JSON-RPC `result`; an Error rejects.
function stubAxios(replies) {
  const calls = [];
  global.window = {
    $getCookie() { return 'tok'; },
    $axios: {
      post(url, body, opts) {
        calls.push({ url, body, opts, params: body.params[3], method: body.params[2] });
        const r = replies.shift();
        return (r instanceof Error) ? Promise.reject(r) : Promise.resolve({ data: { result: r } });
      }
    }
  };
  return calls;
}
// A collector reply: samples spaced `stepMs` apart ending `endT`, rsrp from vals.
function histReply(endT, stepMs, vals, now) {
  const samples = vals.map((v, i) => ({
    t: endT - (vals.length - 1 - i) * stepMs, rsrp: v, slot: '1', mode: 'NR5G-SA'
  }));
  return { samples, events: [], now: now == null ? endT : now };
}

// A realistic websocket snapshot, shaped exactly like the device pushes it
// (captured 2026-07-17; slot 1 = active T-Mobile n71).
const LIVE = {
  'cellular.modems_info': { modems: [{
    bus: 'cpu', name: 'RG650V-NA', type: 0,
    band: { LTE: [2, 4, 66, 71], 'NR-NSA': [41, 71], 'NR-SA': [25, 41, 71, 77, 78] }
  }] },
  'cellular.modems_status': { modems: [{ bus: 'cpu', current_sim_slot: '1' }] },
  'cellular.networks_info': { networks: [
    { slot: '1', bus: 'cpu', cell_info: {
      id: '187461035', band: 71, mode: 'NR5G-SA FDD',
      rsrp: '-101', rsrp_level: 3, rsrq: '-14', rsrq_level: 3,
      sinr: '4', sinr_level: 2, dl_bandwidth: '15MHz', tx_channel: '127490' } },
    { slot: '2', bus: 'cpu', cell_info: { band: 66, mode: 'LTE FDD', rsrp: '-120', rsrp_level: 1 } }
  ] },
  'cellular.sims_info': { sims: [{ slot: '1', mcc: '310', mnc: '260' }] },
  'cellular.sims_status': { sims: [
    { slot: '1', carrier: 'T-Mobile', status: 6 },
    { slot: '2', carrier: 'AT&T', status: 6 }
  ] }
};

// Failover split state, captured live 2026-07-18: slot 1 SELECTED (T-Mobile,
// registered, no data), slot 2 (Belgian 206-01 travel SIM, roaming on AT&T)
// CARRYING DATA. The state GL's UI cannot render.
const SPLIT = {
  'cellular.modems_info': LIVE['cellular.modems_info'],
  'cellular.modems_status': { modems: [{ bus: 'cpu', current_sim_slot: '1', slot_switch_status: 0 }] },
  'cellular.sims_info': { sims: [
    { slot: '1', bus: 'cpu', iccid: '89012601000000000001', imsi: '310260000000001',
      mcc: '310', mnc: '260', phone_number: '15550001234',
      apn_list: ['h2g2', 'fast.t-mobile.com', 'gigsky', 'gigsky'] },
    { slot: '2', bus: 'cpu', iccid: '89320420000000000002', imsi: '206018000000002',
      mcc: '206', mnc: '01', phone_number: '',
      apn_list: ['bicsapn', 'internet.proximus.be'] }
  ] },
  'cellular.sims_status': { sims: [
    { slot: '1', iccid: '89012601000000000001', carrier: 'T-Mobile', status: 6, apn: 'h2g2' },
    { slot: '2', iccid: '89320420000000000002', carrier: 'AT&T', status: 6, apn: 'internet.proximus.be' }
  ] },
  'cellular.networks_status': { networks: [
    // Split state: slot 1 selected but DISCONNECTED (status 2); slot 2 CONNECTED
    // (status 0) and carrying data via failover. status is GL's connection enum
    // {CONNECTED:0, CONNECTING:1, DISCONNECTED:2}, which is what drives the badge.
    { slot: '1', iccid: '89012601000000000001', status: 2, dial_status: 0 },
    { slot: '2', iccid: '89320420000000000002', status: 0, dial_status: 0 }
  ] }
};

test('chunk eval returns the component (not undefined)', () => {
  const c = loadChunk();
  assert.ok(c && typeof c === 'object', 'eval must yield the component object');
});

test('component has no template (runtime-only Vue would fail)', () => {
  const c = loadChunk();
  assert.strictEqual(c.template, undefined, 'template: is forbidden - bundle is runtime-only');
  assert.strictEqual(typeof c.render, 'function', 'must use render(h)');
});

test('component is named for the route', () => {
  assert.strictEqual(loadChunk().name, 'mudimodem');
});

test('renders gracefully with an empty store (no push yet)', () => {
  const c = loadChunk();
  const vm = makeVm(c, {});
  const tree = c.render.call(vm, h);
  assert.strictEqual(tree.tag, 'div');
  assert.match(textOf(tree), /Waiting for the modem/, 'must show an honest empty state');
  assert.match(textOf(tree), /Bands/, 'tabs still render without data');
});

test('reads live data via $store.getters.moduleStatus and renders the serving cell', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /-101/, 'shows live RSRP from the active slot');
  assert.match(txt, /n71/, 'labels the NR band as n71');
  assert.match(txt, /NR5G-SA/, 'shows the serving mode');
  assert.match(txt, /15MHz/, 'uses GL pre-decoded bandwidth (no enum lie)');
});

test('picks the ACTIVE slot, never slot 0/2 by accident', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /-101/, 'slot-1 (T-Mobile n71) RSRP');
  assert.match(txt, /NR5G-SA FDD/, 'shows slot-1 mode');
  // slot-2 is LTE band 66 — its mode must not leak in ("-120" is now an axis label).
  assert.doesNotMatch(txt, /LTE FDD/, 'must NOT show slot-2 (AT&T) cell');
});

test('anchors on the ACTIVE (selected) SIM, never borrows the other slot', () => {
  const c = loadChunk();
  // GL declares SIM1 active (current_sim_slot=1). SIM1 is NOT registered; SIM2
  // (AT&T) is carrying failover data. The strip must show SIM1's not-registered
  // state and NEVER show SIM2's cell (which is GL's SIM1-active/modem-connected split).
  const S = {
    'cellular.modems_info': { modems: [{ bus: 'cpu', name: 'RG650V-NA', type: 0, band: { 'NR-SA': [71] } }] },
    'cellular.modems_status': { modems: [{ bus: 'cpu', current_sim_slot: '1' }] },
    'cellular.networks_info': { networks: [
      { slot: '1', bus: 'cpu' },  // active SIM: no cell (not registered)
      { slot: '2', bus: 'cpu', cell_info: { band: 66, mode: 'LTE FDD', rsrp: '-116', rsrp_level: 1 } }
    ] },
    'cellular.sims_info': { sims: [{ slot: '1', mcc: '310', mnc: '260' }] },
    'cellular.sims_status': { sims: [
      { slot: '1', carrier: '', status: 5 }, { slot: '2', carrier: 'AT&T', status: 6 }
    ] }
  };
  const vm = makeVm(c, S);
  assert.strictEqual(String(vm.activeSlot), '1', 'active SIM stays the selected slot');
  assert.strictEqual(vm.activeRegistered, false, 'active SIM is not registered');
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /SIM 1 \(active\) is not registered/, 'honest not-registered message');
  assert.doesNotMatch(txt, /-116/, 'must NOT show slot-2 RSRP');
  assert.doesNotMatch(txt, /LTE FDD/, 'must NOT show slot-2 cell');
});

// Firmware 4.10.4 (issue #10): network info no longer carries cell_info, and
// the sims_status publication can arrive empty. get_radio normalizes the ubus
// reads back into the shape these computeds already understand. RSRP is not
// registration — status 6 is.
const FW4104 = {
  'cellular.modems_info': { modems: [{ bus: 'cpu', name: 'RG650V-NA', type: 0 }] },
  'cellular.modems_status': { modems: [{ bus: 'cpu', current_sim_slot: 1 }] },
  'cellular.networks_info': { networks: [
    { slot: 1, bus: 'cpu' },
    { slot: 2, bus: 'cpu' }
  ] },
  'cellular.sims_info': {},
  'cellular.sims_status': {}
};
const RADIO_4104 = {
  modem: { bus: 'cpu', name: 'RG650V-NA', type: 0, current_sim_slot: 1 },
  registered: true,
  sims: [
    { slot: 1, status: 6, carrier: 'T-Mobile', mcc: '310', mnc: '260',
      iccid: '8901', apn: 'fast.t-mobile.com' },
    { slot: 2, status: 0 }
  ],
  networks: [
    { slot: 1, bus: 'cpu', status: 0, cell_info: {
      id: 'DF30C', band: 71, mode: 'NR5G-SA', rsrp: -97, rsrq: -11, sinr: 8,
      rsrp_level: 4, sinr_level: 4, rsrq_level: 3,
      dl_bandwidth: '20MHz', tx_channel: 126490 } },
    { slot: 2, bus: 'cpu', status: 2 }
  ]
};

test('registration is SIM status 6, not the presence of RSRP', () => {
  const c = loadChunk();
  const searching = JSON.parse(JSON.stringify(LIVE));
  searching['cellular.sims_status'].sims[0].status = 5;   // searching, but a cell is published
  const vm = makeVm(c, searching);
  assert.strictEqual(vm.activeRegistered, false, 'RSRP does not prove registration');
  assert.strictEqual(vm.hasData, true, 'the strip can still show the reading');
  vm.tab = 'sim';
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /Not registered/, 'slot badge follows status 5');
});

test('status 6 with no cell_info is registered, not the empty-strip banner', () => {
  const c = loadChunk();
  const S = {
    'cellular.modems_info': LIVE['cellular.modems_info'],
    'cellular.modems_status': LIVE['cellular.modems_status'],
    'cellular.networks_info': { networks: [{ slot: '1', bus: 'cpu' }, { slot: '2', bus: 'cpu' }] },
    'cellular.sims_info': LIVE['cellular.sims_info'],
    'cellular.sims_status': { sims: [
      { slot: '1', carrier: 'T-Mobile', status: 6 },
      { slot: '2', status: 0 }
    ] }
  };
  const vm = makeVm(c, S);
  assert.strictEqual(vm.activeRegistered, true);
  assert.strictEqual(vm.hasData, false);
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /SIM 1 is registered, but signal readings are not in yet/);
  assert.match(txt, /T-Mobile/);
  assert.doesNotMatch(txt, /not registered/);
});

test('a numeric-string SIM status still counts as registered', () => {
  const c = loadChunk();
  const S = JSON.parse(JSON.stringify(LIVE));
  S['cellular.sims_status'].sims[0].status = '6';
  S['cellular.sims_status'].sims[1].status = '5';
  const vm = makeVm(c, S);
  assert.strictEqual(vm.activeRegistered, true);
  assert.strictEqual(vm.slotCards[0].reg, 6);
  assert.strictEqual(vm.slotCards[0].present, true);
  assert.strictEqual(vm.slotCards[1].present, true);
  assert.strictEqual(vm.slotCards[1].reg, 5);
});

test('4.10.4: empty sims_status + cell_info-less network use the get_radio snapshot', () => {
  const c = loadChunk();
  const vm = makeVm(c, FW4104);
  assert.strictEqual(vm.wsNeedsRadio(), true, 'websocket is missing SIM status');
  assert.strictEqual(vm.activeRegistered, false, 'unknown status is not registration');
  assert.strictEqual(vm.slotCards[0].present, false, 'both slots empty before the snapshot');
  assert.strictEqual(vm.slotCards[1].present, false);
  vm.radio = RADIO_4104;
  assert.strictEqual(vm.activeRegistered, true);
  assert.strictEqual(String(vm.activeSlot), '1');
  assert.strictEqual(vm.slotCards[0].present, true);
  assert.strictEqual(vm.slotCards[0].carrier, 'T-Mobile');
  assert.strictEqual(vm.slotCards[0].selected, true);
  assert.strictEqual(vm.slotCards[0].data, true, 'link status 0 is carrying data');
  assert.strictEqual(vm.slotCards[1].present, false, 'slot 2 stays Empty');
  assert.strictEqual(vm.serving.rsrp, -97);
  assert.strictEqual(vm.serving.id, 'DF30C');
  vm.tab = 'sim';
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /-97/, 'strip shows the cell_info RSRP');
  assert.match(txt, /n71/);
  assert.match(txt, /T-Mobile/);
  assert.match(txt, /Empty/);
  assert.doesNotMatch(txt, /not registered/);
});

test('4.10.4: websocket cell wins over a conflicting get_radio cell', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.radio = {
    modem: { bus: 'cpu', current_sim_slot: '2' },
    sims: [{ slot: '2', status: 6, carrier: 'AT&T' }],
    networks: [{ slot: '2', bus: 'cpu', status: 0,
      cell_info: { rsrp: -50, band: 66, mode: 'LTE', id: 'OTHER' } }]
  };
  assert.strictEqual(vm.wsNeedsRadio(), false, 'a complete 4.8 store does not poll');
  assert.strictEqual(String(vm.activeSlot), '1');
  assert.strictEqual(vm.serving.rsrp, '-101');
  assert.strictEqual(vm.serving.id, '187461035');
  const txt = textOf(c.render.call(vm, h));
  assert.doesNotMatch(txt, /-50/);
});

test('flat modem websocket (no .modems wrapper) still resolves the active slot', () => {
  const c = loadChunk();
  const S = {
    'cellular.modems_info': { bus: 'cpu', name: 'RG650V-NA', type: 0 },
    'cellular.modems_status': { bus: 'cpu', current_sim_slot: '1' },
    'cellular.networks_info': { networks: [{ slot: '1', bus: 'cpu', cell_info: {
      band: 71, mode: 'NR5G-SA', rsrp: '-101', rsrp_level: 3 } }] },
    'cellular.sims_info': { sims: [{ slot: '1', mcc: '310', mnc: '260' }] },
    'cellular.sims_status': { sims: [{ slot: '1', status: '6', carrier: 'T-Mobile' }] }
  };
  const vm = makeVm(c, S);
  assert.strictEqual(vm.wsNeedsRadio(), false);
  assert.strictEqual(String(vm.activeSlot), '1');
  assert.strictEqual(vm.activeRegistered, true);
  assert.match(textOf(c.render.call(vm, h)), /-101/);
});

test('get_radio is polled only when the websocket cannot answer', async () => {
  const c = loadChunk();
  const live = makeVm(c, LIVE);
  const liveCalls = stubAxios([RADIO_4104]);
  try {
    const skipped = await live.fetchRadio();
    assert.strictEqual(skipped, null);
    assert.strictEqual(liveCalls.length, 0, '4.8 store must not call get_radio');
    assert.strictEqual(live.radio, null);
  } finally { unstubRpc(); }

  const vm = makeVm(c, FW4104);
  const calls = stubAxios([RADIO_4104]);
  try {
    const res = await vm.fetchRadio();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].method, 'get_radio');
    assert.deepStrictEqual(calls[0].params, {});
    assert.strictEqual(res.registered, true);
    assert.strictEqual(vm.activeRegistered, true);
    assert.strictEqual(vm.serving.rsrp, -97);
  } finally { unstubRpc(); }
});

test('radio poll arms on an incomplete store and clears on stop', () => {
  const c = loadChunk();
  const vm = makeVm(c, FW4104);
  stubAxios([RADIO_4104]);
  try {
    vm.startRadioPoll();
    assert.ok(vm.radioTimer, 'poll armed when the websocket is incomplete');
    vm.stopRadioPoll();
    assert.strictEqual(vm.radioTimer, null);
  } finally {
    vm.stopRadioPoll();
    unstubRpc();
  }
});

test('shows the active SIM when it IS registered, with carrier label', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);   // slot 1 = T-Mobile n71, registered
  assert.strictEqual(String(vm.activeSlot), '1', 'active = selected slot');
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /-101/, 'shows slot-1 n71');
  assert.match(txt, /T-Mobile/, 'labels T-Mobile');
  assert.doesNotMatch(txt, /LTE FDD/, 'does not show slot-2');
});

test('quality colour comes from GL levels, mapped to GL ramp tokens', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  // rsrp_level 3 -> good -> --info-hover ; sinr_level 2 -> fair -> --warning
  const nodes = walk(c.render.call(vm, h));
  const styled = nodes.filter((n) => n.data && n.data.style && n.data.style.color)
    .map((n) => n.data.style.color);
  assert.ok(styled.includes('var(--info-hover)'), 'rsrp level 3 -> good ramp token');
  assert.ok(styled.includes('var(--warning)'), 'sinr level 2 -> fair ramp token');
});

test('strip facts row carries the moved diagnostics fields (Cell/Channel/BW/RSSI)', () => {
  const c = loadChunk();
  // Clone LIVE and add an RSSI reading to the active slot's cell_info.
  const withRssi = JSON.parse(JSON.stringify(LIVE));
  withRssi['cellular.networks_info'].networks[0].cell_info.rssi = '-70';
  const vm = makeVm(c, withRssi);
  vm.tab = 'bands';                 // NOT diag/tracking — isolate the strip as the source
  const nodes = walk(c.render.call(vm, h));
  const facts = nodes.find((n) => n.data.staticClass === 'mm-facts');
  assert.ok(facts, 'strip facts row renders');
  const txt = textOf(facts);
  assert.match(txt, /Cell/, 'Cell label present in strip');
  assert.match(txt, /187461035/, 'Cell id from serving cell');
  assert.match(txt, /Ch/, 'Channel label present');
  assert.match(txt, /127490/, 'ARFCN from serving cell');
  assert.match(txt, /15MHz/, 'bandwidth from serving cell');
  assert.match(txt, /RSSI/, 'RSSI label present');
  assert.match(txt, /-70/, 'RSSI value from serving cell');
});

test('strip is inert: no Tracking link, no click handler on the trace', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  const nodes = walk(c.render.call(vm, h));
  const trace = nodes.find((n) => n.data.staticClass === 'mm-trace');
  assert.ok(trace, 'trace block still renders');
  assert.ok(!(trace.data.on && trace.data.on.click), 'trace has no click handler');
  assert.ok(!(trace.data.attrs && trace.data.attrs.title), 'trace has no Open Tracking title');
  assert.doesNotMatch(textOf(trace), /↗/, 'no "Tracking ↗" affordance in the strip');
});

// ---- Strip trace is fed by the collector daemon (get_history) ----

test('strip history: first fetch asks for a window, the next rides on since', async () => {
  const calls = stubAxios([histReply(1000000, 4000, [-95, -94, -93]),
                           histReply(1012000, 4000, [-92, -91])]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    assert.strictEqual(calls[0].method, 'get_history', 'goes to get_history');
    assert.strictEqual(calls[0].params.window_ms, vm.STRIP_MIN * 60000, 'window as a DURATION');
    assert.ok(!('since' in calls[0].params), 'no browser-computed absolute cutoff');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(vm.hist.length, 3, 'samples land in hist');
    assert.strictEqual(vm.histLastT, 1000000, 'cursor is the newest sample');
    vm.fetchStripHistory();
    assert.strictEqual(calls[1].params.since, 1000000, 'poll is incremental from the cursor');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(vm.hist.length, 5, 'the new tail is appended, not replaced');
    assert.deepStrictEqual(vm.hist.map((p) => p.v), [-95, -94, -93, -92, -91], 'in order');
  } finally { unstubRpc(); }
});

test('strip history: samples with no RSRP are dropped but still advance the cursor', async () => {
  const reply = histReply(500000, 4000, [-95, -94]);
  reply.samples.push({ t: 508000, rsrp: null }, { t: 512000, rsrp: null });
  const calls = stubAxios([reply]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(vm.hist.length, 2, 'out-of-service samples are not plotted');
    assert.strictEqual(vm.histLastT, 512000, 'cursor still moved past them (no refetch loop)');
  } finally { unstubRpc(); }
});

test('strip history: the window is trimmed on the BOX clock, not the browser', async () => {
  // Box clock is deliberately ~1h behind the browser: an absolute browser cutoff
  // would discard everything. STRIP_MIN of box-time history must survive.
  const boxNow = Date.now() - 3600000;
  const calls = stubAxios([histReply(boxNow, 60000, [-95, -94, -93, -92, -91])]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(vm.hist.length, 5, 'all 5 minutes of box-time history kept');
    assert.ok(Math.abs(vm.stripEnd() - boxNow) < 5000, 'stripEnd tracks the box clock');
    assert.ok(vm.stripFromDaemon(), 'and the strip draws from the daemon');
  } finally { unstubRpc(); }
});

test('strip trace: daemon points are plotted on a real-time x-axis', async () => {
  const boxNow = 2000000;
  const calls = stubAxios([histReply(boxNow, 60000, [-120, -80])]);   // 1 min apart, floor + ceil
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    const d = vm.tracePath();
    const pts = d.split(/(?=[ML])/).map((s) => s.slice(1).split(',').map(Number));
    assert.strictEqual(pts.length, 2, 'two points');
    assert.strictEqual(pts[0][1], 40, 'floor RSRP sits on the bottom of the 40px box');
    assert.strictEqual(pts[1][1], 0, 'ceiling RSRP on the top');
    // 15-minute window, 320px wide: a sample 1 minute old is 1/15 of the way back.
    assert.ok(pts[1][0] > pts[0][0], 'newer sample is to the right');
    assert.ok(pts[1][0] > 300, 'the newest sample sits at the right edge');
    assert.ok(Math.abs((pts[1][0] - pts[0][0]) - 320 / 15) < 2, 'spacing is time-proportional');
  } finally { unstubRpc(); }
});

test('strip domain: expands for strong RSRP instead of pinning to −80', async () => {
  const boxNow = 2500000;
  // −72 → −65: under the old fixed −120…−80 both points clamped to y=0 (top).
  const calls = stubAxios([histReply(boxNow, 60000, [-72, -65])]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(vm.stripAxisDomain(), [-120, -65], 'ceiling expands to strongest');
    const d = vm.tracePath();
    const pts = d.split(/(?=[ML])/).map((s) => s.slice(1).split(',').map(Number));
    assert.strictEqual(pts.length, 2);
    assert.ok(pts[0][1] > pts[1][1], 'stronger sample is higher on the strip');
    assert.ok(pts[0][1] - pts[1][1] > 2, 'the 7 dB swing is visible, not collapsed');
    assert.strictEqual(pts[1][1], 0, 'the strongest sample still sits at the top edge');
    const axis = walk(c.render.call(vm, h))
      .filter((n) => n.data && n.data.staticClass === 'mm-axis');
    assert.ok(axis.length, 'axis row present');
    const axisTxt = textOf(axis[0]);
    assert.match(axisTxt, /^-120/, 'floor label still the field-test base');
    assert.match(axisTxt, /-65 dBm/, 'ceiling label tracks the expanded domain');
  } finally { unstubRpc(); }
});

test('strip domain: in-range samples keep the fixed −120…−80 base', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.trace = [-100, -95, -90];
  assert.deepStrictEqual(vm.stripAxisDomain(), [-120, -80]);
});

test('strip trace: a hole in the history breaks the line instead of bridging it', async () => {
  const boxNow = 3000000;
  const reply = histReply(boxNow, 4000, [-95, -94]);
  // an older pair, separated from the pair above by a 5-minute outage
  reply.samples.unshift({ t: boxNow - 300000, rsrp: -90 }, { t: boxNow - 296000, rsrp: -91 });
  const calls = stubAxios([reply]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    const d = vm.tracePath();
    assert.strictEqual((d.match(/M/g) || []).length, 2, 'the gap starts a new subpath');
    assert.strictEqual((d.match(/L/g) || []).length, 2, 'each side of the gap is still a line');
  } finally { unstubRpc(); }
});

test('strip trace: falls back to the websocket trace when the daemon has nothing', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.trace = [-100, -95, -90];
  assert.strictEqual(vm.stripFromDaemon(), false, 'no daemon history');
  const d = vm.tracePath();
  assert.ok(d.startsWith('M'), 'still draws');
  assert.strictEqual((d.match(/[ML]/g) || []).length, 3, 'all three websocket points');
  const eyebrow = walk(c.render.call(vm, h))
    .find((n) => n.data.staticClass === 'mm-eyebrow');
  assert.strictEqual(textOf(eyebrow), 'RSRP live', 'labelled as the live fallback');
});

test('strip trace: the eyebrow names the daemon window once history is in', async () => {
  const calls = stubAxios([histReply(4000000, 4000, [-95, -94, -93])]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    const eyebrow = walk(c.render.call(vm, h))
      .find((n) => n.data.staticClass === 'mm-eyebrow');
    assert.strictEqual(textOf(eyebrow), 'RSRP · last 15 min', 'window is named');
    assert.match(eyebrow.data.attrs.title, /collector/, 'tooltip credits the collector');
  } finally { unstubRpc(); }
});

test('strip history: a failed poll keeps the points already held', async () => {
  const calls = stubAxios([histReply(5000000, 4000, [-95, -94]), new Error('boom')]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(vm.hist.length, 2, 'first load ok');
    vm.fetchStripHistory();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(vm.hist.length, 2, 'the failed poll changed nothing');
    assert.strictEqual(vm.histFetching, false, 'and released the in-flight latch');
  } finally { unstubRpc(); }
});

test('strip history: only one fetch is in flight at a time', () => {
  const calls = stubAxios([histReply(6000000, 4000, [-95]), histReply(6004000, 4000, [-94])]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.fetchStripHistory();
    vm.fetchStripHistory();            // poll fires while the load is still out
    assert.strictEqual(calls.length, 1, 'the second call is dropped, not queued');
  } finally { unstubRpc(); }
});

test('strip history: startStripPoll arms a repeating poll, stop clears it', () => {
  const calls = stubAxios([histReply(7000000, 4000, [-95])]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.startStripPoll();
    assert.strictEqual(calls.length, 1, 'fetches immediately');
    assert.ok(vm.histTimer, 'and arms the interval');
    vm.stopStripPoll();
    assert.strictEqual(vm.histTimer, null, 'teardown clears it');
  } finally { unstubRpc(); }
});

// ---- Banner mode-lock + tower-lock badges ----
// The badges live on the always-visible strip and read this.bands (get_bands),
// which carries meta.mode and meta.lock. They render only once bands has loaded.
function bannerBadges(c, vm) {
  return walk(c.render.call(vm, h))
    .filter((n) => n.data.staticClass && /\bmm-lockbadge\b/.test(n.data.staticClass));
}

test('banner badges: idle state shows muted Auto + Unlocked', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.bands = { meta: { mode: 'AUTO' } };            // no lock
  const badges = bannerBadges(c, vm);
  assert.equal(badges.length, 2, 'two badges render once bands loaded');
  assert.equal(textOf(badges[0]), 'Auto');
  assert.doesNotMatch(badges[0].data.staticClass, /\bmode\b/, 'Auto is muted (no active class)');
  assert.match(textOf(badges[1]), /Unlocked/);
  assert.doesNotMatch(badges[1].data.staticClass, /\block\b/, 'Unlocked is muted');
});

test('banner badges: 4G-only and 5G-only turn the mode badge active', () => {
  const c = loadChunk();
  let vm = makeVm(c, LIVE); vm.bands = { meta: { mode: 'LTE' } };
  assert.equal(textOf(bannerBadges(c, vm)[0]), '4G only');
  assert.match(bannerBadges(c, vm)[0].data.staticClass, /\bmode\b/, 'restriction marks the mode badge active');
  vm = makeVm(c, LIVE); vm.bands = { meta: { mode: 'NR5G' } };
  assert.equal(textOf(bannerBadges(c, vm)[0]), '5G only');
});

test('banner badges: active tower lock shows lock glyph + RAT/band + full tooltip', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.bands = { meta: { mode: 'AUTO', lock: { active: true, rat: '4g', band: 12, pci: 242 } } };
  const tower = bannerBadges(c, vm)[1];
  assert.match(textOf(tower), /LTE B12/, 'compact RAT + band label');
  assert.match(tower.data.staticClass, /\block\b/, 'locked marks the tower badge active');
  assert.match(tower.data.attrs.title, /LTE B12 \/ PCI 242/, 'full lock label in the tooltip');
});

test('banner badges: hidden until bands load (never a false Unlocked)', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);                       // vm.bands stays null
  assert.equal(bannerBadges(c, vm).length, 0, 'no badge asserted before get_bands returns');
});

test('banner badges: clicking jumps to the owning tab', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.bands = { meta: { mode: 'AUTO', lock: { active: true, rat: '4g', band: 12, pci: 242 } } };
  const badges = bannerBadges(c, vm);
  badges[0].data.on.click();
  assert.equal(vm.tab, 'bands', 'mode badge opens Bands');
  badges[1].data.on.click();
  assert.equal(vm.tab, 'lock', 'tower badge opens Cell lock');
});

test('mounted() proactively fetches get_bands so the badges have data on any tab', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  let fetched = 0;
  vm.fetchBands = function () { fetched++; };
  vm.loadTracking = function () {};
  c.mounted.call(vm);
  assert.equal(fetched, 1, 'mounted loads the band/lock model up front');
});

test('Diagnostics tab is gone; Tracking is first and the default', () => {
  const c = loadChunk();
  assert.strictEqual(c.data().tab, 'tracking', 'default landing tab is Tracking');
  const vm = makeVm(c, LIVE);
  const tabLabels = walk(c.render.call(vm, h))
    .filter((n) => n.data.staticClass && /\bmm-tab\b/.test(n.data.staticClass))
    .map(textOf);
  assert.strictEqual(tabLabels[0], 'Tracking', 'Tracking is the first tab');
  assert.ok(!tabLabels.includes('Diagnostics'), 'no Diagnostics tab');
});

test('mounted() fetches the tracking chunk on landing', () => {
  const c = loadChunk();
  assert.strictEqual(typeof c.mounted, 'function', 'component has a mounted hook');
  const vm = makeVm(c, LIVE);       // tab defaults to 'tracking'
  let called = 0;
  vm.loadTracking = function () { called++; };
  c.mounted.call(vm);
  assert.strictEqual(called, 1, 'mounted calls loadTracking when landing on Tracking');
});

// Bands with a seeded SA selection (as fetchBands would set after get_bands).
function bandsVm(c, override) {
  const vm = makeVm(c, LIVE);
  vm.tab = 'bands';
  vm.bands = Object.assign({
    supported: { sa: [71, 41, 78], nsa: [71, 41], LTE: [66, 12] },
    config: { enable: true, mode: 0, sa: [71], nsa: [], LTE: [] },
    policy: { sa: [41, 71], nsa: [41, 71], LTE: [12, 66] },
    capability: { sa: [71], nsa: [], LTE: [12, 66] },
    meta: { bus: 'cpu', slot: '1', plmn: '310260', sub_id: 1, plmn_matched: true, mode: 'AUTO' }
  }, override || {});
  // seed selections + mode exactly as fetchBands does
  vm.sel = { sa: vm.seedFor('sa'), nsa: vm.seedFor('nsa'), LTE: vm.seedFor('LTE') };
  vm.selMode = (vm.bands.meta && vm.bands.meta.mode) || 'AUTO';
  return vm;
}
function chips(c, vm) {
  return walk(c.render.call(vm, h)).filter((n) => n.data.staticClass && /mm-band/.test(n.data.staticClass));
}
function chip(cs, b) { return cs.find((n) => textOf(n.children[0]) === b); }

test('SA band chips are interactive: selected / permitted / blocked', () => {
  const c = loadChunk();
  const vm = bandsVm(c);              // selSA seeded to [71]
  const cs = chips(c, vm);
  assert.ok(cs.length >= 6, 'renders a chip per supported band');
  // n71 in policy AND selected -> sel; n41 in policy not selected -> unsel;
  // n78 not in policy -> blocked (and not clickable).
  assert.match(chip(cs, 'n71').data.staticClass, /\bsel\b/, 'n71 selected');
  assert.match(chip(cs, 'n41').data.staticClass, /\bunsel\b/, 'n41 permitted, not selected');
  assert.match(chip(cs, 'n78').data.staticClass, /\bblocked\b/, 'n78 blocked by policy');
  assert.ok(chip(cs, 'n41').data.on && chip(cs, 'n41').data.on.click, 'permitted chip is clickable');
  assert.ok(!(chip(cs, 'n78').data.on && chip(cs, 'n78').data.on.click), 'blocked chip is NOT clickable');
});

test('toggleBand edits the selection and Apply reflects change/empty', () => {
  const c = loadChunk();
  const vm = bandsVm(c);
  assert.strictEqual(vm.changed('sa'), false, 'no change initially (matches config)');
  vm.toggleBand('sa', 41);            // add n41 -> widening (safe)
  assert.deepStrictEqual(vm.sel.sa.slice().sort(), [41, 71], 'n41 added');
  assert.strictEqual(vm.changed('sa'), true, 'now changed');
  vm.toggleBand('sa', 71); vm.toggleBand('sa', 41);
  assert.deepStrictEqual(vm.sel.sa, [], 'emptied');
  // Apply must be disabled when an edited group has zero bands (would drop it).
  assert.ok(vm.emptyChange(), 'empty edit flagged');
  const applyBtn = walk(c.render.call(vm, h)).find(
    (n) => n.data.staticClass && /mm-btn primary/.test(n.data.staticClass));
  assert.ok(applyBtn.data.attrs.disabled, 'Apply disabled when a group is emptied');
});

test('per-group All / None / Invert act on the selectable (permitted) bands', () => {
  const c = loadChunk();
  const vm = bandsVm(c);              // policy.sa = [41,71]; sel.sa = [71]
  vm.selectAll('sa');
  assert.deepStrictEqual(vm.sel.sa.slice().sort(), [41, 71], 'All = every permitted band');
  vm.selectNone('sa');
  assert.deepStrictEqual(vm.sel.sa, [], 'None clears');
  vm.sel.sa = [71];
  vm.invertSel('sa');
  assert.deepStrictEqual(vm.sel.sa, [41], 'Invert toggles permitted membership (71 out, 41 in)');
});

test('LTE and NSA are interactive too, seeded and selectable', () => {
  const c = loadChunk();
  const vm = bandsVm(c);              // config.LTE=[]/nsa=[], policy fills the seed
  assert.deepStrictEqual(vm.sel.LTE.slice().sort(), [12, 66], 'LTE seeded from policy when config empty');
  assert.deepStrictEqual(vm.sel.nsa.slice().sort(), [41, 71], 'NSA seeded from policy when config empty');
  assert.strictEqual(vm.selectable('LTE', 12), true, 'permitted LTE band selectable');
  assert.strictEqual(vm.selectable('nsa', 41), true, 'permitted NSA band selectable');
});

test('network mode selector: seeded, changeable, feeds Apply payload', () => {
  const c = loadChunk();
  const vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true } });
  assert.strictEqual(vm.selMode, 'NR5G', 'seeded from meta.mode');
  assert.strictEqual(vm.modeChanged(), false, 'no change initially');
  vm.setMode('AUTO');
  assert.strictEqual(vm.modeChanged(), true, 'mode change detected');
  assert.strictEqual(vm.changedAny(), true, 'Apply enabled by a mode change alone');
  // the mode segmented control renders with the current option marked
  const nodes = walk(c.render.call(vm, h));
  const on = nodes.filter((n) => n.data.staticClass && /mm-seg-b on/.test(n.data.staticClass));
  assert.strictEqual(on.length, 1, 'exactly one mode option marked active');
});

test('mode gate: NSA is off unless Auto; SA off under 4G-only', () => {
  const c = loadChunk();
  // NR5G mode: SA active, NSA + LTE gated off.
  let vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true } });
  assert.strictEqual(vm.ratActive('sa'), true, 'SA active under 5G-only');
  assert.strictEqual(vm.ratActive('nsa'), false, 'NSA needs Auto');
  assert.strictEqual(vm.ratActive('LTE'), false, 'LTE off under 5G-only');
  let txt = textOf(c.render.call(vm, h));
  assert.match(txt, /Off under NR5G mode/, 'shows the mode-gate note');
  // Auto: everything active, no gate.
  vm = bandsVm(c, { meta: { mode: 'AUTO', plmn_matched: true } });
  assert.ok(vm.ratActive('sa') && vm.ratActive('nsa') && vm.ratActive('LTE'), 'all active under Auto');
  assert.doesNotMatch(textOf(c.render.call(vm, h)), /Off under/, 'no gate under Auto');
});

test('blocked band cannot be toggled into the selection', () => {
  const c = loadChunk();
  const vm = bandsVm(c);
  // n78 is not in policy; the UI never wires a click, but guard the model too:
  assert.strictEqual(vm.selectable('sa', 78), false, 'n78 not selectable');
});

test('Bands grid orders NR chips by frequency, low to high', () => {
  const c = loadChunk();
  const vm = bandsVm(c, {
    supported: { sa: [41, 71, 78], nsa: [], LTE: [] },
    config: { enable: true, mode: 0, sa: [71], nsa: [], LTE: [] },
    policy: { sa: [41, 71, 78], nsa: [], LTE: [] },
    capability: { sa: [41, 71, 78], nsa: [], LTE: [] },
    meta: { plmn_matched: true }
  });
  const order = chips(c, vm).map((n) => textOf(n.children[0]));
  // n71=600, n41=2500, n78=3500 -> spectrum order is n71, n41, n78.
  assert.deepStrictEqual(order, ['n71', 'n41', 'n78']);
});

test('revert countdown banner renders with Keep/Revert and locks chips', () => {
  const c = loadChunk();
  const vm = bandsVm(c);
  vm.pending = { remaining: 47, window: 60, applied: { sa: '71:41', lte: '2:66' }, done: false };
  const nodes = walk(c.render.call(vm, h));
  const txt = textOf(nodes);
  assert.match(txt, /Reverting in/, 'shows revert message');
  assert.match(txt, /47s/, 'shows countdown');
  assert.match(txt, /5G-SA n71 n41/, 'summarises applied SA bands');
  assert.match(txt, /LTE B2 B66/, 'summarises applied LTE bands');
  const btns = nodes.filter((n) => n.data.staticClass && /mm-btn/.test(n.data.staticClass))
    .map((n) => textOf(n));
  assert.ok(btns.includes('Keep') && btns.includes('Revert now'), 'Keep + Revert now present');
  // chips must be non-clickable while a revert is pending
  const cs = chips(c, vm);
  assert.ok(cs.every((n) => !(n.data.on && n.data.on.click)), 'chips locked during pending');
  // no Apply button while pending
  assert.ok(!nodes.some((n) => n.data.staticClass && /mm-btn primary/.test(n.data.staticClass)),
    'Apply hidden during pending');
});

test('Tracking is an in-page tab (lazy-loaded graph), not a route change', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.match(src, /gl-sdk4-ui-mudimodem-tracking\.common\.js/, 'lazy-loads the tracking chunk');
  assert.doesNotMatch(src, /\$router\.push\(\s*["']\/mudimodem-tracking/,
    'no longer routes away to the tracking page');
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /Tracking/, 'Tracking tab rendered');
  assert.doesNotMatch(txt, /History/, 'the old "History →" link is removed');
  // Selecting it makes it the active in-page tab, exactly like the others.
  vm.tab = 'tracking';
  const on = walk(c.render.call(vm, h))
    .filter((n) => n.data.staticClass && /\bmm-tab\b/.test(n.data.staticClass)
      && /\bon\b/.test(n.data.staticClass))
    .map(textOf);
  assert.deepStrictEqual(on, ['Tracking'], 'Tracking shows as the active tab (stays in-page)');
  // Before the chunk loads, the panel shows a loading placeholder (no navigation).
  assert.match(textOf(c.render.call(vm, h)), /Loading the signal graph/, 'loading state pre-load');
});

test('loaded tracking chunk renders as an embedded child component', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'tracking';
  const fake = { name: 'mudimodem-tracking', render() {} };
  vm.trackingComp = fake;                 // as loadTracking would set it
  const node = walk(c.render.call(vm, h)).find((n) => n.tag === fake);
  assert.ok(node, 'renders the loaded component object as a child vnode');
  assert.strictEqual(node.data.props.embedded, true, 'passes embedded:true to drop its breadcrumb');
});

test('the write calls target the watchdog-protected methods only', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  // Writes are allowed now, but ONLY through set_bands/confirm/revert_now.
  assert.match(src, /"set_bands"/, 'Apply calls set_bands');
  assert.match(src, /"confirm"/, 'Keep calls confirm');
  assert.match(src, /"revert_now"/, 'Revert now calls revert_now');
  // The page must never speak raw AT or hit the modem object directly.
  assert.doesNotMatch(src, /get_result_AT|modem\.CPU\.AT|QNWPREFCFG/,
    'the chunk must never issue raw AT — writes go through the backend');
});

// ---- Cell-lock tab ----

const LOCKDATA_UNLOCKED = {
  lock: { l4g: { locked: false }, l5g: { locked: false }, save_ctrl: { raw: '0,0', s4g: 0, s5g: 0 } },
  gl: { locked: false, tower: null },
  serving: { rat: 'NR5G-SA', pci: 516, arfcn: 127490, band: 71, cell_id: '18B1AE035' },
  stale: false, pending_kind: null,
  meta: { sub_id: 1, slot: '1', plmn: '310260', plmn_matched: true }
};

test('lock tab: unlocked state renders serving cell + Lock button', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  const tree = component.render.call(vm, h);
  const text = textOf(tree);
  assert.match(text, /PCI/);
  assert.match(text, /516/);
  assert.match(text, /127490/);
  assert.match(text, /Lock to this cell/);
});

test('lock tab: locked state shows Locked badge + Unlock, no Lock button', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.lockData.lock.l5g = { locked: true, pci: 516, freq: 127490, scs: 15, band: 71 };
  vm.lockData.gl = { locked: true, tower: { cellid: 'X', pci: 516 } };
  const text = textOf(component.render.call(vm, h));
  assert.match(text, /Locked/);
  assert.match(text, /Unlock/);
  assert.doesNotMatch(text, /Lock to this cell/);
});

test('lock tab: GL-only-locked state falls back to gl.tower, never shows literal "undefined"', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  // Both AT-side locks read unlocked, but GL's store says locked (the
  // documented GL/AT disagreement) — only gl.tower carries the details.
  vm.lockData.lock.l4g = { locked: false };
  vm.lockData.lock.l5g = { locked: false };
  vm.lockData.gl = {
    locked: true,
    tower: { cellid: 'X', network_type: 'NR5G', pci: 516, freq: 127490, scs: 15, band: 71 }
  };
  const text = textOf(component.render.call(vm, h));
  assert.match(text, /516/, 'PCI comes from gl.tower');
  assert.match(text, /127490/, 'ARFCN comes from gl.tower');
  assert.doesNotMatch(text, /undefined/, 'never renders the literal word "undefined"');
  assert.match(text, /Unlock/, 'Unlock is still offered');
});

test('lock tab: pin target derives from serving cell with SCS default', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  const t = vm.pinTarget();
  assert.equal(t.rat, '5g');
  assert.equal(t.pci, 516);
  assert.equal(t.freq, 127490);
  assert.equal(t.band, 71);
  assert.equal(t.scs, 15);          // n71 default, 3GPP TS 38.104
  assert.equal(t.scsAssumed, true); // no scan result to confirm it
});

test('lock tab: pin target prefers a scan-confirmed SCS over the band default', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));   // serving pci 516, arfcn 127490, band 71
  // A scan row for this exact pci+arfcn with a DIFFERENT scs than the n71
  // default (15) — the scan reading must win, and be marked unassumed.
  vm.scan = { towers: [{ pci: 516, freq: 127490, scs: 30 }], running: false, error: '', ts: 0 };
  const t = vm.pinTarget();
  assert.equal(t.scs, 30, 'scan-confirmed scs overrides the band default');
  assert.equal(t.scsAssumed, false, 'not flagged as assumed when scan confirms it');
});

test('lock tab: pin target refuses an unknown NR band rather than guess SCS', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.lockData.serving.band = 999;   // not in SCS_DEFAULT, and no scan match below
  vm.scan = { towers: [], running: false, error: '', ts: 0 };
  const t = vm.pinTarget();
  assert.strictEqual(t, null, 'refuses to build a lock target rather than guess an unknown band\'s SCS');
});

test('lock tab: cell pending banner renders on lock tab, not bands tab', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.pending = { kind: 'cell', remaining: 42, window: 60,
                 applied: { rat: '5g', pci: 516, freq: 127490 } };
  const text = textOf(component.render.call(vm, h));
  assert.match(text, /42s/);
  assert.match(text, /Revert now/);
});

test('bands tab: cell pending does NOT paint the bands banner', () => {
  const component = loadChunk();
  // Use a fully-populated bands model (bandsLoading:false, valid bands shape)
  // so renderBands actually reaches the `pending.kind !== "cell"` gate instead
  // of short-circuiting on the loading guard — otherwise this test would pass
  // even if the gate itself were deleted.
  const vm = bandsVm(component);
  vm.pending = { kind: 'cell', remaining: 42, window: 60, applied: {} };
  const text = textOf(component.render.call(vm, h));
  assert.doesNotMatch(text, /42s/);
});

// ---- Nearby-cells scan card ----

test('lock tab: scan card empty state is honest about SA + disruption', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  const text = textOf(component.render.call(vm, h));
  assert.match(text, /no neighbour list/i);
  assert.match(text, /offline/i);
  assert.match(text, /Scan for cells/);
});

test('lock tab: scan results float the serving carrier first, then A–Z, then strongest RSRP', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);   // active SIM = T-Mobile (slot 1)
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.scan = { running: false, error: '', ts: 1, towers: [
    // AT&T's strongest cell beats every T-Mobile cell on raw RSRP, but T-Mobile is
    // the serving carrier so its cells float to the top regardless — other
    // carriers' cells almost never work.
    { network_type: 'LTE', carrier: 'AT&T', pci: 89, freq: 5330, band: 66, cellid: 'ATT_HI', strength: 4, rsrp: -80 },
    { network_type: 'LTE', carrier: 'AT&T', pci: 4,  freq: 975,  band: 12, cellid: 'ATT_LO', strength: 3, rsrp: -102 },
    // Two T-Mobile cells: the weaker one must still outrank all of AT&T, and
    // within T-Mobile the stronger RSRP comes first.
    { network_type: 'LTE', carrier: 'T-Mobile', pci: 115, freq: 5035, band: 12, cellid: 'TMO_LO', strength: 2, rsrp: -108 },
    { network_type: 'LTE', carrier: 'T-Mobile', pci: 130, freq: 5110, band: 71, cellid: 'TMO_HI', strength: 4, rsrp: -96 }
  ] };
  const text = textOf(component.render.call(vm, h));
  assert.ok(text.indexOf('TMO_LO') < text.indexOf('ATT_HI'),
    'serving carrier (T-Mobile) cells float above every other carrier, even a weaker one');
  assert.ok(text.indexOf('TMO_HI') < text.indexOf('TMO_LO'), 'within the serving carrier, strongest RSRP first');
  assert.ok(text.indexOf('ATT_HI') < text.indexOf('ATT_LO'), 'within a carrier, strongest RSRP first');
  const lockBtns = walk(component.render.call(vm, h)).filter((n) => n.tag === 'button' && textOf(n) === 'Lock');
  assert.equal(lockBtns.length, 4);
});

test('lock tab: within a carrier, 5G cells float above LTE even when LTE is stronger', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);   // active SIM = T-Mobile (slot 1)
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.scan = { running: false, error: '', ts: 1, towers: [
    // T-Mobile LTE has the stronger RSRP, but the T-Mobile 5G cell still sorts
    // first — 5G outranks LTE within the serving carrier.
    { network_type: 'LTE',  carrier: 'T-Mobile', pci: 115, freq: 5035, band: 12, cellid: 'TMO_LTE', scs: undefined, rsrp: -88 },
    { network_type: 'NR5G', carrier: 'T-Mobile', pci: 130, freq: 519000, band: 71, cellid: 'TMO_5G', scs: 30, rsrp: -101 },
    // Non-serving carrier stays below both, and 5G-over-LTE holds there too.
    { network_type: 'LTE',  carrier: 'AT&T', pci: 4,  freq: 975,  band: 12, cellid: 'ATT_LTE', rsrp: -80 },
    { network_type: 'NR5G', carrier: 'AT&T', pci: 89, freq: 520000, band: 66, cellid: 'ATT_5G', scs: 30, rsrp: -95 }
  ] };
  const text = textOf(component.render.call(vm, h));
  assert.ok(text.indexOf('TMO_5G') < text.indexOf('TMO_LTE'),
    'serving-carrier 5G floats above serving-carrier LTE despite weaker RSRP');
  assert.ok(text.indexOf('TMO_LTE') < text.indexOf('ATT_5G'),
    'all serving-carrier cells stay above every other carrier');
  assert.ok(text.indexOf('ATT_5G') < text.indexOf('ATT_LTE'), 'within AT&T, 5G floats above LTE too');
});

test('lock tab: pending interlock disables Scan and every scan-row Lock button', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.scan = { running: false, error: '', ts: 1, towers: [
    { network_type: 'NR5G', pci: 99, freq: 520000, band: 41, scs: 30, cellid: 'A', strength: 2, rsrp: -101 },
    { network_type: 'NR5G', pci: 516, freq: 127490, band: 71, scs: 15, cellid: 'B', strength: 4, rsrp: -98 }
  ] };
  // An active revert countdown from an EARLIER experiment (band or cell) - the
  // interlock this covers is "one experiment at a time", regardless of kind.
  vm.pending = { kind: 'cell', remaining: 30, window: 60, applied: {} };
  const tree = component.render.call(vm, h);
  const nodes = walk(tree);
  const scanBtn = nodes.find((n) => n.tag === 'button' && textOf(n) === 'Scan for cells');
  assert.ok(scanBtn, 'Scan for cells button still renders');
  assert.ok(scanBtn.data.attrs && scanBtn.data.attrs.disabled,
    'Scan for cells must be disabled while a revert is pending (this is the bug the Critical caught)');
  const lockBtns = nodes.filter((n) => n.tag === 'button' && textOf(n) === 'Lock');
  assert.equal(lockBtns.length, 2, 'both scan rows still render a Lock button');
  assert.ok(lockBtns.every((n) => n.data.attrs && n.data.attrs.disabled),
    'every scan-row Lock button must be disabled while a revert is pending');
});

test('lock tab: pending interlock also disables "Scan now" in the confirm footer', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.scan = { running: false, error: '', ts: 0, towers: [] };
  vm.scanConfirm = true;
  vm.pending = { kind: 'cell', remaining: 30, window: 60, applied: {} };
  const tree = component.render.call(vm, h);
  const scanNowBtn = walk(tree).find((n) => n.tag === 'button' && textOf(n) === 'Scan now');
  assert.ok(scanNowBtn, 'Scan now button renders once scanConfirm is set');
  assert.ok(scanNowBtn.data.attrs && scanNowBtn.data.attrs.disabled,
    'Scan now must be disabled while a revert is pending');
});

test('lock tab: 5G scan row without a confirmed scs cannot be locked; a row with scs can', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.scan = { running: false, error: '', ts: 1, towers: [
    { network_type: 'NR5G', pci: 77, freq: 500000, band: 78, cellid: 'NOSCS', strength: 3, rsrp: -100 },
    { network_type: 'NR5G', pci: 516, freq: 127490, band: 71, scs: 15, cellid: 'HASSCS', strength: 4, rsrp: -98 }
  ] };
  // no pending - isolates the scs rule from the interlock rule.
  const tree = component.render.call(vm, h);
  const lockBtns = walk(tree).filter((n) => n.tag === 'button' && textOf(n) === 'Lock');
  assert.equal(lockBtns.length, 2);
  // Both rows lack a carrier, so they share a group and RSRP desc orders them:
  // HASSCS (516, -98) before NOSCS (77, -100).
  assert.ok(!(lockBtns[0].data.attrs && lockBtns[0].data.attrs.disabled),
    'row with a confirmed scs must be lockable (falsy disabled)');
  assert.ok(lockBtns[1].data.attrs && lockBtns[1].data.attrs.disabled,
    'a 5G row with no scs must refuse to lock rather than guess');
});

test('lock tab: scan target uses the row scs verbatim', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  const row = { network_type: 'NR5G', pci: 99, freq: 520000, band: 41, scs: 30, cellid: 'A' };
  const t = vm.scanTarget(row);
  assert.equal(t.rat, '5g');
  assert.equal(t.scs, 30);
  assert.equal(t.scsAssumed, false);
  assert.deepEqual(t.extra, row);
});

test('scanCells() no-ops while an experiment is pending (method-level guard)', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));

  // A minimal thenable chain compatible with scanCells' `.then(...).catch(...).then(...)`
  // usage: every link returns the same chain object, and none of the callbacks fire
  // (we only care whether $rpcRequest itself was invoked).
  function fakeChain() {
    const chain = {};
    chain.then = function () { return chain; };
    chain.catch = function () { return chain; };
    return chain;
  }

  let called = false;
  const hadWindow = Object.prototype.hasOwnProperty.call(global, 'window');
  const originalWindow = global.window;
  global.window = { $rpcRequest: function () { called = true; return fakeChain(); } };
  try {
    // Guarded: an experiment (band OR cell) is already pending -> scanCells must
    // return before ever touching $rpcRequest. This exercises the scanCells()
    // guard directly, independent of any button `disabled` attribute.
    vm.pending = { kind: 'cell', remaining: 30, window: 60, applied: {} };
    vm.scan.running = false;
    vm.lockBusy = false;
    vm.scanCells();
    assert.strictEqual(called, false, 'scanCells must no-op while this.pending is set');

    // Same guard, different trigger: a lock/unlock RPC in flight.
    called = false;
    vm.pending = null;
    vm.lockBusy = true;
    vm.scanCells();
    assert.strictEqual(called, false, 'scanCells must no-op while this.lockBusy is set');

    // Positive control: with nothing blocking it, scanCells DOES call $rpcRequest -
    // proves the guard is what's suppressing the call above, not a wiring mistake.
    called = false;
    vm.pending = null;
    vm.scan.running = false;
    vm.lockBusy = false;
    vm.scanCells();
    assert.strictEqual(called, true, 'scanCells calls $rpcRequest when nothing is blocking it');
  } finally {
    if (hadWindow) global.window = originalWindow; else delete global.window;
  }
});

test('lock tab: scan-row Confirm button disabled while pending (confirming branch)', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.scan = { running: false, error: '', ts: 1, towers: [
    { network_type: 'NR5G', pci: 516, freq: 127490, band: 71, scs: 15, cellid: 'B', strength: 4, rsrp: -98 }
  ] };
  // Puts renderScanCard's row 0 into the confirming branch (Cancel + Confirm),
  // which only paints when lockConfirm.scanIdx matches the sorted row index.
  vm.lockConfirm = { scanIdx: 0 };

  function findConfirmBtn() {
    const tree = component.render.call(vm, h);
    return walk(tree).find((n) => n.tag === 'button' && textOf(n) === 'Confirm');
  }

  vm.pending = null;
  let btn = findConfirmBtn();
  assert.ok(btn, 'Confirm button renders once lockConfirm targets this scan row');
  assert.ok(!(btn.data.attrs && btn.data.attrs.disabled), 'Confirm enabled when nothing is pending');

  vm.pending = { kind: 'cell', remaining: 30, window: 60, applied: {} };
  btn = findConfirmBtn();
  assert.ok(btn, 'Confirm button still renders while pending');
  assert.ok(btn.data.attrs && btn.data.attrs.disabled,
    'scan-row Confirm must be disabled while a revert is pending (previously uncovered)');
});

test('lock tab: stale GL store shows reconcile banner', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  vm.lockData.stale = true;
  vm.lockData.gl = { locked: true, tower: { cellid: 'X' } };
  const text = textOf(component.render.call(vm, h));
  assert.match(text, /GL('s)? stored lock/i);
  assert.match(text, /Clear it/);
});

test('lock tab: recovery card names the ssh panic path', () => {
  const component = loadChunk();
  const vm = makeVm(component, LIVE);
  vm.tab = 'lock';
  vm.lockData = JSON.parse(JSON.stringify(LOCKDATA_UNLOCKED));
  const text = textOf(component.render.call(vm, h));
  assert.match(text, /mudimodem-revert panic/);
  assert.match(text, /survives reboot/i);
});

test('AT console is an in-page tab: lazy-loads its own chunk', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.match(src, /gl-sdk4-ui-mudimodem-console\.common\.js/, 'lazy-loads the console chunk');
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'at';
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /Loading the AT console/, 'loading state before the chunk arrives');
  assert.doesNotMatch(txt, /Phase 3/, 'placeholder copy is gone');
  const fake = { name: 'mudimodem-console', render() {} };
  vm.consoleComp = fake;
  const node = walk(c.render.call(vm, h)).find((n) => n.tag === fake);
  assert.ok(node, 'renders the loaded console component as a child vnode');
});

test('Speedtest is an in-page tab: lazy-loads its own chunk, embedded like Tracking', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.match(src, /gl-sdk4-ui-mudimodem-speedtest\.common\.js/, 'lazy-loads the speedtest chunk');
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'speedtest';
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /Loading the speed test/, 'loading state before the chunk arrives');
  const fake = { name: 'mudimodem-speedtest', render() {} };
  vm.speedtestComp = fake;
  const node = walk(c.render.call(vm, h)).find((n) => n.tag === fake);
  assert.ok(node, 'renders the loaded speedtest component as a child vnode');
  assert.strictEqual(node.data.props.embedded, true, 'passes embedded:true');
});

test('Speedtest tab appears in the tab bar', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  const on = walk(c.render.call(vm, h))
    .filter((n) => n.data.staticClass && /\bmm-tab\b/.test(n.data.staticClass))
    .map(textOf);
  assert.ok(on.includes('Speedtest'), 'Speedtest tab rendered alongside the others');
});

// ---------------------------------------------------------------------------
// Phase 4 — SIM / APN tab
// ---------------------------------------------------------------------------

test('slotCards: merges info/status/network per slot with the DSDS facts', () => {
  const vm = makeVm(loadChunk(), SPLIT);
  const [s1, s2] = vm.slotCards;
  assert.equal(vm.slotCards.length, 2);
  // Slot 1: selected, registered, NOT carrying data.
  assert.equal(s1.slot, 1);
  assert.equal(s1.selected, true);
  assert.equal(s1.data, false);
  assert.equal(s1.reg, 6);
  assert.equal(s1.carrier, 'T-Mobile');
  assert.equal(s1.apn, 'h2g2');
  // Slot 2: NOT selected, carrying data — the split state.
  assert.equal(s2.selected, false);
  assert.equal(s2.data, true);
  assert.equal(s2.iccid, '89320420000000000002');
});

test('slotCards: roaming honesty — home PLMN vs serving carrier', () => {
  const vm = makeVm(loadChunk(), SPLIT);
  const [s1, s2] = vm.slotCards;
  // T-Mobile SIM on T-Mobile: home operator known, not roaming.
  assert.equal(s1.home, 'T-Mobile US');
  assert.equal(s1.roaming, false);
  // Belgian 206-01 SIM serving on AT&T: roaming.
  assert.equal(s2.home, 'Proximus BE');
  assert.equal(s2.roaming, true);
});

test('slotCards: apn_list is deduplicated', () => {
  const vm = makeVm(loadChunk(), SPLIT);
  assert.deepEqual(vm.slotCards[0].apnList, ['h2g2', 'fast.t-mobile.com', 'gigsky']);
});

test('slotCards: websocket identity plus get_radio status when sims_status is empty', () => {
  const c = loadChunk();
  const S = JSON.parse(JSON.stringify(FW4104));
  S['cellular.sims_info'] = { sims: [
    { slot: 1, mcc: '310', mnc: '260', iccid: '8901', imsi: '310260000000001' }
  ] };
  const vm = makeVm(c, S);
  vm.radio = {
    modem: { bus: 'cpu', current_sim_slot: 1 },
    sims: [{ slot: 1, status: 6, carrier: 'T-Mobile' }, { slot: 2, status: 0 }],
    networks: [{ slot: 1, status: 0 }]
  };
  const [s1, s2] = vm.slotCards;
  assert.equal(s1.present, true);
  assert.equal(s1.iccid, '8901', 'identity stays on the websocket row');
  assert.equal(s1.home, 'T-Mobile US');
  assert.equal(s1.carrier, 'T-Mobile');
  assert.equal(s1.reg, 6);
  assert.equal(s1.data, true);
  assert.equal(s2.present, false);
  vm.tab = 'sim';
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /T-Mobile/);
  assert.match(txt, /Empty/);
});

test('slotCards: empty slot degrades to blanks, unknown PLMN to mcc-mnc', () => {
  const empty = JSON.parse(JSON.stringify(SPLIT));
  empty['cellular.sims_info'].sims = [
    { slot: '1', mcc: '999', mnc: '99', iccid: 'X', imsi: 'Y', apn_list: [] }
  ];
  empty['cellular.sims_status'].sims = [{ slot: '1', status: 0 }];
  empty['cellular.networks_status'].networks = [];
  const vm = makeVm(loadChunk(), empty);
  const [s1, s2] = vm.slotCards;
  assert.equal(s1.home, '999-99');           // unknown PLMN: no fake name
  assert.equal(s1.roaming, false);           // status 0 → never claim roaming
  assert.equal(s2.iccid, '');                // absent slot → blank card, no crash
  assert.equal(s2.reg, undefined);
});

test('regLabel maps GL sim-status codes', () => {
  const vm = makeVm(loadChunk(), SPLIT);
  assert.equal(vm.regLabel(6), 'Registered');
  assert.equal(vm.regLabel(5), 'Not registered');
  assert.equal(vm.regLabel(0), 'No SIM');
  assert.equal(vm.regLabel(undefined), '—');
  assert.equal(vm.regLabel(3), 'Status 3');
});

test('mergeSimConfig: dial edits land, band fields pass through untouched', () => {
  const vm = makeVm(loadChunk(), SPLIT);
  const fresh = {
    protocol: 'rmnet', apn: 'old', auth: 'NONE', username: '', password: '',
    ip_type: 0, roaming: true, network_mode: 'AUTO', ttl: '0', hl: '0', mtu: '0',
    band_enable: true, band_filter_mode: 0,
    band_list: { LTE: [], 'NR-NSA': [], 'NR-SA': [71] }
  };
  const out = vm.mergeSimConfig(fresh, {
    apn: 'new-apn', auth: 'PAP', username: 'u', password: 'p', ip_type: 1, roaming: false
  });
  // Dial fields updated…
  assert.equal(out.apn, 'new-apn');
  assert.equal(out.auth, 'PAP');
  assert.equal(out.ip_type, 1);
  assert.equal(out.roaming, false);
  // …the band lock survives verbatim…
  assert.equal(out.band_enable, true);
  assert.equal(out.band_filter_mode, 0);
  assert.deepEqual(out.band_list, { LTE: [], 'NR-NSA': [], 'NR-SA': [71] });
  // …numeric passthroughs coerced the way GL coerces them…
  assert.strictEqual(out.ttl, 0);
  assert.strictEqual(out.mtu, 0);
  // …and the input object was not mutated.
  assert.equal(fresh.apn, 'old');
});

test('fetchSimCfg: calls modem.get_sim_config with slot+bus+iccid, seeds simEdit', async () => {
  const calls = stubRpc([{ apn: 'h2g2', auth: 'NONE', username: '', password: '',
    ip_type: 0, roaming: true, band_enable: true }]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.fetchSimCfg(1);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, ['sid', 'modem', 'get_sim_config',
      { slot: 1, bus: 'cpu', iccid: '89012601000000000001' }]);
    assert.equal(vm.simCfg[1].apn, 'h2g2');
    assert.deepEqual(vm.simEdit[1],
      { apn: 'h2g2', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true });
  } finally { unstubRpc(); }
});

test('fetchSimCfg: RPC rejection lands in simCfgErr, simEdit stays null', async () => {
  const calls = stubRpc([Object.assign(new Error('x'), { type: 'timeout' })]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.fetchSimCfg(2);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.simCfgErr[2], 'timeout');
    assert.equal(vm.simEdit[2], null);
  } finally { unstubRpc(); }
});

test('fetchFailover: reads config and seeds failoverEdit with string hour/min', async () => {
  const calls = stubRpc([{ enable_switch: true, esim2_enable: false, current_sim: 1,
    slot_priority: [1, 2], enable_timing: false, hour: '03', min: '30',
    slot_type: [{ slot: 1, type: 0 }, { slot: 2, type: 0 }] }]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.fetchFailover();
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(calls[0].params, ['sid', 'modem', 'get_slot_failover_config', { bus: 'cpu' }]);
    assert.deepEqual(vm.failoverEdit, {
      enable_switch: true, slot_priority: [1, 2], enable_timing: false, hour: '03', min: '30'
    });
  } finally { unstubRpc(); }
});

test('SIM tab renders two slot cards with honest DSDS badges', () => {
  const comp = loadChunk();
  const vm = makeVm(comp, SPLIT);
  vm.tab = 'sim';
  const nodes = walk(comp.render.call(vm, h));
  const cards = nodes.filter((n) => /mm-slot\b/.test(n.data.staticClass || ''));
  assert.equal(cards.length, 2);
  // Selected ring on slot 1 only.
  assert.ok(/\bsel\b/.test(cards[0].data.staticClass));
  assert.ok(!/\bsel\b/.test(cards[1].data.staticClass));
  // The split state: "Selected" on card 1, "Carrying data" on card 2.
  assert.ok(textOf(cards[0]).includes('Selected'));
  assert.ok(!textOf(cards[0]).includes('Carrying data'));
  assert.ok(textOf(cards[1]).includes('Carrying data'));
  // Roaming honesty on card 2.
  assert.ok(textOf(cards[1]).includes('Proximus BE'));
  assert.ok(textOf(cards[1]).includes('Roaming on AT&T'));
});

test('SIM tab: "Carrying data" tracks the CONNECTED network, not a dialing retry', () => {
  // Live capture 2026-07-19: slot 1 (T-Mobile) is the data slot — network
  // status 0 (CONNECTED), holds the IP + default route. Slot 2 (AT&T) is
  // DISCONNECTED (status 2) but stuck mid dial-retry (dial_status 1). The badge
  // must follow the connection status, NOT dial_status — else AT&T, which
  // carries no data, wrongly shows "Carrying data".
  const REAL = {
    'cellular.modems_info': LIVE['cellular.modems_info'],
    'cellular.modems_status': { modems: [{ bus: 'cpu', current_sim_slot: '1' }] },
    'cellular.sims_info': { sims: [
      { slot: '1', bus: 'cpu', iccid: '89012601000000000001', mcc: '310', mnc: '260' },
      { slot: '2', bus: 'cpu', iccid: '89320420000000000002', mcc: '310', mnc: '410' }
    ] },
    'cellular.sims_status': { sims: [
      { slot: '1', carrier: 'T-Mobile', status: 6 },
      { slot: '2', carrier: 'AT&T', status: 6 }
    ] },
    'cellular.networks_status': { networks: [
      { slot: '1', status: 0, dial_status: 0 },   // CONNECTED — the real data slot
      { slot: '2', status: 2, dial_status: 1 }    // DISCONNECTED, retrying to dial
    ] }
  };
  const comp = loadChunk();
  const vm = makeVm(comp, REAL);
  vm.tab = 'sim';
  const cards = walk(comp.render.call(vm, h))
    .filter((n) => /mm-slot\b/.test(n.data.staticClass || ''));
  assert.equal(cards.length, 2);
  assert.ok(textOf(cards[0]).includes('Carrying data'), 'connected slot 1 (T-Mobile) carries data');
  assert.ok(!textOf(cards[1]).includes('Carrying data'), 'disconnected slot 2 (AT&T) must NOT show carrying data');
});

test('SIM tab shows full identifiers by default, hides them on toggle', () => {
  const comp = loadChunk();
  const vm = makeVm(comp, SPLIT);
  vm.tab = 'sim';
  let text = textOf(comp.render.call(vm, h));
  assert.ok(text.includes('89012601000000000001'), 'full ICCID visible by default');
  assert.ok(text.includes('Hide identifiers'), 'offers a hide toggle');
  vm.simReveal[1] = false;                              // user hides
  text = textOf(comp.render.call(vm, h));
  assert.ok(!text.includes('89012601000000000001'), 'full ICCID hidden after toggle');
  assert.ok(text.includes('8901…'), 'masked stub shown when hidden');
  assert.ok(text.includes('Show identifiers'));
});

test('SIM tab: empty slot renders as an empty card, no crash', () => {
  const empty = JSON.parse(JSON.stringify(SPLIT));
  empty['cellular.sims_info'].sims = empty['cellular.sims_info'].sims.slice(0, 1);
  empty['cellular.sims_status'].sims = [
    empty['cellular.sims_status'].sims[0], { slot: '2', status: 0 }
  ];
  const comp = loadChunk();
  const vm = makeVm(comp, empty);
  vm.tab = 'sim';
  const text = textOf(comp.render.call(vm, h));
  assert.ok(text.includes('No SIM'));
});

test('applySim: fresh read, merged write, band fields intact in the payload', async () => {
  const FRESH = { apn: 'h2g2', auth: 'NONE', username: '', password: '', ip_type: 0,
    roaming: true, band_enable: true, band_filter_mode: 0,
    band_list: { LTE: [], 'NR-NSA': [], 'NR-SA': [71] } };
  // reply 1: get_sim_config (RMW read); 2: set_sim_config; 3: post-apply re-seed read.
  const calls = stubRpc([FRESH, {}, FRESH]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.simEdit[1] = { apn: 'fast.t-mobile.com', auth: 'NONE', username: '', password: '',
      ip_type: 0, roaming: true };
    vm.applySim(1);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls[0].params[2], 'get_sim_config');
    assert.equal(calls[1].params[2], 'set_sim_config');
    assert.equal(calls[2].params[2], 'get_sim_config');   // re-seeds edits after write
    const payload = calls[1].params[3];
    assert.equal(payload.slot, 1);
    assert.equal(payload.bus, 'cpu');
    assert.equal(payload.iccid, '89012601000000000001');
    assert.equal(payload.apn, 'fast.t-mobile.com');
    // The band lock rides through untouched — the whole point of RMW.
    assert.equal(payload.band_enable, true);
    assert.deepEqual(payload.band_list, { LTE: [], 'NR-NSA': [], 'NR-SA': [71] });
  } finally { unstubRpc(); }
});

test('applySim: failure surfaces in simApplyErr and clears the in-flight flag', async () => {
  const calls = stubRpc([Object.assign(new Error('x'), { type: 'accessDenied' })]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.simEdit[1] = { apn: 'a', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true };
    vm.applySim(1);
    await new Promise((r) => setImmediate(r));
    assert.equal(vm.simApplying, 0);
    assert.equal(vm.simApplyErr[1], 'accessDenied');
  } finally { unstubRpc(); }
});

test('simDirty: true only when an edit differs from the loaded config', () => {
  const vm = makeVm(loadChunk(), SPLIT);
  vm.simCfg[1] = { apn: 'h2g2', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true };
  vm.simEdit[1] = { apn: 'h2g2', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true };
  assert.equal(vm.simDirty(1), false);
  vm.simEdit[1].apn = 'other';
  assert.equal(vm.simDirty(1), true);
});

test('dial form renders APN chips from apn_list and an Apply button', () => {
  const comp = loadChunk();
  const vm = makeVm(comp, SPLIT);
  vm.tab = 'sim';
  vm.simEdit[1] = { apn: 'h2g2', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true };
  const nodes = walk(comp.render.call(vm, h));
  const chips = nodes.filter((n) => /mm-apnchip/.test(n.data.staticClass || ''));
  assert.ok(chips.length >= 3);                       // deduped apn_list for slot 1
  assert.ok(chips.some((c) => textOf(c) === 'fast.t-mobile.com'));
  const applies = nodes.filter((n) => /mm-apply/.test(n.data.staticClass || '') && textOf(n) === 'Apply');
  assert.equal(applies.length, 1);                    // only the loaded slot has a form Apply
});

test('auth != NONE reveals username/password inputs', () => {
  const comp = loadChunk();
  const vm = makeVm(comp, SPLIT);
  vm.tab = 'sim';
  vm.simEdit[1] = { apn: 'h2g2', auth: 'PAP', username: '', password: '', ip_type: 0, roaming: true };
  const nodes = walk(comp.render.call(vm, h));
  const inputs = nodes.filter((n) => n.tag === 'input' &&
    ((n.data.attrs || {}).placeholder === 'Username' || (n.data.attrs || {}).placeholder === 'Password'));
  assert.equal(inputs.length, 2);
});

test('doSwitch: RMW on failover config, sets current_sim, reorders priority when auto-switch on', async () => {
  const FCFG = { enable_switch: true, esim2_enable: false, current_sim: 1,
    slot_priority: [1, 2], enable_timing: false, hour: '00', min: '00',
    slot_type: [{ slot: 1, type: 0 }, { slot: 2, type: 0 }] };
  const calls = stubRpc([FCFG, {}]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.doSwitch(2);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls[0].params[2], 'get_slot_failover_config');
    assert.equal(calls[1].params[2], 'set_slot_failover_config');
    const p = calls[1].params[3];
    assert.equal(p.bus, 'cpu');
    assert.equal(p.current_sim, 2);
    assert.deepEqual(p.slot_priority, [2, 1]);          // manual pick becomes the preference
    assert.equal(p.esim2_enable, false);                // passthrough intact
    assert.deepEqual(p.slot_type, FCFG.slot_type);
    assert.equal(vm.switchTarget, 2);
  } finally { unstubRpc(); }
});

test('doSwitch: timeout is EXPECTED (link drops), not an error', async () => {
  const FCFG = { enable_switch: false, current_sim: 1, slot_priority: [1, 2] };
  const calls = stubRpc([FCFG, Object.assign(new Error('t'), { type: 'timeout' })]);
  let vm;
  try {
    vm = makeVm(loadChunk(), SPLIT);
    vm.doSwitch(2);
    await new Promise((r) => setImmediate(r));
    assert.equal(vm.switchErr, '');                     // no error shown
    assert.equal(vm.switchTarget, 2);                   // still waiting on the websocket
  } finally { vm.clearSwitchState(); unstubRpc(); }      // kill the 90s fallback timer
});

test('switch confirm: button on non-selected card only, confirm box states the cost', () => {
  const comp = loadChunk();
  const vm = makeVm(comp, SPLIT);
  vm.tab = 'sim';
  let nodes = walk(comp.render.call(vm, h));
  const useBtns = nodes.filter((n) => textOf(n) === 'Use this SIM' && n.tag === 'button');
  assert.equal(useBtns.length, 1);                      // only on slot 2 (non-selected)
  vm.switchConfirm = 2;
  nodes = walk(comp.render.call(vm, h));
  const box = nodes.filter((n) => /mm-switchbox/.test(n.data.staticClass || ''));
  assert.equal(box.length, 1);
  assert.ok(textOf(box[0]).includes('drops connectivity'));
});

test('applyFailover: full passthrough payload; enable_switch forces current_sim = priority[0]', async () => {
  const FCFG = { enable_switch: false, esim2_enable: false, current_sim: 1,
    slot_priority: [1, 2], enable_timing: false, hour: '00', min: '00',
    slot_type: [{ slot: 1, type: 0 }, { slot: 2, type: 0 }] };
  const calls = stubRpc([{}]);
  try {
    const vm = makeVm(loadChunk(), SPLIT);
    vm.failover = FCFG;
    vm.failoverEdit = { enable_switch: true, slot_priority: [1, 2],
      enable_timing: true, hour: '03', min: '30' };
    vm.applyFailover(true);
    await new Promise((r) => setImmediate(r));
    const p = calls[0].params[3];
    assert.equal(calls[0].params[2], 'set_slot_failover_config');
    assert.equal(p.enable_switch, true);
    assert.equal(p.current_sim, 1);                    // priority[0], GL's invariant
    assert.deepEqual(p.slot_priority, [1, 2]);
    assert.equal(p.enable_timing, true);
    assert.strictEqual(p.hour, '03');                  // strings, as GL sends them
    assert.equal(p.esim2_enable, false);               // passthrough intact
    assert.deepEqual(p.slot_type, FCFG.slot_type);
  } finally { unstubRpc(); }
});

test('applyFailover: a config that would change the active slot demands confirmation', async () => {
  const calls = stubRpc([{}]);
  let vm;
  try {
    vm = makeVm(loadChunk(), SPLIT);   // active slot is 1
    vm.failover = { enable_switch: false, current_sim: 1, slot_priority: [1, 2] };
    vm.failoverEdit = { enable_switch: true, slot_priority: [2, 1],
      enable_timing: false, hour: '00', min: '00' };
    vm.applyFailover();                       // not confirmed
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 0);            // nothing sent
    assert.equal(vm.failoverConfirm, true);   // confirm UI armed instead
    vm.applyFailover(true);                   // user confirmed
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params[3].current_sim, 2);
  } finally { vm && vm.clearSwitchState && vm.clearSwitchState(); unstubRpc(); }
});

test('failover card renders toggle, priority order and time picker when timing on', () => {
  const comp = loadChunk();
  const vm = makeVm(comp, SPLIT);
  vm.tab = 'sim';
  vm.failover = { enable_switch: true, current_sim: 1, slot_priority: [1, 2] };
  vm.failoverEdit = { enable_switch: true, slot_priority: [1, 2],
    enable_timing: true, hour: '03', min: '30' };
  const text = textOf(comp.render.call(vm, h));
  assert.ok(text.includes('Auto failover'));
  assert.ok(text.includes('Preferred order'));
  assert.ok(text.includes('Scheduled switch'));
});

test('status-0 slot renders clean Empty/No SIM — no garbage iccid, no form, no switch', () => {
  // Modem glitch (seen live 2026-07-18 after rapid slot switches): iccid present
  // but status 0 (No SIM). The card must render as a clean empty slot — never the
  // "Empty title + No SIM badge + fake ICCID + editable form" contradiction.
  const g = JSON.parse(JSON.stringify(SPLIT));
  g['cellular.sims_status'].sims = [
    { slot: '1', iccid: '44000000003', carrier: '', status: 0 },
    { slot: '2', iccid: 'E0127E0127E', carrier: '', status: 0 }
  ];
  const comp = loadChunk();
  const vm = makeVm(comp, g);
  vm.tab = 'sim';
  // Even if edits somehow got seeded, a not-present slot must show no form.
  vm.simEdit[1] = { apn: 'x', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true };
  const nodes = walk(comp.render.call(vm, h));
  const text = textOf(nodes);
  assert.ok(!text.includes('44000000003'), 'garbage ICCID must not render');
  assert.ok(!text.includes('Show identifiers'), 'no identity block for an absent SIM');
  assert.ok(text.includes('No SIM'), 'still shows the No SIM badge');
  const forms = nodes.filter((n) => /mm-form/.test(n.data.staticClass || ''));
  assert.equal(forms.length, 0, 'no dial form for an absent SIM');
  const useBtns = nodes.filter((n) => textOf(n) === 'Use this SIM');
  assert.equal(useBtns.length, 0, 'no switch button for an absent SIM');
});

test('present-but-unregistered slot (status 5) still shows identity + form', () => {
  const g = JSON.parse(JSON.stringify(SPLIT));
  g['cellular.sims_status'].sims[0] = { slot: '1', iccid: '89012601000000000001',
    carrier: '', status: 5, apn: 'h2g2' };   // present, searching
  const comp = loadChunk();
  const vm = makeVm(comp, g);
  vm.tab = 'sim';
  vm.simEdit[1] = { apn: 'h2g2', auth: 'NONE', username: '', password: '', ip_type: 0, roaming: true };
  const text = textOf(comp.render.call(vm, h));
  assert.ok(text.includes('89012601000000000001'), 'present SIM shows identity even if unregistered');
  assert.ok(text.includes('Not registered'), 'honest not-registered badge');
});

// ---------------------------------------------------------------------------
// Bands tab — network-type lock conflict check
// A cell/tower lock names a RAT (LTE / NR5G). If the network mode excludes that
// RAT, the lock is stranded: stored, reported, but inert. The tab must SAY so
// (warn) and refuse to let the user MOVE INTO a stranding mode (block).
// ---------------------------------------------------------------------------

// Helper: the mode segmented-control options, by visible label.
function modeSeg(c, vm, label) {
  return walk(c.render.call(vm, h))
    .filter((n) => n.data.staticClass && /mm-seg-b/.test(n.data.staticClass))
    .find((n) => textOf(n) === label);
}

test('bands tab: LTE lock under 5G-only is a conflict; Auto clears it; no lock = none', () => {
  const c = loadChunk();
  // LTE lock (rat 4g) while mode is NR5G (5G-only) → stranded.
  let vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  assert.strictEqual(vm.lockConflict(), true, 'LTE lock cannot take under 5G-only');
  // Same lock, Auto mode → LTE enabled → no conflict.
  vm = bandsVm(c, { meta: { mode: 'AUTO', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  assert.strictEqual(vm.lockConflict(), false, 'Auto enables LTE, lock can take');
  // No active lock → never a conflict.
  vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true, lock: { active: false } } });
  assert.strictEqual(vm.lockConflict(), false, 'no lock, no conflict');
  // meta with no lock field at all (older backend) → no crash, no conflict.
  vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true } });
  assert.strictEqual(vm.lockConflict(), false, 'absent meta.lock tolerated');
});

test('bands tab: 5G lock under 4G-only is a conflict', () => {
  const c = loadChunk();
  const vm = bandsVm(c, { meta: { mode: 'LTE', plmn_matched: true,
    lock: { active: true, rat: '5g', pci: 516, freq: 127490, band: 71 } } });
  assert.strictEqual(vm.lockConflict(), true, '5G lock cannot take under 4G-only');
});

test('bands tab: conflict renders a warning banner naming the lock and the mode', () => {
  const c = loadChunk();
  const vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /cell-locked/i, 'names the lock condition');
  assert.match(txt, /B12/, 'names the LTE band');
  assert.match(txt, /PCI 115/, 'names the PCI');
  assert.match(txt, /5G only/, 'names the current mode');
  assert.match(txt, /can.?t take effect|cannot take effect/i, 'explains the lock is inert');
});

test('bands tab: no banner when there is no conflict', () => {
  const c = loadChunk();
  const vm = bandsVm(c, { meta: { mode: 'AUTO', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  assert.doesNotMatch(textOf(c.render.call(vm, h)), /can.?t take effect|cannot take effect/i,
    'a satisfiable lock draws no warning');
});

test('bands tab: mode selector blocks the stranding option, but not the applied one', () => {
  const c = loadChunk();
  const dis = (n) => !!(n && n.data.attrs && n.data.attrs.disabled);
  // Applied mode IS the stranding mode (this box: NR5G under an LTE lock).
  // "5G only" must stay selectable-but-flagged — greying the current mode reads
  // as broken, and we never auto-write a mode change on the live link.
  let vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  assert.ok(!dis(modeSeg(c, vm, '5G only')), 'current stranding mode is not disabled');
  // Applied mode is Auto (LTE fine). Moving to "5G only" would strand the LTE
  // lock → that option is blocked. Auto and 4G-only stay enabled.
  vm = bandsVm(c, { meta: { mode: 'AUTO', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  assert.ok(dis(modeSeg(c, vm, '5G only')), '5G only blocked: it would strand the LTE lock');
  assert.ok(!dis(modeSeg(c, vm, 'Auto')), 'Auto never blocked');
  assert.ok(!dis(modeSeg(c, vm, '4G only')), '4G only enables the LTE lock');
});

test('bands tab: setMode refuses a mode that would strand an active lock', () => {
  const c = loadChunk();
  const vm = bandsVm(c, { meta: { mode: 'AUTO', plmn_matched: true,
    lock: { active: true, rat: '4g', pci: 115, freq: 5035, band: 12 } } });
  vm.setMode('NR5G');                 // would strand the LTE lock
  assert.strictEqual(vm.selMode, 'AUTO', 'blocked mode is not applied');
  vm.setMode('LTE');                  // enables LTE — allowed
  assert.strictEqual(vm.selMode, 'LTE', 'a non-stranding mode still applies');
});

test('bands tab: no lock → mode selector fully enabled (regression guard)', () => {
  const c = loadChunk();
  const dis = (n) => !!(n && n.data.attrs && n.data.attrs.disabled);
  const vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true } });
  ['Auto', '5G only', '4G only'].forEach((l) =>
    assert.ok(!dis(modeSeg(c, vm, l)), l + ' enabled when no lock is set'));
});

// --- cell-lock: surviving the self-inflicted tunnel drop -------------------
// Applying a lock re-registers the modem, which bounces the cellular ifup,
// which makes GL restart Tailscale and flush conntrack - dropping the very RPC
// that applied it. That drop is EXPECTED and must not be reported as failure.

test('lockCell: a mid-flight connection drop is verified, not reported as failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });   // stop the 2.5s probe timer from leaking
  stubRpc([Object.assign(new Error('t'), { type: 'timeout' })]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lockCell({ rat: '5g', pci: 632, freq: 501390, scs: 30, band: 41 });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.notEqual(vm.lockError, 'lock failed');      // NOT declared a failure
    assert.equal(vm.pending && vm.pending.verifying, true);   // entered verify instead
    assert.equal(vm.lockVerifying, true);
  } finally { unstubRpc(); }
});

test('lockCell: an accessDenied is a real failure, not an ambiguous drop', async () => {
  stubRpc([Object.assign(new Error('x'), { type: 'accessDenied' })]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lockCell({ rat: '5g', pci: 632, freq: 501390, scs: 30, band: 41 });
    await new Promise((r) => setImmediate(r));
    assert.equal(vm.lockError, 'accessDenied');        // surfaced as an error
    assert.equal(vm.lockVerifying, false);             // no verify path
    assert.equal(vm.pending, null);
    assert.equal(vm.lockBusy, false);
  } finally { unstubRpc(); }
});

test('renderRevert: uncertain state offers Keep/Revert with no false countdown', () => {
  const vm = makeVm(loadChunk(), LIVE);
  vm.pending = { kind: 'cell', applied: { rat: '5g', pci: 632, freq: 501390 },
                 uncertain: true, armed: true };
  const node = vm.renderRevert(h);
  const txt = textOf(node);
  assert.ok(/did apply/.test(txt), 'must state the lock applied');
  const btns = walk(node).filter((n) => n.tag === 'button').map(textOf);
  assert.ok(btns.includes('Keep') && btns.includes('Revert now'), 'both actions offered');
  // No LIVE countdown: neither the ticking mm-cd span nor the mm-bar progress
  // bar (we don't know the real remaining time after a drop). "~60s" prose is ok.
  assert.equal(walk(node).filter((n) => /mm-cd|mm-bar/.test((n.data && n.data.staticClass) || '')).length,
    0, 'no live countdown span or progress bar');
  assert.ok(!/Reverting in/.test(txt), 'no false live-timer phrasing');
});

test('renderRevert: verifying state shows a checking message, no buttons', () => {
  const vm = makeVm(loadChunk(), LIVE);
  vm.pending = { kind: 'cell', verifying: true };
  const node = vm.renderRevert(h);
  assert.ok(/checking whether it took/.test(textOf(node)));
  assert.equal(walk(node).filter((n) => n.tag === 'button').length, 0, 'no actions while checking');
});

test('cell tab recovery note warns that remote sessions may drop', () => {
  const vm = makeVm(loadChunk(), LIVE);
  const txt = textOf(vm.renderRecovery(h));
  assert.ok(/Remote sessions/.test(txt), 'names the remote-session hazard');
  assert.ok(/reconnects on its own/.test(txt), 'reassures it self-heals');
});

test('config tab renders device info from the store + system.board', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);           // modem name RG650V-NA is in modems_info
  vm.tab = 'config';
  vm.deviceInfo = { model: 'GL.iNet GL-E5800', cpu: 'ARMv8 Processor rev 4' };
  vm.appVer = { installed: '1.0.0', latest: null, update_available: false, checked: false };
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /GL-E5800/, 'shows the device model');
  assert.match(txt, /ARMv8/, 'shows the CPU');
  assert.match(txt, /RG650V-NA/, 'shows the modem type from modems_info');
});

test('config tab shows installed version alone when up to date / not yet checked', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'config';
  vm.appVer = { installed: '1.0.0', latest: '1.0.0', update_available: false, checked: true };
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /MudiModem v1\.0\.0/, 'shows installed version');
  assert.doesNotMatch(txt, /available/, 'no update clause when up to date');
});

test('config tab shows the update-available clause + Update now', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'config';
  vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /MudiModem v1\.0\.0/, 'installed version');
  assert.match(txt, /1\.0\.2 available/, 'latest version clause');
  assert.match(txt, /Update now/, 'offers the update action');
});

test('config tab: failed version check shows installed only (fail-silent)', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'config';
  vm.appVer = { installed: '1.0.0', latest: null, update_available: false, checked: false, error: 'offline' };
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /MudiModem v1\.0\.0/, 'still shows installed');
  assert.doesNotMatch(txt, /available/, 'no update clause on failed check');
  assert.doesNotMatch(txt, /offline/, 'never surfaces the error text');
});

test('config tab: Update now arms a confirm step before calling self_update', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'config';
  vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
  // First click arms confirm — no RPC yet.
  vm.armUpdate();
  assert.strictEqual(vm.updateConfirm, true, 'first click arms confirm');
  const txt = textOf(c.render.call(vm, h));
  assert.match(txt, /confirm/i, 'shows the confirm affordance');
});

test('config tab: the update offer disappears while the update runs', async () => {
  const calls = stubRpc([{ ok: true }]);          // self_update accepted, poll pending
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.tab = 'config';
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    assert.match(textOf(c.render.call(vm, h)), /Update now/, 'offered before starting');
    await vm.confirmUpdate();
    const txt = textOf(c.render.call(vm, h));
    assert.strictEqual(vm.updating, true, 'update in flight');
    assert.doesNotMatch(txt, /Update now/, 'no clickable offer mid-update');
    assert.doesNotMatch(txt, /available/, 'and no "available" clause either');
    assert.match(txt, /Updating to v1\.0\.2/, 'the target version moves into the status line');
    vm.pollStopped = true;                        // stop the scheduled poll
    if (vm.updatePollTimer) clearTimeout(vm.updatePollTimer);
  } finally { unstubRpc(); }
});

test('config tab: the update offer stays gone after a successful update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = stubRpc([{ ok: true }, { result: { ok: true } }]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.tab = 'config';
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    await vm.confirmUpdate();
    t.mock.timers.tick(3000);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.strictEqual(vm.updating, false, 'run finished');
    assert.strictEqual(vm.updateDone, true, 'the offer is marked spent');
    const txt = textOf(c.render.call(vm, h));
    assert.doesNotMatch(txt, /Update now/, 'no offer after success');
    assert.match(txt, /reload now/, 'offers the reload as an action instead');
    // A tab re-open re-checks the version; a stale update_available must not
    // resurrect the offer — this page is still running the OLD chunk.
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    assert.doesNotMatch(textOf(c.render.call(vm, h)), /Update now/, 'a stale re-check cannot revive it');
    vm.armUpdate();
    assert.strictEqual(vm.updateConfirm, false, 'and the action itself is inert');
  } finally { unstubRpc(); }
});

// The bug: the install restarts nginx ~6s into a ~9s update, so a poll landing
// in that window always fails — and $rpcRequest's interceptor raises GL's global
// timeout banner before our .catch can suppress it. The update succeeded, the
// next poll saw ok, and the user still got a timeout message. The poll must go
// through the SILENT transport, and a dead socket must be a no-op retry.
test('pollUpdate: polls silently and survives nginx restarting mid-update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let viaRpcRequest = 0;
  const calls = stubRpc([
    { ok: true },                     // self_update
    new Error('Network Error'),       // poll 1: nginx is down mid-install
    { result: { ok: true } }          // poll 2: install finished
  ]);
  const realRpc = global.window.$rpcRequest;
  global.window.$rpcRequest = function (...a) { viaRpcRequest++; return realRpc(...a); };
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.tab = 'config';
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    await vm.confirmUpdate();
    const rpcAfterStart = viaRpcRequest;

    t.mock.timers.tick(3000);                                  // poll 1 -> fails
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.strictEqual(vm.updating, true, 'a failed poll does not end the run');
    assert.strictEqual(vm.updateMsg, 'Updating to v1.0.2…', 'and shows no error to the user');

    t.mock.timers.tick(3000);                                  // poll 2 -> ok
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.strictEqual(vm.updateDone, true, 'the retry sees the finished update');
    assert.match(vm.updateMsg, /Updated to v1\.0\.2/, 'and reports success');
    assert.strictEqual(viaRpcRequest, rpcAfterStart,
      'no poll went through $rpcRequest — that is what pops GL global banner');
  } finally { unstubRpc(); }
});

test('config tab: a successful update re-reads the installed version', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = stubRpc([
    { ok: true },                                                    // self_update
    { result: { ok: true } },                                        // update_status
    { installed: '1.0.2', latest: '1.0.2', update_available: false, checked: true }   // app_version
  ]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.tab = 'config';
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    await vm.confirmUpdate();
    t.mock.timers.tick(3000);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.strictEqual(calls[2].params[2], 'app_version', 'version is re-read after the update');
    assert.strictEqual(vm.appVer.installed, '1.0.2', 'card now holds the new version');
    const txt = textOf(c.render.call(vm, h));
    assert.match(txt, /MudiModem v1\.0\.2/, 'the screen shows the version that is now installed');
    assert.match(txt, /Updated to v1\.0\.2/, 'and says what just happened');
    assert.doesNotMatch(txt, /available/, 'with no lingering update clause');
  } finally { unstubRpc(); }
});

test('config tab: the version re-read retries while the box still reports the old one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = stubRpc([
    { ok: true },
    { result: { ok: true } },
    { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true },  // nginx mid-restart: stale
    { installed: '1.0.2', latest: '1.0.2', update_available: false, checked: true }  // settled
  ]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.tab = 'config';
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    await vm.confirmUpdate();
    t.mock.timers.tick(3000);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.strictEqual(vm.appVer.installed, '1.0.0', 'first read was still stale');
    for (let i = 0; i < 6; i++) await Promise.resolve();   // let the retry timer be armed
    t.mock.timers.tick(2500);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.strictEqual(vm.appVer.installed, '1.0.2', 'the retry picked up the new version');
    assert.strictEqual(calls.length, 4, 'and it stops retrying once it matches');
  } finally { unstubRpc(); }
});

test('config tab: a FAILED update puts the offer back so it can be retried', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = stubRpc([{ ok: true }, { result: { ok: false, error: 'download failed' } }]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    vm.tab = 'config';
    vm.appVer = { installed: '1.0.0', latest: '1.0.2', update_available: true, checked: true };
    await vm.confirmUpdate();
    t.mock.timers.tick(3000);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.strictEqual(vm.updateDone, false, 'a failure does not spend the offer');
    const txt = textOf(c.render.call(vm, h));
    assert.match(txt, /Update now/, 'retry is available');
    assert.match(txt, /download failed/, 'alongside the reason it failed');
  } finally { unstubRpc(); }
});

// --- Config tab fix wave: pollUpdate teardown, poll cap, device_info retry --

test('pollUpdate: a request already in flight when the component tears down does not reschedule', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = stubRpc([{ ok: true }, {}]);   // self_update ok, then update_status: still running
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    await vm.confirmUpdate();                   // resolves self_update, schedules the first poll
    assert.equal(calls.length, 1, 'only self_update so far');

    t.mock.timers.tick(3000);                    // fires the poll timer -> issues update_status
    assert.equal(calls.length, 2, 'the in-flight update_status call was made');

    // Torn down WHILE that request is in flight — before its .then runs.
    c.beforeDestroy.call(vm);
    assert.equal(vm.pollStopped, true);

    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(calls.length, 2, 'the in-flight continuation must not reschedule another call');

    t.mock.timers.tick(3000);                    // nothing was scheduled — confirm no new timer fired
    assert.equal(calls.length, 2, 'no further update_status calls after teardown');
  } finally { unstubRpc(); }
});

test('pollUpdate: gives up after POLL_MAX attempts with a clear message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = stubRpc([{ ok: true }, {}]);   // self_update ok, then update_status: still running
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.POLL_MAX = 1;                             // reach the cap on the very first poll
    await vm.confirmUpdate();
    t.mock.timers.tick(3000);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.updating, false, 'stops the spinner');
    assert.match(vm.updateMsg, /taking longer than expected/, 'gives up with a clear message');
    assert.equal(calls.length, 2, 'self_update + exactly one poll — no further reschedule past the cap');
  } finally { unstubRpc(); }
});

test('config tab: device_info retries on a later tab open after a first failure', async () => {
  const c = loadChunk();
  // Per open (same reply queue for $rpcRequest + $axios): device_info,
  // app_version, get_history_persist, get_toggles. Charge-limit lives on the
  // Battery tab.
  const hist = { enabled: false, path: '/etc/mudimodem/history', size_bytes: 0,
    flush_interval_s: 600 };
  const noToggles = { configured: false, toggles: [] };
  const calls = stubRpc([
    new Error('boom'), {}, hist, noToggles,                                          // 1st open
    { model: 'GL.iNet GL-E5800', cpu: 'ARMv8 Processor rev 4' }, {}, hist, noToggles  // 2nd open
  ]);
  try {
    const vm = makeVm(c, LIVE);
    c.watch.tab.call(vm, 'config');              // 1st open
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.deviceInfo, null, 'still null after the failed fetch — not retried yet');

    c.watch.tab.call(vm, 'config');              // 2nd open — must retry since deviceInfo is still null
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.ok(vm.deviceInfo && /GL-E5800/.test(vm.deviceInfo.model), 'retried and got the device info');

    const deviceCalls = calls.filter((x) => x.params[2] === 'device_info');
    assert.equal(deviceCalls.length, 2, 'fetchDeviceInfo was called on both tab opens');
  } finally { unstubRpc(); }
});

// ---------------------------------------------------------------------------
// LCD Display tab (MudiUI front panel)
// ---------------------------------------------------------------------------

const LCD_OFF = { available: true, enabled: false, running: false,
  brightness: 90, screen_timeout: 600, default_page: 0,
  stay_awake_charging: true, single_page: true, error: null };
const LCD_ON = { available: true, enabled: true, running: true,
  brightness: 80, screen_timeout: 300, default_page: 1,
  stay_awake_charging: true, single_page: true, error: null };
const LCD_NA = { available: false, enabled: false, running: false,
  brightness: 90, screen_timeout: 600, default_page: 0,
  stay_awake_charging: true, single_page: true, error: "no front panel on this device" };

test('bands tab: Reset to default stages AUTO + all permitted bands and sends them', async () => {
  const calls = stubRpc([{ window: 60, applied: {} }]);
  try {
    const c = loadChunk();
    const vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true } });   // start at 5G-only
    vm.selMode = 'NR5G';
    vm.resetDefault();
    assert.strictEqual(vm.selMode, 'AUTO', 'mode reset to AUTO');
    assert.deepStrictEqual(vm.sel.sa.slice().sort(), [41, 71], 'all permitted SA selected');
    assert.deepStrictEqual(vm.sel.nsa.slice().sort(), [41, 71], 'all permitted NSA selected');
    assert.deepStrictEqual(vm.sel.LTE.slice().sort(), [12, 66], 'all permitted LTE selected');
    assert.strictEqual(calls.length, 1, 'the reset is written, not just staged');
    assert.strictEqual(calls[0].params[2], 'set_bands', 'via set_bands');
    const p = calls[0].params[3];
    assert.strictEqual(p.mode, 'AUTO', 'mode AUTO in the payload');
    assert.deepStrictEqual(p.sa.slice().sort(), [41, 71], 'SA in the payload');
    assert.deepStrictEqual(p.nsa.slice().sort(), [41, 71], 'NSA in the payload');
    assert.deepStrictEqual(p.lte.slice().sort(), [12, 66], 'LTE in the payload');
    await new Promise((r) => setImmediate(r));
    assert.ok(vm.pending, 'confirm-or-revert countdown armed');
    vm.clearCountdown();
    clearTimeout(vm.resetTimer);
  } finally { unstubRpc(); }
});

test('bands tab: Reset to default sends even when nothing differs', async () => {
  const calls = stubRpc([{ window: 60, applied: {} }]);
  try {
    const c = loadChunk();
    // config empty -> seeds to the full policy set, and mode is already AUTO,
    // so changedAny() is false — the button must still reach the modem.
    const vm = bandsVm(c, { config: { enable: true, mode: 0, sa: [], nsa: [], LTE: [] } });
    assert.strictEqual(vm.changedAny(), false, 'precondition: nothing differs');
    vm.resetDefault();
    assert.strictEqual(calls.length, 1, 'forced send happened anyway');
    assert.strictEqual(calls[0].params[3].mode, 'AUTO', 'mode still sent');
    assert.ok(calls[0].params[3].sa.length, 'bands still sent');
    await new Promise((r) => setImmediate(r));
    vm.clearCountdown();
    clearTimeout(vm.resetTimer);
  } finally { unstubRpc(); }
});

test('bands tab: a forced reset skips a RAT whose policy is empty', () => {
  const calls = stubRpc([{ window: 60, applied: {} }]);
  try {
    const c = loadChunk();
    // AT&T-shaped SIM: no SA policy at all. Sending sa:[] would drop the RAT.
    const vm = bandsVm(c, { policy: { sa: [], nsa: [41, 71], LTE: [12, 66] } });
    vm.resetDefault();
    const p = calls[0].params[3];
    assert.ok(!('sa' in p), 'empty SA group omitted, never sent as an empty list');
    assert.ok(p.nsa.length && p.lte.length, 'the non-empty groups still go');
    vm.clearCountdown();
    clearTimeout(vm.resetTimer);
  } finally { unstubRpc(); }
});

test('bands tab: Reset to default button renders and is a no-op while pending', () => {
  const c = loadChunk();
  const vm = bandsVm(c);
  const btns = walk(c.render.call(vm, h))
    .filter((n) => n.tag === 'button').map(textOf);
  assert.ok(btns.includes('Reset to default'), 'Reset to default button renders');
  vm.pending = { kind: 'bands', remaining: 30, window: 60, applied: {} };
  const before = JSON.stringify(vm.sel);
  vm.resetDefault();
  assert.strictEqual(JSON.stringify(vm.sel), before, 'resetDefault is a no-op while pending');
  assert.match(vm.resetNote, /already pending/, 'and says why it did nothing');
  clearTimeout(vm.resetTimer);
});

test('bands tab: Reset to default reports that it is sending', () => {
  const calls = stubRpc([{ window: 60, applied: {} }]);
  try {
    const c = loadChunk();
    const vm = bandsVm(c, { meta: { mode: 'NR5G', plmn_matched: true } });
    vm.selMode = 'NR5G';
    vm.resetDefault();
    assert.match(vm.resetNote, /Sending the default/, 'note says the write is going out');
    const notes = walk(c.render.call(vm, h))
      .filter((n) => n.data.staticClass === 'mm-note').map(textOf);
    assert.ok(notes.some((t) => /Sending the default/.test(t)), 'note renders in the bands footer');
    vm.clearCountdown();
    clearTimeout(vm.resetTimer);
  } finally { unstubRpc(); }
});

test('bands tab: Reset to default says so when already at the default', () => {
  const calls = stubRpc([{ window: 60, applied: {} }]);
  try {
    const c = loadChunk();
    // config empty -> seeds to the full policy set, and mode is already AUTO
    const vm = bandsVm(c, { config: { enable: true, mode: 0, sa: [], nsa: [], LTE: [] } });
    vm.resetDefault();
    assert.strictEqual(vm.changedAny(), false, 'genuinely nothing to change');
    assert.match(vm.resetNote, /Already at the default/, 'the no-op case is explained');
    assert.match(vm.resetNote, /re-sending/, 'and says it wrote anyway');
    const notes = walk(c.render.call(vm, h))
      .filter((n) => n.data.staticClass === 'mm-note').map(textOf);
    assert.ok(notes.some((t) => /Already at the default/.test(t)), 'no-op note renders');
    vm.clearCountdown();
    clearTimeout(vm.resetTimer);
  } finally { unstubRpc(); }
});

test('bands tab: any later band edit clears the reset note', () => {
  const calls = stubRpc([{ window: 60, applied: {} }]);
  try {
    const c = loadChunk();
    const vm = bandsVm(c, { config: { enable: true, mode: 0, sa: [], nsa: [], LTE: [] } });
    vm.resetDefault();
    assert.ok(vm.resetNote, 'note set');
    vm.toggleBand('sa', 41);
    assert.strictEqual(vm.resetNote, '', 'note cleared by a subsequent edit');
    assert.strictEqual(vm.resetTimer, null, 'and its timer is cancelled');
    vm.clearCountdown();
  } finally { unstubRpc(); }
});

test('LCD Display tab appears in the tab bar', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  const labels = walk(c.render.call(vm, h))
    .filter((n) => n.data.staticClass && /\bmm-tab\b/.test(n.data.staticClass))
    .map(textOf);
  assert.ok(labels.includes('LCD Display'), 'LCD Display tab rendered');
});

test('lcd tab: null snapshot shows Loading, no controls', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'lcd';
  vm.lcd = null;
  const txt = textOf(vm.renderLcd(h));
  assert.match(txt, /LCD Display/, 'card title present');
  assert.match(txt, /Loading/, 'loading placeholder');
});

test('lcd tab: unavailable hardware shows a static note, no checkbox', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'lcd';
  vm.lcd = Object.assign({}, LCD_NA);
  const txt = textOf(vm.renderLcd(h));
  assert.match(txt, /not available/i, 'unavailability note');
  assert.doesNotMatch(txt, /Show status on the front LCD/, 'no enable toggle');
});

test('lcd tab: enabled renders controls + Running status', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'lcd';
  vm.lcd = Object.assign({}, LCD_ON);
  vm.lcdBrightnessDraft = 80;
  const nodes = walk(vm.renderLcd(h));
  const txt = textOf(nodes);
  assert.match(txt, /Show status on the front LCD/, 'enable label');
  assert.match(txt, /Brightness/, 'brightness row');
  assert.match(txt, /Screen timeout/, 'timeout row');
  assert.match(txt, /Stay awake while charging/, 'stay-awake toggle');
  assert.match(txt, /overrides Screen timeout/, 'stay-awake overrides timeout');
  const pageSelect = nodes.find((n) => n.tag === 'select' &&
    walk(n).some((c) => c.tag === 'option' && textOf(c) === 'WiFi'));
  assert.equal(pageSelect, undefined, 'default page selector hidden in single-page mode');
  assert.match(txt, /only the Signal page/, 'single-page hint');
  assert.match(txt, /Running/, 'status Running');
  // knobs enabled when lc.enabled
  const num = nodes.find((n) => n.tag === 'input' && (n.data.attrs || {}).type === 'number');
  assert.ok(num && !num.data.attrs.disabled, 'brightness input enabled when on');
});

test('lcd tab: disabled greys the knobs but keeps the checkbox', () => {
  const c = loadChunk();
  const vm = makeVm(c, LIVE);
  vm.tab = 'lcd';
  vm.lcd = Object.assign({}, LCD_OFF);
  const nodes = walk(vm.renderLcd(h));
  const cb = nodes.find((n) => n.tag === 'input' && (n.data.attrs || {}).type === 'checkbox');
  assert.ok(cb && !cb.data.attrs.disabled, 'enable checkbox stays clickable');
  const num = nodes.find((n) => n.tag === 'input' && (n.data.attrs || {}).type === 'number');
  assert.ok(num && num.data.attrs.disabled, 'brightness disabled while off');
  assert.match(textOf(nodes), /Stopped/, 'status Stopped');
});

test('fetchLcd calls get_lcd and seeds the brightness draft', async () => {
  const calls = stubRpc([Object.assign({}, LCD_ON)]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    await vm.fetchLcd();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, ['sid', 'mudimodem', 'get_lcd', {}]);
    assert.equal(vm.lcd.enabled, true);
    assert.equal(vm.lcdBrightnessDraft, 80);
  } finally { unstubRpc(); }
});

test('applyLcd posts set_lcd with the patch and stores the fresh snapshot', async () => {
  const calls = stubRpc([Object.assign({}, LCD_ON)]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lcd = Object.assign({}, LCD_OFF);
    await vm.applyLcd({ enabled: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params[2], 'set_lcd');
    assert.deepEqual(calls[0].params[3], { enabled: true });
    assert.equal(vm.lcd.enabled, true);
    assert.equal(vm.lcdBusy, false);
  } finally { unstubRpc(); }
});

test('opening the lcd tab fetches get_lcd', async () => {
  const calls = stubRpc([Object.assign({}, LCD_OFF)]);
  try {
    const c = loadChunk();
    const vm = makeVm(c, LIVE);
    c.watch.tab.call(vm, 'lcd');
    await Promise.resolve(); await Promise.resolve();
    const lcdCalls = calls.filter((x) => x.params[2] === 'get_lcd');
    assert.equal(lcdCalls.length, 1, 'get_lcd called on tab open');
  } finally { unstubRpc(); }
});

test('applyLcd polls get_lcd until transitional Stopping/Starting state settles', async () => {
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const timers = [];
  global.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  global.clearTimeout = () => {};
  const calls = stubRpc([
    Object.assign({}, LCD_OFF, { running: true }),        // transitional set_lcd(false) reply
    Object.assign({}, LCD_ON, { running: false }),        // transitional set_lcd(true) reply
  ]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lcd = Object.assign({}, LCD_ON);
    const silentReplies = [
      Object.assign({}, LCD_OFF, { running: false }),
      Object.assign({}, LCD_ON, { running: true }),
    ];
    vm.rpcSilent = async () => silentReplies.shift();

    await vm.applyLcd({ enabled: false });
    assert.equal(vm.lcdPollTarget, false);
    assert.match(textOf(vm.renderLcd(h)), /Stopping/, 'shows Stopping… while transitional');
    assert.equal(timers.length, 1, 'scheduled follow-up poll');
    timers.shift()();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.lcdPollTarget, null, 'poll cleared once running settled');
    assert.equal(vm.lcd.running, false);
    assert.match(textOf(vm.renderLcd(h)), /Stopped/, 'status settled to Stopped');

    await vm.applyLcd({ enabled: true });
    assert.equal(vm.lcdPollTarget, true);
    assert.match(textOf(vm.renderLcd(h)), /Starting/, 'shows Starting… while transitional');
    assert.equal(timers.length, 1, 'scheduled follow-up poll');
    timers.shift()();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.lcdPollTarget, null, 'poll cleared once running settled');
    assert.equal(vm.lcd.running, true);
    assert.match(textOf(vm.renderLcd(h)), /Running/, 'status settled to Running');
    assert.equal(calls.length, 2);
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    unstubRpc();
  }
});

test('fetchLcd ignores stale reply superseded by a newer applyLcd', async () => {
  let resolveFetch;
  const origWin = global.window;
  global.window = {
    $rpcRequest: (m, params) => {
      if (params[2] === 'get_lcd') {
        return new Promise((res) => { resolveFetch = res; });
      }
      return Promise.resolve(Object.assign({}, LCD_OFF));
    },
  };
  try {
    const vm = makeVm(loadChunk(), LIVE);
    const pFetch = vm.fetchLcd();
    await vm.applyLcd({ enabled: false });
    assert.equal(vm.lcd.enabled, false);
    resolveFetch(Object.assign({}, LCD_ON));
    await pFetch;
    assert.equal(vm.lcd.enabled, false, 'stale get_lcd must not clobber newer set_lcd');
  } finally {
    global.window = origWin;
  }
});

test('reopening LCD tab or applying brightness preserves active startup poll and unsaved draft', async () => {
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const timers = [];
  global.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  global.clearTimeout = () => {};
  const calls = stubRpc([
    Object.assign({}, LCD_ON, { running: false, brightness: 90 }),
    Object.assign({}, LCD_ON, { running: false, brightness: 90 }),
    Object.assign({}, LCD_ON, { running: false, brightness: 67 }),
  ]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lcd = Object.assign({}, LCD_OFF, { brightness: 90 });
    const silentReplies = [
      Object.assign({}, LCD_ON, { running: false, brightness: 90 }),
      Object.assign({}, LCD_ON, { running: true, brightness: 67 }),
    ];
    vm.rpcSilent = async () => silentReplies.shift();

    await vm.applyLcd({ enabled: true });
    assert.equal(vm.lcdPollTarget, true);
    assert.equal(timers.length, 1);

    vm.lcdBrightnessDraft = 67;
    vm.lcdBrightnessDirty = true;
    timers.shift()();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.lcdBrightnessDraft, 67, 'poll must not overwrite unsaved brightness draft');
    assert.equal(vm.lcdPollTarget, true, 'poll remains active while still Starting…');
    assert.equal(timers.length, 1);

    await vm.fetchLcd();
    assert.equal(vm.lcdPollTarget, true, 'fetchLcd must preserve pending poll target');
    assert.equal(vm.lcdBrightnessDraft, 67, 'fetchLcd must not overwrite unsaved draft');

    await vm.applyLcd({ brightness: 67 });
    assert.equal(vm.lcdPollTarget, true, 'unrelated write must preserve pending poll target');
    assert.equal(vm.lcdBrightnessDirty, false, 'dirty flag cleared after brightness save');
    assert.equal(vm.lcdBrightnessDraft, 67);

    timers.shift()();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.lcdPollTarget, null, 'poll cleared once converged');
    assert.equal(vm.lcd.running, true);
    assert.equal(calls.length, 3);
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    unstubRpc();
  }
});

test('reopening LCD tab while set_lcd is in flight does not discard set_lcd result', async () => {
  let resolveSet;
  const origWin = global.window;
  global.window = {
    $rpcRequest: (m, params) => {
      if (params[2] === 'set_lcd') {
        return new Promise((res) => { resolveSet = res; });
      }
      return Promise.resolve(Object.assign({}, LCD_ON));
    },
  };
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lcd = Object.assign({}, LCD_ON);
    const pSet = vm.applyLcd({ enabled: false });
    await vm.fetchLcd();
    assert.equal(vm.lcdBusy, true);
    resolveSet(Object.assign({}, LCD_OFF));
    await pSet;
    assert.equal(vm.lcdBusy, false);
    assert.equal(vm.lcd.enabled, false, 'in-flight set_lcd result must not be discarded by fetchLcd');
    assert.equal(vm.lcd.running, false);
  } finally {
    global.window = origWin;
  }
});

test('delayed fetchLcd cannot overwrite a converged startup poll', async () => {
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const origWin = global.window;
  const timers = [];
  let resolveFetch;
  global.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  global.clearTimeout = () => {};
  global.window = {
    $rpcRequest: (m, params) => {
      if (params[2] === 'set_lcd') {
        return Promise.resolve(Object.assign({}, LCD_ON, { running: false }));
      }
      return new Promise((res) => { resolveFetch = res; });
    },
  };
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lcd = Object.assign({}, LCD_OFF);
    vm.rpcSilent = async () => Object.assign({}, LCD_ON, { running: true });

    await vm.applyLcd({ enabled: true });
    assert.equal(vm.lcdPollTarget, true);

    const pFetch = vm.fetchLcd();
    timers.shift()();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.lcdPollTarget, null);
    assert.equal(vm.lcd.running, true);

    resolveFetch(Object.assign({}, LCD_ON, { running: false }));
    await pFetch;
    assert.equal(vm.lcd.running, true, 'delayed fetchLcd must not overwrite converged state');
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    global.window = origWin;
  }
});

test('lcd tab: stay-awake toggle posts set_lcd and multi-page restores Default page', async () => {
  const calls = stubRpc([Object.assign({}, LCD_ON, { stay_awake_charging: false })]);
  try {
    const vm = makeVm(loadChunk(), LIVE);
    vm.lcd = Object.assign({}, LCD_ON);
    await vm.applyLcd({ stay_awake_charging: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params[2], 'set_lcd');
    assert.deepEqual(calls[0].params[3], { stay_awake_charging: false });
    assert.equal(vm.lcd.stay_awake_charging, false);

    vm.lcd = Object.assign({}, LCD_ON, { single_page: false, default_page: 2 });
    const txt = textOf(vm.renderLcd(h));
    assert.match(txt, /Default page/, 'selector returns when more than one page is mounted');
    assert.doesNotMatch(txt, /only the Signal page/, 'single-page hint hidden in multi-page mode');
  } finally { unstubRpc(); }
});

test('the Battery tab exists in the tab bar', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'mudimodem.js'), 'utf8');
  assert.ok(/\["battery", *"Battery"\]/.test(src), 'Battery tab not registered in TABS');
});

test('the battery chunk is lazy-loaded like the other tabs', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'mudimodem.js'), 'utf8');
  assert.ok(src.includes('gl-sdk4-ui-mudimodem-battery.common.js'), 'no lazy load of the battery chunk');
  assert.ok(/loadBattery/.test(src), 'loadBattery() missing');
});

test('the charge-limit form no longer lives in the main chunk', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'mudimodem.js'), 'utf8');
  // It moved to the Battery tab's own chunk. Two owners of one setting is the bug
  // this check prevents.
  assert.ok(!src.includes('applyBattLimit'), 'applyBattLimit still in the main chunk');
  assert.ok(!src.includes('get_battlimit'), 'get_battlimit still called from the main chunk');
  assert.ok(!src.includes('Battery charge limit'), 'the battery card is still rendered in Config');
});
