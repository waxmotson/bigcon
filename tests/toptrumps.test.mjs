/*
 * toptrumps.html — THE BIG CON TOP TRUMPS.
 *
 * The deck is every exhibit from every edition, and the game runs on the main game's own
 * connection system (net.js's CloudflarePeer). Here a host and guests each get a private copy
 * of the module graph (the harness's ?gen= loader), with their own stub DOM and virtual clock,
 * and talk through an in-memory fake of the Cloudflare relay's websocket protocol
 * (join / ready / incoming / data / left / host_back).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot, makeClock, pump } from './helpers/harness.mjs';
import { ENV_NAMES } from './helpers/fresh-loader.mjs';

/* ---------- a fake of the Cloudflare relay (cloudflare-relay/src/index.js) ---------- */
function makeRelay() {
  const rooms = new Map();
  let gseq = 0;
  const room = name => { if (!rooms.has(name)) rooms.set(name, { host: null, guests: new Map() }); return rooms.get(name); };
  const deliver = (ws, msg) => queueMicrotask(() => { if (ws.readyState === 1) ws._emit('message', { data: JSON.stringify(msg) }); });
  class FakeWS {
    constructor(url) {
      const m = /\/ws\/([^?]+)\?role=(host|guest)/.exec(url);
      this.room = decodeURIComponent(m[1]).toUpperCase(); this.role = m[2];
      this.readyState = 0; this.ls = {}; this.id = null; this.joined = false;
      queueMicrotask(() => { this.readyState = 1; this._emit('open', {}); });
    }
    addEventListener(t, f) { (this.ls[t] || (this.ls[t] = [])).push(f); }
    _emit(t, ev) { for (const f of this.ls[t] || []) f(ev); }
    send(s) {
      const msg = JSON.parse(s), r = room(this.room);
      if (msg.type === 'join') {
        if (this.role === 'host') {
          if (r.host && r.host !== this && r.host.readyState === 1) { deliver(this, { type: 'error', code: 'host-taken', message: 'taken' }); return; }
          r.host = this; this.id = 'host'; this.joined = true;
          deliver(this, { type: 'ready', id: 'host' });
          for (const [id, g] of r.guests) { deliver(this, { type: 'incoming', id }); deliver(g, { type: 'host_back' }); }
        } else {
          if (!r.host || r.host.readyState !== 1) { deliver(this, { type: 'error', code: 'peer-unavailable', message: 'no host' }); queueMicrotask(() => this.close()); return; }
          this.id = 'g' + (++gseq); this.joined = true; r.guests.set(this.id, this);
          deliver(this, { type: 'ready', id: this.id });
          deliver(r.host, { type: 'incoming', id: this.id });
        }
        return;
      }
      if (!this.joined) return;
      if (msg.type === 'data') {
        if (this.role === 'guest') { if (r.host) deliver(r.host, { type: 'data', source: this.id, data: msg.data }); }
        else { const g = r.guests.get(msg.target); if (g) deliver(g, { type: 'data', data: msg.data }); }
      } else if (msg.type === 'leave' && this.role === 'host') { const g = r.guests.get(msg.target); if (g) g.close(); }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const r = room(this.room);
      if (this.role === 'guest' && this.joined) { r.guests.delete(this.id); if (r.host && r.host.readyState === 1) deliver(r.host, { type: 'left', id: this.id }); }
      if (this.role === 'host' && r.host === this) { r.host = null; for (const g of r.guests.values()) deliver(g, { type: 'host_lost' }); }
      queueMicrotask(() => this._emit('close', {}));
    }
  }
  return { FakeWS, rooms };
}

/* ---------- one browser tab: a private module instance with its own stub DOM and clock ---------- */
globalThis.__BIGCON_ENVS = globalThis.__BIGCON_ENVS || {};
let gen = 90000;
function stubEl(id) {
  const cl = new Set();
  return {
    id, style: { setProperty() {} }, dataset: {}, value: '', textContent: '', innerHTML: '', disabled: false, checked: false, scrollTop: 0, scrollHeight: 0,
    classList: { add: c => cl.add(c), remove: c => cl.delete(c), contains: c => cl.has(c), toggle: c => (cl.has(c) ? cl.delete(c) : cl.add(c)) },
    addEventListener() {}, focus() {}, click() {}, appendChild() {},
  };
}
async function openTab(relay) {
  const g = ++gen;
  const clock = makeClock();
  const els = new Map();
  const el = id => { if (!els.has(id)) els.set(id, stubEl(id)); return els.get(id); };
  const mapStore = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
  const errors = [];
  const env = {
    document: { getElementById: el, addEventListener() {}, createElement: () => stubEl('x'), body: { appendChild() {} }, activeElement: null },
    window: { addEventListener() {} }, location: { search: '', hostname: 'localhost', reload() {} },
    localStorage: mapStore(), sessionStorage: mapStore(), crypto: globalThis.crypto, navigator: {},
    requestAnimationFrame: () => 0,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    console: { log() {}, warn() {}, error: (...a) => errors.push(a.join(' ')) },
    Notification: undefined, Peer: undefined, WebSocket: relay.FakeWS, BUILD_COMMIT: 'dev',
  };
  for (const n of ENV_NAMES) assert.ok(n in env, 'env has ' + n);
  globalThis.__BIGCON_ENVS[g] = env;
  const mod = await import(pathToFileURL(path.join(repoRoot, 'static/toptrumps/toptrumps.js')).href + '?gen=' + g);
  return { mod, tt: mod.__tt, clock, el, errors };
}
/* run every tab's clock forward together, letting the wire settle between steps */
async function tick(tabs, ms = 250, steps = 1) {
  for (let i = 0; i < steps; i++) { await pump(12); for (const t of tabs) t.clock.advance(ms); await pump(12); for (const t of tabs) t.clock.advance(30); }
}
const total = H => H.g.players.reduce((a, p) => a + p.hand.length, 0) + H.g.pot.length + H.g.shown.length;

test('the deck is every exhibit from every edition: classic, Geography DLC and Global Edition', async () => {
  const relay = makeRelay();
  const { mod } = await openTab(relay);
  const data = await import(pathToFileURL(path.join(repoRoot, 'static/js/data.js')).href);
  const world = await import(pathToFileURL(path.join(repoRoot, 'static/js/world.js')).href);
  const want = data.BASE_NODES.length + data.GEO_NODES.length + world.WORLD_NODES.length;
  assert.equal(mod.CARDS.length, want, 'one card per exhibit');
  assert.equal(new Set(mod.CARDS.map(c => c.id)).size, want, 'no duplicates');
  for (const n of data.BASE_NODES.concat(data.GEO_NODES, world.WORLD_NODES)) assert.ok(mod.CMAP[n.id], n.id + ' is in the deck');
  assert.equal(mod.CARDS.filter(c => c.ed === 'geo').length, data.GEO_NODES.length);
  assert.equal(mod.CARDS.filter(c => c.ed === 'world').length, world.WORLD_NODES.length);
  for (const c of mod.CARDS) {
    for (const st of mod.STATS) {
      assert.ok(Number.isFinite(c.s[st.k]) && c.s[st.k] >= 0, c.id + ' ' + st.k + ' is a number');
      assert.ok(c.p[st.k] > 0 && c.p[st.k] < 1, c.id + ' ' + st.k + ' has a percentile');
    }
    if (c.n.image) assert.ok(fs.existsSync(path.join(repoRoot, c.n.image.replace(/^\.\//, ''))), c.id + ': ' + c.n.image + ' exists');
    assert.match(mod.cardHTML(c.id), /class="tt/, c.id + ' renders');
  }
  const qantas = mod.CMAP.qantas;
  assert.equal(qantas.s.inc, 2); assert.equal(qantas.s.cost, 20); assert.equal(qantas.s.yld, 10);
});

test('host + guest + bots play a whole game over the relay; hands stay private; NEW DEAL keeps the room', async () => {
  const relay = makeRelay();
  const A = await openTab(relay), B = await openTab(relay);
  const tabs = [A, B];
  A.tt.hostCreate('Hosty');
  await tick(tabs);
  assert.equal(A.tt.L.view && A.tt.L.view.phase, 'lobby', 'the host is in its lobby');
  assert.ok(relay.rooms.has('TT-' + A.tt.L.code), 'Top Trumps rooms live under TT- on the relay');

  B.tt.guestJoin('Guesty', A.tt.L.code);
  await tick(tabs, 250, 2);
  assert.equal(A.tt.H.seats.length, 2, 'the guest took a seat');
  assert.equal(B.tt.L.myIdx, 1);
  assert.equal(B.tt.L.view.seats[1].name, 'Guesty');

  /* the guest picks a face through the wire; a face someone else holds is refused */
  B.tt.act({ t: 'pick', char: 'tomkins' });
  await tick(tabs);
  assert.equal(A.tt.H.seats[1].char === 'tomkins' || A.tt.H.seats[0].char === 'tomkins', true);
  if (A.tt.H.seats[0].char !== 'tomkins') assert.equal(A.tt.H.seats[1].char, 'tomkins');

  A.tt.hostAddBot(); A.tt.hostAddBot();
  A.tt.hostSetting('size', '24'); A.tt.hostSetting('cap', '30'); A.tt.hostSetting('timer', '15');
  B.tt.act({ t: 'chat', text: 'quite frankly' });
  await tick(tabs);
  assert.equal(B.tt.L.view.seats.length, 4);
  assert.equal(B.tt.L.view.settings.size, '24');
  assert.equal(B.tt.L.view.chat.at(-1).t, 'quite frankly');

  A.tt.hostStart();
  await tick(tabs);
  const H = A.tt.H;
  assert.equal(H.g.deckSize, 24);
  assert.deepEqual(H.g.players.map(p => p.hand.length), [6, 6, 6, 6], 'dealt evenly');

  let sawReveal = false, sawGuestCall = false, guard = 0;
  while (H.phase !== 'over' && guard++ < 4000) {
    for (const [t, me] of [[A, 0], [B, 1]]) {
      const v = t.tt.L.view;
      if (v.phase === 'choose' && v.chooser === me && v.myTop) {
        t.tt.act({ t: 'choose', stat: 'fine' });
        if (me === 1) sawGuestCall = true;
      }
    }
    await tick(tabs, 250);
    if (H.g) assert.equal(total(H), 24, 'no card is ever lost or duplicated');
    const bv = B.tt.L.view;
    if (bv.phase === 'reveal') { sawReveal = true; assert.ok(bv.shown.length >= 2, 'every player still in flips'); }
    assert.ok(!JSON.stringify(bv).includes('"hand"'), 'a guest never receives anybody’s hand');
    if (bv.phase === 'choose' && bv.myTop && H.g && bv.key === H.g.key) assert.equal(bv.myTop, H.g.players[1].hand[0], 'the guest sees only its own top card');
  }
  assert.equal(H.phase, 'over', 'the game ends (all cards or the round limit)');
  assert.ok(sawReveal && sawGuestCall);
  assert.ok(H.g.winners.length >= 1);
  assert.equal(B.tt.L.view.phase, 'over');
  assert.deepEqual(B.tt.L.view.winners, H.g.winners);
  assert.ok(H.g.round <= 30);

  A.tt.hostNewDeal();
  await tick(tabs);
  assert.equal(B.tt.L.view.phase, 'lobby', 'back in the lobby, same room');
  assert.equal(A.tt.H.seats.length, 4, 'the guest and the bots keep their seats');
  assert.deepEqual(A.errors.concat(B.errors), []);
});

test('a guest who drops mid-game keeps the seat: its card plays itself, and it rejoins on reconnect', async () => {
  const relay = makeRelay();
  const A = await openTab(relay), B = await openTab(relay);
  const tabs = [A, B];
  A.tt.hostCreate('Hosty');
  await tick(tabs);
  B.tt.guestJoin('Guesty', A.tt.L.code);
  await tick(tabs, 250, 2);
  A.tt.hostSetting('timer', '0');
  A.tt.hostStart();
  await tick(tabs);
  const H = A.tt.H;
  H.g.chooser = 1; H.phase = 'choose';
  /* the guest's socket dies */
  const r = relay.rooms.get('TT-' + A.tt.L.code);
  [...r.guests.values()][0].close();
  await tick(tabs);
  assert.equal(H.seats[1].dc, true, 'seat held');
  /* with no timer, an away chooser's card still calls itself */
  const before = H.g.round;
  await tick([A], 250, 32);
  assert.ok(H.g.round > before || H.phase === 'over', 'the game did not stall on the away seat');
  /* the guest's retry reconnects and reclaims the same seat */
  await tick(tabs, 1000, 8);
  assert.equal(H.seats.length, 2, 'no duplicate seat');
  assert.equal(H.seats[1].dc, false, 'back at the table');
  assert.equal(B.tt.L.myIdx, 1);
});
