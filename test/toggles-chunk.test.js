// Custom toggles card (Config tab) in src/views/mudimodem.js.
// Run: node --test test/toggles-chunk.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SRC = path.join(__dirname, '..', 'src', 'views', 'mudimodem.js');

function loadChunk() {
  const module = { exports: {} };
  return eval(fs.readFileSync(SRC, 'utf8'));
}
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
function walk(node, out) {
  out = out || [];
  if (node == null || typeof node === 'string') return out;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, out)); return out; }
  out.push(node);
  walk(node.children, out);
  return out;
}
function makeVm(component) {
  const vm = Object.assign({}, component.data());
  vm.$store = { getters: { moduleStatus() { return {}; } } };
  for (const [k, fn] of Object.entries(component.methods || {})) vm[k] = fn.bind(vm);
  for (const [k, fn] of Object.entries(component.computed || {})) {
    Object.defineProperty(vm, k, { get: fn.bind(vm), configurable: true });
  }
  return vm;
}
// Both transports draw from one reply queue; calls record method + args.
function stubRpc(replies) {
  const calls = [];
  const take = () => replies.shift();
  global.window = {
    $getCookie: () => 'tok',
    $rpcRequest(method, params, opts) {
      calls.push({ via: 'rpcRequest', method: params[2], args: params[3], opts });
      const r = take();
      return (r instanceof Error) ? Promise.reject(r) : Promise.resolve(r);
    },
    $axios: {
      post(url, body, opts) {
        calls.push({ via: 'axios', method: body.params[2], args: body.params[3], opts });
        const r = take();
        return (r instanceof Error) ? Promise.reject(r) : Promise.resolve({ data: { result: r } });
      }
    }
  };
  return calls;
}
function unstub() { delete global.window; }
const tick = () => new Promise((r) => setImmediate(r));
// Replace setTimeout so pollToggles fires synchronously-on-demand.
function fakeTimers() {
  const queue = [];
  const real = global.setTimeout, realClear = global.clearTimeout;
  global.setTimeout = (fn) => { queue.push(fn); return queue.length; };
  global.clearTimeout = () => {};
  return {
    run() { const fns = queue.splice(0); fns.forEach((f) => f()); return fns.length; },
    restore() { global.setTimeout = real; global.clearTimeout = realClear; }
  };
}

const XRAY_OFF = { configured: true, toggles: [
  { id: 'xray', name: 'Xray tunnel', state: 'off', busy: false, last: null }] };

test('card is hidden while loading and when no toggles.json exists', () => {
  const vm = makeVm(loadChunk());
  assert.strictEqual(vm.renderToggles(h), null);
  vm.toggles = { configured: false, toggles: [] };
  assert.strictEqual(vm.renderToggles(h), null);
  // The Config panel still renders its three other cards.
  vm.deviceInfo = { model: 'm', cpu: 'c' };
  const cfg = vm.renderConfig(h);
  assert.strictEqual(cfg.children.length, 3);
  assert.ok(!textOf(cfg).includes('Custom toggles'));
});

test('a broken file shows its error and no switches', () => {
  const vm = makeVm(loadChunk());
  vm.toggles = { configured: true, error: 'toggles.json: not valid JSON', toggles: [] };
  const card = vm.renderToggles(h);
  const t = textOf(card);
  assert.ok(t.includes('Custom toggles'));
  assert.ok(t.includes('not valid JSON'));
  assert.strictEqual(walk(card).filter((n) => n.tag === 'button').length, 0);
});

test('renders name, state and the matching action button', () => {
  const vm = makeVm(loadChunk());
  vm.toggles = { configured: true, toggles: [
    { id: 'xray', name: 'Xray tunnel', state: 'off', busy: false, last: null },
    { id: 'vpn', name: 'VPN', state: 'on', busy: false, last: null },
    { id: 'agh', name: 'AdGuard', state: 'unknown', busy: false, last: null }] };
  const card = vm.renderToggles(h);
  const t = textOf(card);
  assert.ok(t.includes('Xray tunnel') && t.includes('VPN') && t.includes('AdGuard'));
  const buttons = walk(card).filter((n) => n.tag === 'button').map(textOf);
  assert.deepStrictEqual(buttons, ['Turn on', 'Turn off', 'Turn on']);
  assert.ok(t.includes('Unknown'));
  // Commands are never part of the page.
  assert.ok(!t.includes('/usr/sbin'));
  // Config panel now has the fourth card.
  vm.deviceInfo = { model: 'm', cpu: 'c' };
  assert.strictEqual(vm.renderConfig(h).children.length, 4);
});

test('busy entry shows Switching... and a disabled button', () => {
  const vm = makeVm(loadChunk());
  vm.toggles = { configured: true, toggles: [
    { id: 'xray', name: 'Xray tunnel', state: 'switching', busy: true, last: null }] };
  const card = vm.renderToggles(h);
  assert.ok(textOf(card).includes('Switching...'));
  const btn = walk(card).find((n) => n.tag === 'button');
  assert.strictEqual(btn.data.attrs.disabled, true);
});

test('failed last run shows exit code / timeout and output', () => {
  const vm = makeVm(loadChunk());
  vm.toggles = { configured: true, toggles: [
    { id: 'xray', name: 'Xray', state: 'off', busy: false,
      last: { ok: false, action: 'on', rc: 1, timed_out: false, output: 'tun0 did not come up' } },
    { id: 'vpn', name: 'VPN', state: 'off', busy: false,
      last: { ok: false, action: 'on', rc: 143, timed_out: true, output: '' } }] };
  const t = textOf(vm.renderToggles(h));
  assert.ok(t.includes('Last on failed (exit 1): tun0 did not come up'));
  assert.ok(t.includes('Last on failed (timed out)'));
});

test('Config tab open fetches get_toggles over the silent transport', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  const calls = stubRpc([null, null, null, XRAY_OFF]);
  try {
    comp.watch.tab.call(vm, 'config');
    await tick(); await tick();
    const c = calls.find((x) => x.method === 'get_toggles');
    assert.ok(c, 'get_toggles called');
    assert.strictEqual(c.via, 'axios');
  } finally { unstub(); }
});

test('setToggle sends only id + state, then polls until a result exists', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  const timers = fakeTimers();
  const calls = stubRpc([
    { ok: true, started: true },                                                     // set_toggle
    { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'off', busy: false, last: null }] }, // helper not started yet
    { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'switching', busy: true, last: null }] },
    { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'on', busy: false,
      last: { ok: true, action: 'on', rc: 0, timed_out: false, output: '' } }] }
  ]);
  try {
    await vm.setToggle('xray', 'on');
    assert.deepStrictEqual(calls[0].args, { id: 'xray', state: 'on' });
    assert.strictEqual(calls[0].method, 'set_toggle');
    assert.strictEqual(calls[0].via, 'rpcRequest');
    assert.strictEqual(vm.togglePending.xray, true);
    // Poll 1: not busy but no result yet -> keep waiting (stale result was deleted).
    timers.run(); await tick(); await tick();
    assert.strictEqual(vm.togglePending.xray, true);
    // Poll 2: busy.
    timers.run(); await tick(); await tick();
    assert.strictEqual(vm.togglePending.xray, true);
    // Poll 3: done.
    timers.run(); await tick(); await tick();
    assert.ok(!vm.togglePending.xray);
    assert.strictEqual(vm.toggles.toggles[0].state, 'on');
    assert.strictEqual(timers.run(), 0, 'polling stopped');
    // A second click while pending is ignored.
  } finally { timers.restore(); unstub(); }
});

test('early helper failure ends Switching on the next poll', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  const timers = fakeTimers();
  const failed = { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'off', busy: false,
    last: { ok: false, action: 'on', rc: 2, timed_out: false, output: 'no on command for xray' } }] };
  stubRpc([{ ok: true, started: true }, failed]);
  try {
    await vm.setToggle('xray', 'on');
    assert.strictEqual(vm.togglePending.xray, true);
    timers.run(); await tick(); await tick();
    assert.ok(!vm.togglePending.xray, 'a failed result resolves immediately');
    const txt = textOf(vm.renderToggles(h));
    assert.ok(!txt.includes('Switching'), 'card must not stay on Switching');
    assert.ok(txt.includes('no on command'));
    assert.strictEqual(timers.run(), 0, 'polling stopped');
  } finally { timers.restore(); unstub(); }
});

test('not-busy with no result gives up after the grace window, not TOGGLE_POLL_MAX', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  vm.TOGGLE_POLL_MAX = 330;
  const timers = fakeTimers();
  const idle = { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'off', busy: false, last: null }] };
  const replies = [{ ok: true, started: true }];
  for (let i = 0; i < vm.TOGGLE_IDLE_GRACE + 2; i++) replies.push(idle);
  stubRpc(replies);
  try {
    await vm.setToggle('xray', 'on');
    for (let i = 1; i < vm.TOGGLE_IDLE_GRACE; i++) {
      timers.run(); await tick(); await tick();
      assert.strictEqual(vm.togglePending.xray, true, 'still waiting inside the grace window (poll ' + i + ')');
    }
    timers.run(); await tick(); await tick();
    assert.ok(!vm.togglePending.xray, 'grace window ends the wait');
    assert.ok(vm.toggleErr.includes('stopped without a result'));
    assert.ok(!vm.toggleErr.includes('reload the page'), 'must not be the 11-minute poll-cap error');
    const txt = textOf(vm.renderToggles(h));
    assert.ok(!txt.includes('Switching'));
    assert.ok(txt.includes('stopped without a result'));
    assert.strictEqual(timers.run(), 0, 'polling stopped well short of TOGGLE_POLL_MAX');
  } finally { timers.restore(); unstub(); }
});

test('a missed poll does not burn the idle grace window', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  vm.TOGGLE_IDLE_GRACE = 2;
  const timers = fakeTimers();
  const done = { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'on', busy: false,
    last: { ok: true, action: 'on', rc: 0, timed_out: false, output: '' } }] };
  stubRpc([{ ok: true, started: true }, null, null, done]);
  try {
    await vm.setToggle('xray', 'on');
    timers.run(); await tick(); await tick();
    timers.run(); await tick(); await tick();
    assert.strictEqual(vm.togglePending.xray, true, 'two missed polls are not a dead helper');
    assert.strictEqual(vm.toggleErr, '');
    timers.run(); await tick(); await tick();
    assert.ok(!vm.togglePending.xray);
    assert.strictEqual(vm.toggleErr, '');
    assert.strictEqual(vm.toggles.toggles[0].state, 'on');
  } finally { timers.restore(); unstub(); }
});

test('a rejected set_toggle clears pending and shows the backend error', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  stubRpc([{ ok: false, error: 'unknown toggle' }]);
  try {
    await vm.setToggle('xray', 'on');
    assert.ok(!vm.togglePending.xray);
    assert.strictEqual(vm.toggleErr, 'unknown toggle');
    assert.ok(textOf(vm.renderToggles(h)).includes('unknown toggle'));
  } finally { unstub(); }
});

test('double click while switching sends one request', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  const timers = fakeTimers();
  const calls = stubRpc([{ ok: true, started: true }]);
  try {
    const p1 = vm.setToggle('xray', 'on');
    const p2 = vm.setToggle('xray', 'on');
    await p1; await p2;
    assert.strictEqual(calls.filter((c) => c.method === 'set_toggle').length, 1);
  } finally { timers.restore(); unstub(); }
});

test('detail line shows only while on, and its column only when some row has one', () => {
  const vm = makeVm(loadChunk());
  vm.toggles = { configured: true, toggles: [
    { id: 'xray', name: 'Xray', state: 'off', busy: false, detail: null, last: null },
    { id: 'demo', name: 'Demo', state: 'off', busy: false, detail: null, last: null }] };
  let card = vm.renderToggles(h);
  let grid = walk(card).find((n) => (n.data.staticClass || '').split(' ').includes('mm-tg'));
  assert.ok(!grid.data.staticClass.includes('mm-tg4'), 'no detail => three columns');
  assert.strictEqual(walk(card).filter((n) => n.data.staticClass === 'mm-tg-d').length, 0);

  vm.toggles = { configured: true, toggles: [
    { id: 'xray', name: 'Xray', state: 'on', busy: false, detail: '203.0.113.20', last: null },
    { id: 'demo', name: 'Demo', state: 'off', busy: false, detail: null, last: null }] };
  card = vm.renderToggles(h);
  grid = walk(card).find((n) => (n.data.staticClass || '').split(' ').includes('mm-tg'));
  assert.ok(grid.data.staticClass.includes('mm-tg4'), 'detail => four columns');
  const cells = walk(card).filter((n) => n.data.staticClass === 'mm-tg-d').map(textOf);
  assert.deepStrictEqual(cells, ['203.0.113.20', ''], 'one cell per row keeps the grid aligned');
  // Row order in the grid: name, state, detail, button.
  assert.deepStrictEqual(grid.children.slice(0, 4).map((n) => n.data.key),
    ['tg-k-xray', 'tg-b-xray', 'tg-d-xray', 'tg-a-xray']);

  // While switching the old address is hidden.
  vm.togglePending = { xray: true };
  card = vm.renderToggles(h);
  assert.ok(!textOf(card).includes('203.0.113.20'));
});

test('card refresh rides on the strip timer: config tab only, every 3rd tick, never while pending', () => {
  const vm = makeVm(loadChunk());
  let n = 0;
  vm.fetchToggles = () => { n++; return Promise.resolve(); };
  // A file without detail is never re-polled, even on the Config tab.
  vm.toggles = XRAY_OFF;
  vm.tab = 'config';
  for (let i = 0; i < 6; i++) vm.toggleTick();
  assert.strictEqual(n, 0, 'no has_detail => no periodic refresh');
  vm.toggles = { configured: true, toggles: [
    { id: 'xray', name: 'Xray', state: 'off', busy: false, has_detail: true, detail: null, last: null }] };
  vm.toggleTicks = 0;
  vm.tab = 'status';
  for (let i = 0; i < 6; i++) vm.toggleTick();
  assert.strictEqual(n, 0, 'other tab => no refresh');
  vm.tab = 'config';
  vm.toggleTick(); vm.toggleTick();
  assert.strictEqual(n, 0);
  vm.toggleTick();
  assert.strictEqual(n, 1, 'third tick refreshes');
  vm.togglePending = { xray: true };
  for (let i = 0; i < 6; i++) vm.toggleTick();
  assert.strictEqual(n, 1, 'pending switch => pollToggles owns the refresh');
  vm.togglePending = {};
  vm.toggleFetching = true;
  for (let i = 0; i < 6; i++) vm.toggleTick();
  assert.strictEqual(n, 1, 'fetch in flight => skip');
  vm.toggleFetching = false;
  vm.toggles = { configured: false, toggles: [] };
  for (let i = 0; i < 6; i++) vm.toggleTick();
  assert.strictEqual(n, 1, 'no toggles.json => no refresh');
});

test('strip poll interval also ticks the toggle card (no timer of its own)', () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  const realSI = global.setInterval;
  const fns = [];
  global.setInterval = (fn) => { fns.push(fn); return 1; };
  global.window = {};
  let strip = 0, ticks = 0;
  vm.fetchStripHistory = () => { strip++; };
  vm.toggleTick = () => { ticks++; };
  try {
    vm.startStripPoll();
    assert.strictEqual(fns.length, 1, 'one interval');
    fns[0]();
    assert.strictEqual(ticks, 1);
    assert.strictEqual(strip, 2, 'initial fetch + interval');
  } finally { global.setInterval = realSI; unstub(); }
});

test('poll gives up after TOGGLE_POLL_MAX and teardown stops polling', async () => {
  const comp = loadChunk();
  const vm = makeVm(comp);
  vm.toggles = XRAY_OFF;
  vm.TOGGLE_POLL_MAX = 2;
  const timers = fakeTimers();
  const busy = { configured: true, toggles: [{ id: 'xray', name: 'X', state: 'switching', busy: true, last: null }] };
  stubRpc([{ ok: true, started: true }, busy, busy, busy]);
  try {
    await vm.setToggle('xray', 'on');
    timers.run(); await tick(); await tick();
    timers.run(); await tick(); await tick();
    assert.ok(!vm.togglePending.xray);
    assert.ok(vm.toggleErr.includes('No result'));
    // Teardown: a pending timer must not fetch.
    vm.togglePending = { xray: true };
    vm.pollToggles();
    comp.beforeDestroy.call(vm);
    assert.strictEqual(vm.pollStopped, true);
  } finally { timers.restore(); unstub(); }
});
