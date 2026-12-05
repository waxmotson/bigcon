'use strict';
/* THE BIG CON — TOP TRUMPS (toptrumps.html).
   Every exhibit from the classic board, the Geography DLC and the Global Edition becomes a card;
   the stats are read off the game's own data modules, so the deck can't drift from the rules.
   Multiplayer runs on the same connection systems as the main game: net.js's Cloudflare relay
   (CloudflarePeer, with the same host secret) or the PeerJS / WebRTC fallback, chosen by the same
   #transportMode setting. The host is authoritative; every guest receives its own view (nobody
   sees another player's top card until the flip). Rooms live under "TT-<buzzword>" so they never
   collide with a Big Con room of the same buzzword. */
import { BASE_NODES, GEO_NODES, TYPE_COLORS, CHARS, PCOLORS, MAXPLAYERS, BUZZWORDS, charMeta, charSrc, codeLabel, genCode, matchBuzzword } from '../js/data.js';
import { WORLD_NODES } from '../js/world.js';
import { selectedPeerClass, loadTransportSettings, BIGCON_PEER_OPTIONS, PFX, RELAY_FATAL_HOST_ERRORS, HEARTBEAT_MS, CONN_TIMEOUT_MS } from '../js/net.js';
import { Net } from '../js/state.js';
import { esc, shuffle } from '../js/util.js';

const $ = id => document.getElementById(id);
const ROOM_PREFIX = 'TT-';
const REVEAL_MS = 4200;

/* ================= THE DECK ================= */
const dollars = s => [...String(s || '').matchAll(/\$(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0);
const words = s => String(s || '').split(/\s+/).filter(Boolean).length;
export const STATS = [
  { k: 'inc', label: 'INCOME', fmt: v => '$' + v, get: n => n.income | 0 },
  { k: 'cost', label: 'SEIZE PRICE', fmt: v => '$' + v, get: n => n.cost | 0 },
  { k: 'yld', label: 'YIELD', fmt: v => v + '%', get: n => n.cost ? Math.round(100 * (n.income | 0) / n.cost) : 0 },
  { k: 'pay', label: 'PAYDAY', fmt: v => '$' + v, get: n => dollars(n.sp) },
  { k: 'fine', label: 'FINE PRINT', fmt: v => String(v), get: n => words(n.sp) },
];
const STATMAP = Object.fromEntries(STATS.map(s => [s.k, s]));
const EDS = {
  classic: { label: 'CLASSIC', letter: 'C' },
  geo: { label: 'GEOGRAPHY DLC', letter: 'G' },
  world: { label: 'GLOBAL EDITION', letter: 'W' },
};
export const CARDS = [];
export const CMAP = {};
function addCards(list, ed) {
  list.forEach((n, i) => {
    const c = { id: n.id, n, ed, code: EDS[ed].letter + (i + 1), name: n.name.join(' '), s: {}, p: {} };
    STATS.forEach(st => { c.s[st.k] = st.get(n); });
    CARDS.push(c); CMAP[c.id] = c;
  });
}
addCards(BASE_NODES, 'classic');
addCards(GEO_NODES, 'geo');
addCards(WORLD_NODES, 'world');
/* percentile of each stat across the whole deck: draws the bars and drives the bots */
STATS.forEach(st => {
  const vals = CARDS.map(c => c.s[st.k]);
  CARDS.forEach(c => {
    const v = c.s[st.k];
    let lo = 0, eq = 0;
    for (const x of vals) { if (x < v) lo++; else if (x === v) eq++; }
    c.p[st.k] = (lo + eq / 2) / vals.length;
  });
});
const colorOf = c => TYPE_COLORS[c.n.type] || '#6b4fa0';
/* the stat a sensible player calls: the one where this card ranks highest in the deck */
export function bestStat(id) {
  const c = CMAP[id]; if (!c) return STATS[0].k;
  let best = STATS[0].k;
  for (const st of STATS) if (c.p[st.k] > c.p[best]) best = st.k;
  return best;
}
const conScore = id => { const c = CMAP[id]; return c ? STATS.reduce((a, st) => a + c.p[st.k], 0) : 0; };

/* ================= LOCAL STATE ================= */
const L = { role: null, myIdx: 0, name: '', pid: '', code: '', label: '', peer: null, conn: null, view: null, deadline: 0, tableKey: '' };
/* host-only: the seats, the lobby settings and the game */
const H = {
  seats: [], /* {pid,name,char,bot,conn,dc,spect} — row 0 is always the host */
  settings: { classic: true, geo: true, world: true, size: '40', cap: '40', timer: '30' },
  chat: [], phase: 'lobby', g: null,
};

function playerId() {
  const key = 'bigcon-tt-player-id';
  let id = null;
  try { id = sessionStorage.getItem(key); } catch (_) {}
  if (!id) { id = crypto.randomUUID(); try { sessionStorage.setItem(key, id); } catch (_) {} }
  return id;
}
const cleanName = s => String(s || '').replace(/[<>&"'`]/g, '').trim().slice(0, 40);
let toastT = null;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600); }
function setNetStatus(msg, err) { const el = $('netStatus'); if (!el) return; el.textContent = msg || ''; el.className = err ? 'err' : ''; }
function showFatal(msg) {
  const ov = document.createElement('div'); ov.className = 'fatal';
  ov.innerHTML = '<div class="box"><div class="serif" style="font-size:24px;color:#ff6b5e;margin-bottom:8px">CONNECTION LOST</div><p>' + esc(msg) + '</p><button class="gobtn" onclick="location.reload()">RELOAD</button></div>';
  document.body.appendChild(ov);
}

/* ================= HOST: SEATS, LOBBY, CHAT ================= */
const seatName = i => (H.seats[i] && H.seats[i].name) || 'Player';
const seatColor = i => { const s = H.seats[i]; return (s && charMeta(s.char) && charMeta(s.char).color) || PCOLORS[i % PCOLORS.length]; };
function freeChar() {
  const used = new Set(H.seats.map(s => s.char));
  const free = CHARS.filter(c => !used.has(c.id));
  return free.length ? free[Math.floor(Math.random() * free.length)].id : null;
}
function addChat(i, text) {
  text = String(text || '').trim().slice(0, 140);
  if (!text || !H.seats[i]) return;
  H.chat.push({ n: seatName(i), c: seatColor(i), t: text });
  if (H.chat.length > 60) H.chat.splice(0, H.chat.length - 60);
  push();
}
function tape(line) {
  const g = H.g; if (!g) return;
  g.tape.push(line);
  if (g.tape.length > 60) g.tape.splice(0, g.tape.length - 60);
}
function hostAddBot() {
  if (H.phase !== 'lobby') return;
  if (H.seats.length >= MAXPLAYERS) { toast('The table is full.'); return; }
  const ch = freeChar(); if (!ch) { toast('Every face is taken.'); return; }
  const n = H.seats.filter(s => s.bot).length + 1;
  H.seats.push({ pid: 'bot' + n + '-' + ch, name: 'BOT ' + (charMeta(ch).name || ch).toUpperCase(), char: ch, bot: true, conn: null });
  push();
}
function hostKickBot(i) {
  if (H.phase !== 'lobby' || i === 0 || !H.seats[i] || !H.seats[i].bot) return;
  H.seats.splice(i, 1); push();
}
function hostPick(i, ch) {
  if (H.phase !== 'lobby' || !H.seats[i] || !charMeta(ch)) return;
  if (H.seats.some((s, k) => k !== i && s.char === ch)) return;
  H.seats[i].char = ch; push();
}
function hostSetting(k, v) {
  if (H.phase !== 'lobby' || !(k in H.settings)) return;
  H.settings[k] = typeof H.settings[k] === 'boolean' ? !!v : String(v);
  if (!H.settings.classic && !H.settings.geo && !H.settings.world) { H.settings[k] = true; toast('The deck needs at least one edition.'); }
  push();
}
function deckPool() { return CARDS.filter(c => H.settings[c.ed]).map(c => c.id); }

/* ================= HOST: THE GAME ================= */
function hostStart() {
  if (H.phase !== 'lobby') return;
  const np = H.seats.length;
  if (np < 2) { toast('Top Trumps needs two players. Add a bot.'); return; }
  const pool = shuffle(deckPool());
  const want = H.settings.size === 'all' ? pool.length : Math.min(pool.length, Number(H.settings.size) || 40);
  const per = Math.floor(want / np);
  if (per < 1) { toast('Not enough cards for this table. Turn an edition on or pick a bigger deck.'); return; }
  const deck = pool.slice(0, per * np);
  const players = H.seats.map(() => ({ hand: [], out: false, won: 0 }));
  deck.forEach((id, j) => players[j % np].hand.push(id));
  H.seats.forEach(s => { s.spect = false; });
  H.g = {
    players, pot: [], chooser: Math.floor(Math.random() * np), round: 1,
    cap: Number(H.settings.cap) || 0, timer: Number(H.settings.timer) || 0,
    stat: null, shown: [], result: null, winners: null, why: '', tape: [], deckSize: deck.length,
    key: 0, deadline: 0, tC: null, tR: null,
  };
  H.phase = 'choose';
  tape('🃏 The deck is cut: ' + deck.length + ' exhibits, ' + per + ' each. ' + seatName(H.g.chooser) + ' calls first.');
  armChooser();
  push();
}
function aliveIdx() { const g = H.g; return g.players.map((p, k) => k).filter(k => g.players[k].hand.length > 0); }
function armChooser() {
  const g = H.g; if (!g) return;
  clearTimeout(g.tC); g.tC = null; g.key++;
  const s = H.seats[g.chooser];
  const top = g.players[g.chooser].hand[0];
  const auto = !s || s.bot || s.dc;
  g.deadline = !auto && g.timer ? Date.now() + g.timer * 1000 : 0;
  if (auto) g.tC = setTimeout(() => hostChoose(g.chooser, bestStat(top)), s && s.bot ? 1300 + Math.random() * 1300 : 2500);
  else if (g.timer) g.tC = setTimeout(() => { tape('⏱ ' + seatName(g.chooser) + ' ran out of time, so the card calls itself.'); hostChoose(g.chooser, bestStat(top)); }, g.timer * 1000);
}
function hostChoose(pi, stat) {
  const g = H.g;
  if (!g || H.phase !== 'choose' || pi !== g.chooser || !STATMAP[stat]) return;
  clearTimeout(g.tC); g.tC = null; g.deadline = 0;
  const shown = aliveIdx().map(k => ({ pi: k, id: g.players[k].hand.shift() }));
  const val = x => CMAP[x.id].s[stat];
  const best = Math.max(...shown.map(val));
  const top = shown.filter(x => val(x) === best);
  const st = STATMAP[stat];
  g.stat = stat; g.shown = shown;
  const called = seatName(pi) + ' calls ' + st.label + ' (' + CMAP[shown.find(x => x.pi === pi).id].name + ', ' + st.fmt(val(shown.find(x => x.pi === pi))) + ')';
  if (top.length === 1) {
    const w = top[0].pi;
    g.result = { winner: w, tie: null, stat, value: best, took: shown.length, pot: g.pot.length };
    tape('R' + g.round + ' · ' + called + ' → ' + seatName(w) + ' wins with ' + CMAP[top[0].id].name + ' (' + st.fmt(best) + ')' + (g.pot.length ? ' and scoops the pot of ' + g.pot.length : '') + '.');
  } else {
    g.result = { winner: null, tie: top.map(x => x.pi), stat, value: best, took: shown.length, pot: g.pot.length };
    tape('R' + g.round + ' · ' + called + ' → TIE at ' + st.fmt(best) + ' between ' + top.map(x => seatName(x.pi)).join(' & ') + '. ' + shown.length + ' cards go to the pot.');
  }
  H.phase = 'reveal'; g.key++;
  g.tR = setTimeout(hostAdvance, REVEAL_MS);
  push();
}
function hostAdvance() {
  const g = H.g;
  if (!g || H.phase !== 'reveal') return;
  clearTimeout(g.tR); g.tR = null;
  const r = g.result, shown = g.shown;
  if (r.winner != null) {
    const p = g.players[r.winner];
    p.hand.push(...shuffle(shown.map(x => x.id)), ...g.pot);
    g.pot = []; p.won++;
    g.chooser = r.winner;
  } else g.pot.push(...shown.map(x => x.id));
  g.players.forEach((p, k) => { if (!p.out && !p.hand.length) { p.out = true; p.outRound = g.round; tape('💀 ' + seatName(k) + ' is out of cards.'); } });
  const alive = aliveIdx();
  if (alive.length === 1) {
    const p = g.players[alive[0]];
    if (g.pot.length) { p.hand.push(...g.pot); g.pot = []; }
    return hostFinish([alive[0]], 'holds every card in the deck');
  }
  if (alive.length === 0) {
    /* a tie swallowed the last cards: the tied card with the best all-round numbers takes it */
    const tied = shown.filter(x => r.tie.includes(x.pi)).sort((a, b) => conScore(b.id) - conScore(a.id));
    const w = tied[0].pi;
    g.players[w].hand.push(...g.pot); g.pot = []; g.players[w].out = false;
    tape('⚖️ The last cards tied. ' + seatName(w) + '’s ' + CMAP[tied[0].id].name + ' has the best all-round numbers and takes the lot.');
    return hostFinish([w], 'won the tie-break on the last hand');
  }
  if (g.cap && g.round >= g.cap) {
    const max = Math.max(...alive.map(k => g.players[k].hand.length));
    return hostFinish(alive.filter(k => g.players[k].hand.length === max), 'held the most cards when the bell rang (round ' + g.round + ')');
  }
  if (!g.players[g.chooser].hand.length) {
    const np = g.players.length;
    for (let d = 1; d <= np; d++) { const k = (g.chooser + d) % np; if (g.players[k].hand.length) { g.chooser = k; break; } }
  }
  g.stat = null; g.shown = []; g.result = null;
  g.round++;
  H.phase = 'choose';
  armChooser();
  push();
}
function hostFinish(winners, why) {
  const g = H.g;
  clearTimeout(g.tC); clearTimeout(g.tR); g.tC = g.tR = null; g.deadline = 0;
  g.winners = winners; g.why = why; g.stat = null; g.shown = []; g.result = null; g.key++;
  H.phase = 'over';
  tape('🏆 ' + winners.map(seatName).join(' & ') + ' ' + (winners.length > 1 ? 'share the con: they ' : '') + why + '.');
  push();
}
function hostNewDeal() {
  if (H.phase !== 'over') return;
  const g = H.g;
  if (g) { clearTimeout(g.tC); clearTimeout(g.tR); }
  H.g = null; H.phase = 'lobby';
  /* players who left don't keep a seat; spectators step down to pick a face like anyone else */
  H.seats = H.seats.filter((s, i) => i === 0 || s.bot || (s.conn && s.conn.open)).slice(0, MAXPLAYERS);
  H.seats.forEach(s => { s.spect = false; s.dc = false; if (!s.char || H.seats.some(o => o !== s && o.char === s.char)) s.char = null; });
  H.seats.forEach(s => { if (!s.char) s.char = freeChar(); });
  push();
}

/* ================= HOST: THE VIEW EACH SEAT GETS ================= */
function publicFor(i) {
  const g = H.g;
  const v = {
    me: i, phase: H.phase, room: L.label, settings: { ...H.settings }, chat: H.chat.slice(-40),
    pool: deckPool().length,
    seats: H.seats.map((s, k) => {
      const p = g && g.players[k];
      return { name: s.name, char: s.char, bot: !!s.bot, dc: !!s.dc, spect: !!s.spect || (!!g && !p), count: p ? p.hand.length : null, out: p ? !!p.out : false, won: p ? p.won : 0 };
    }),
  };
  if (g) {
    const mine = g.players[i];
    Object.assign(v, {
      round: g.round, cap: g.cap, pot: g.pot.length, chooser: g.chooser, stat: g.stat, deckSize: g.deckSize,
      left: g.deadline ? Math.max(0, g.deadline - Date.now()) : 0, timer: g.timer,
      myTop: H.phase === 'choose' && mine && mine.hand.length ? mine.hand[0] : null,
      shown: g.shown, result: g.result, winners: g.winners, why: g.why, tape: g.tape.slice(-30), key: g.key,
    });
  }
  return v;
}
let pushT = null;
function push() {
  if (L.role !== 'host' || pushT) return;
  pushT = setTimeout(() => {
    pushT = null;
    H.seats.forEach((s, i) => { if (i === 0 || !s.conn || !s.conn.open) return; try { s.conn.send({ t: 'st', v: publicFor(i) }); } catch (_) {} });
    setView(publicFor(0));
  }, 25);
}

/* ================= HOST: THE WIRE ================= */
function hostCreate(name) {
  L.role = 'host'; L.name = name; L.pid = playerId(); L.myIdx = 0;
  Net.myName = name; Net.playerId = L.pid;
  H.seats = [{ pid: L.pid, name, char: null, conn: null }];
  H.seats[0].char = freeChar();
  newRoomCode();
  setNetStatus('Contacting the matchmaker…');
  hostOpenPeer();
  startHostHeartbeat();
}
function newRoomCode() { L.code = genCode(); L.label = codeLabel(L.code); Net.roomCode = ROOM_PREFIX + L.code; }
let hostReopenT = null, hostReopenN = 0;
function scheduleHostReopen(reason) {
  if (hostReopenT) return;
  hostReopenN++;
  const delay = Math.min(20000, 3500 * Math.pow(2, Math.min(hostReopenN - 1, 3)));
  setNetStatus((reason || 'Connection interrupted') + ' — retrying in ' + Math.ceil(delay / 1000) + 's…', true);
  hostReopenT = setTimeout(() => { hostReopenT = null; if (L.role === 'host') hostOpenPeer(); }, delay);
}
function hostOpenPeer() {
  if (hostReopenT) { clearTimeout(hostReopenT); hostReopenT = null; }
  const old = L.peer;
  if (old && !old.destroyed) { try { old.destroy(); } catch (_) {} }
  const p = new (selectedPeerClass())(PFX + ROOM_PREFIX + L.code, BIGCON_PEER_OPTIONS);
  L.peer = p;
  let opened = false;
  p.on('open', () => {
    opened = true;
    if (L.peer !== p) return;
    hostReopenN = 0;
    $('btnCreate').disabled = false;
    enterRoom();
    setNetStatus('');
    push();
  });
  p.on('disconnected', () => {
    if (L.peer !== p || p.destroyed) return;
    try { p.reconnect(); } catch (_) { scheduleHostReopen('Signalling server disconnected'); }
  });
  p.on('error', e => {
    const ty = e && e.type;
    if (L.peer !== p) return;
    if ((RELAY_FATAL_HOST_ERRORS.includes(ty) || ty === 'unavailable-id') && !opened) {
      /* that buzzword is taken right now: take another one */
      try { p.destroy(); } catch (_) {}
      newRoomCode(); hostOpenPeer(); return;
    }
    if (RELAY_FATAL_HOST_ERRORS.includes(ty)) { try { p.destroy(); } catch (_) {} showFatal('Room ' + L.label + ' was claimed by another host.'); return; }
    if (ty === 'peer-unavailable') return;
    if (['network', 'socket-error', 'socket-closed', 'server-error', 'host-taken', 'unavailable-id'].includes(ty)) { scheduleHostReopen('Matchmaker error (' + ty + ')'); return; }
    setNetStatus('Network error: ' + (ty || 'unknown') + ' — check your internet and try again.', true);
    $('btnCreate').disabled = false;
  });
  p.on('connection', c => {
    c.on('open', () => {
      c.__lastSeen = Date.now();
      c.on('data', d => { try { onHostData(c, d); } catch (err) { console.error(err); } });
    });
    c.on('close', () => onHostClose(c));
    c.on('error', () => onHostClose(c));
  });
}
function startHostHeartbeat() {
  clearInterval(L.hb);
  L.hb = setInterval(() => {
    const now = Date.now();
    H.seats.forEach(s => {
      const c = s.conn; if (!c) return;
      if (!c.open) { onHostClose(c); return; }
      if (now - (c.__lastSeen || now) > CONN_TIMEOUT_MS) { try { c.close(); } catch (_) {} onHostClose(c); return; }
      try { c.send({ t: 'ping' }); } catch (_) {}
    });
  }, HEARTBEAT_MS);
}
function kickConn(c, reason) { try { c.send({ t: 'kick', reason }); } catch (_) {} setTimeout(() => { try { c.close(); } catch (_) {} }, 800); }
function onHostData(c, d) {
  if (!d || !d.t) return;
  c.__lastSeen = Date.now();
  if (d.t === 'ping') { try { c.send({ t: 'pong' }); } catch (_) {} return; }
  if (d.t === 'pong') return;
  if (d.t === 'hello') { handleHello(c, cleanName(d.name) || 'Player', String(d.playerId || '')); return; }
  const i = H.seats.findIndex(s => s.conn === c);
  if (i < 0) return;
  hostIntent(i, d);
}
/* every action, the host's own included, comes through here */
function hostIntent(i, d) {
  if (d.t === 'pick') hostPick(i, String(d.char || ''));
  else if (d.t === 'choose') hostChoose(i, String(d.stat || ''));
  else if (d.t === 'chat') addChat(i, d.text);
}
function handleHello(c, name, pid) {
  /* a duplicated host tab carries the host's session id: never let it claim seat 0 */
  if (pid && pid === H.seats[0].pid) pid = '';
  const at = pid ? H.seats.findIndex(s => s.pid === pid) : -1;
  if (at > 0) {
    const s = H.seats[at];
    if (s.conn === c) return;
    if (s.conn && s.conn.open) { kickConn(c, 'You are already connected to this room in another tab.'); return; }
    s.conn = c; c.__ttClosed = false; c.__lastSeen = Date.now();
    if (s.dc) { s.dc = false; if (H.g) tape('🔔 ' + s.name + ' is back at the table.'); }
    c.send({ t: 'welcome', idx: at });
    if (H.g && H.phase === 'choose' && H.g.chooser === at) armChooser();
    push(); return;
  }
  if (H.seats.length >= MAXPLAYERS) { kickConn(c, 'The room is full (8 seats).'); return; }
  if (H.seats.some(s => s.name.toLowerCase() === name.toLowerCase())) name += ' ★';
  const seat = { pid: pid || crypto.randomUUID(), name, char: null, conn: c };
  c.__lastSeen = Date.now();
  if (H.phase === 'lobby') { seat.char = freeChar(); }
  else { seat.spect = true; if (H.g) tape('👁 ' + name + ' pulls up a chair to watch.'); }
  H.seats.push(seat);
  c.send({ t: 'welcome', idx: H.seats.length - 1 });
  push();
}
/* its own flag: CloudflarePeer sets __bigconClosed BEFORE it emits 'close' on a relay 'left' */
function onHostClose(c) {
  if (c.__ttClosed) return;
  c.__ttClosed = true;
  const i = H.seats.findIndex(s => s.conn === c);
  if (i <= 0) return;
  const s = H.seats[i];
  if (H.phase === 'lobby' || s.spect) { H.seats.splice(i, 1); push(); return; }
  s.conn = null; s.dc = true;
  tape('🔕 ' + s.name + ' lost connection. Their cards play themselves until they are back.');
  if (H.g && H.phase === 'choose' && H.g.chooser === i) armChooser();
  push();
}

/* ================= GUEST ================= */
let gToken = 0, gRetryT = null, gRetryN = 0, gStopped = false;
function guestJoin(name, code) {
  L.role = 'guest'; L.name = name; L.pid = playerId(); L.code = code; L.label = codeLabel(code);
  Net.myName = name; Net.playerId = L.pid; Net.roomCode = ROOM_PREFIX + code;
  gStopped = false; gRetryN = 0;
  setNetStatus('Contacting the matchmaker…');
  guestConnect(false);
}
function guestLost(token) {
  if (token !== gToken || gStopped) return;
  clearTimeout(gRetryT);
  gRetryN++;
  const delay = Math.min(15000, 1200 * Math.pow(2, Math.min(Math.max(0, gRetryN - 1), 4)));
  clearInterval(L.hb);
  const msg = (L.view ? 'Connection lost' : 'Could not reach room “' + L.label + '”') + ' — retrying (' + gRetryN + ') in ' + Math.ceil(delay / 1000) + 's…';
  setNetStatus(msg, true);
  if (L.view) toast(msg);
  gRetryT = setTimeout(() => { if (token === gToken && !gStopped) guestConnect(true); }, delay);
}
function guestConnect(isRetry) {
  const token = ++gToken;
  const old = L.peer;
  if (old && !old.destroyed) { try { old.destroy(); } catch (_) {} }
  const p = new (selectedPeerClass())(BIGCON_PEER_OPTIONS);
  L.peer = p;
  p.on('open', () => {
    if (token !== gToken || gStopped) return;
    const c = p.connect(PFX + ROOM_PREFIX + L.code, { reliable: true, serialization: 'json' });
    L.conn = c;
    let opened = false;
    const to = setTimeout(() => { if (!opened && token === gToken && !gStopped) { try { c.close(); } catch (_) {} guestLost(token); } }, 30000);
    c.on('open', () => {
      opened = true; clearTimeout(to);
      if (token !== gToken || gStopped) return;
      gRetryN = 0; c.__bigconClosed = false;
      c.send({ t: 'hello', name: L.name, playerId: L.pid });
      setNetStatus('Connected — ' + (isRetry ? 'rejoining' : 'joining') + ' “' + L.label + '”…');
      startGuestHeartbeat(token);
    });
    c.on('data', d => { if (token !== gToken || gStopped) return; L.lastSeen = Date.now(); try { onGuestData(d); } catch (err) { console.error(err); } });
    c.on('close', () => guestLost(token));
    c.on('error', () => guestLost(token));
  });
  p.on('disconnected', () => { if (token !== gToken || gStopped) return; try { p.reconnect(); } catch (_) { guestLost(token); } });
  p.on('error', e => {
    if (token !== gToken || gStopped) return;
    const ty = e && e.type;
    if (['peer-unavailable', 'network', 'socket-error', 'socket-closed', 'server-error', 'unavailable-id'].includes(ty)) guestLost(token);
    else setNetStatus('Network error: ' + (ty || 'unknown') + '.', true);
  });
}
function startGuestHeartbeat(token) {
  clearInterval(L.hb);
  L.lastSeen = Date.now();
  L.hb = setInterval(() => {
    if (token !== gToken || gStopped) { clearInterval(L.hb); return; }
    const c = L.conn;
    if (!c || !c.open) { guestLost(token); return; }
    if (Date.now() - L.lastSeen > CONN_TIMEOUT_MS) { try { c.close(); } catch (_) {} guestLost(token); return; }
    try { c.send({ t: 'ping' }); } catch (_) { guestLost(token); }
  }, HEARTBEAT_MS);
}
function onGuestData(d) {
  if (!d || !d.t) return;
  switch (d.t) {
    case 'ping': try { L.conn.send({ t: 'pong' }); } catch (_) {} break;
    case 'welcome': L.myIdx = d.idx; setNetStatus(''); enterRoom(); break;
    case 'st': setView(d.v); break;
    case 'sys': toast(d.msg); break;
    case 'kick': gStopped = true; clearTimeout(gRetryT); clearInterval(L.hb); showFatal(d.reason || 'Kicked from the room.'); break;
  }
}
/* one entry point for the local player's actions, host or guest */
function act(d) {
  if (L.role === 'host') hostIntent(0, d);
  else if (L.conn && L.conn.open) { try { L.conn.send(d); } catch (_) {} }
  else toast('Not connected — reconnecting…');
}

/* ================= RENDERING ================= */
function enterRoom() {
  $('setup').style.display = 'none';
  $('room').style.display = 'block';
  $('tbCode').textContent = L.label;
}
function setView(v) {
  L.view = v; L.myIdx = v.me;
  L.deadline = v.left ? performance.now() + v.left : 0;
  render();
}
const faceOf = s => charSrc(s && s.char) || './big con logo.png';
const colorFor = (v, i) => { const s = v.seats[i]; return (s && charMeta(s.char) && charMeta(s.char).color) || PCOLORS[i % PCOLORS.length]; };

export function cardHTML(id, o = {}) {
  const c = CMAP[id]; if (!c) return '';
  const n = c.n;
  const img = n.image
    ? '<img loading="lazy" decoding="async" data-card="' + esc(id) + '" src="' + encodeURI(n.image) + '" alt="' + esc(c.name) + '">'
    : '<div class="ph"><i>' + esc(n.icon || '📌') + '</i>' + esc(c.name) + '</div>';
  const rows = STATS.map((st, k) => {
    const pick = !!o.choosable, hl = o.hl === st.k;
    return '<button type="button" class="ttrow' + (pick ? ' pick' : '') + (hl ? ' hl' : '') + '"' + (pick ? ' data-stat="' + st.k + '" title="Call ' + st.label + ' (key ' + (k + 1) + ')"' : ' tabindex="-1"') + '>'
      + '<span class="k">' + st.label + '</span><span class="bar"><i style="width:' + Math.round(4 + 96 * c.p[st.k]) + '%"></i></span><span class="v">' + esc(st.fmt(c.s[st.k])) + '</span></button>';
  }).join('');
  return '<div class="tt' + (o.choosable ? ' picking' : '') + (o.cls ? ' ' + o.cls : '') + '" style="--c:' + colorOf(c) + (o.w ? ';--w:' + o.w : '') + '">'
    + '<div class="in"><div class="tth"><span class="ttcode">' + esc(c.code) + '</span><span class="ttname">' + esc(c.name) + '</span>' + (n.icon ? '<span class="tticon">' + esc(n.icon) + '</span>' : '') + '</div>'
    + '<div class="ttimg" data-info="' + esc(id) + '">' + img + (c.ed !== 'classic' ? '<span class="edp ' + c.ed + '">' + (c.ed === 'geo' ? '🌍 ' : '🌐 ') + EDS[c.ed].label + '</span>' : '') + '</div>'
    + '<div class="ttsub">' + esc(n.sub || '') + '</div>'
    + '<div class="ttstats">' + rows + '</div>'
    + '<div class="ttf"><span class="ty">' + esc(n.type) + '</span><span>THE BIG CON</span></div></div></div>';
}
const backHTML = (style = '') => '<div class="ttback" style="' + style + '"><img src="./big con logo.png" alt=""></div>';

function render() {
  const v = L.view; if (!v) return;
  renderTop(v);
  renderChat(v);
  renderTape(v);
  if (v.phase === 'lobby') {
    /* only rebuild the lobby when it changed, so a chat line never closes an open dropdown */
    const key = 'lobby|' + JSON.stringify([v.me, v.room, v.settings, v.pool, v.seats]);
    if (L.tableKey !== key) { L.tableKey = key; renderLobby(v); }
  } else renderGame(v);
}
function renderTop(v) {
  $('tbCode').textContent = v.room || L.label;
  const g = v.phase !== 'lobby';
  $('tbRound').innerHTML = g ? 'ROUND <b>' + v.round + '</b>' + (v.cap ? ' / ' + v.cap : '') : 'LOBBY · <b>' + v.seats.length + '</b>/' + MAXPLAYERS + ' SEATS';
  $('tbPot').innerHTML = g && v.pot ? 'POT <b>' + v.pot + '</b>' : '';
  tickTimer();
}
function tickTimer() {
  const v = L.view, el = $('tbTimer'); if (!el) return;
  if (!v || v.phase !== 'choose' || !L.deadline) { el.innerHTML = ''; return; }
  const s = Math.max(0, Math.ceil((L.deadline - performance.now()) / 1000));
  el.innerHTML = '⏱ <b>' + s + 's</b>';
}
setInterval(tickTimer, 250);
let lastChatN = -1;
function renderChat(v) {
  const box = $('chatList');
  const rows = v.chat || [];
  const key = rows.length + '|' + (rows.length ? rows[rows.length - 1].t : '');
  if (key === lastChatN) return;
  lastChatN = key;
  box.innerHTML = rows.map(c => '<div><b style="color:' + esc(c.c) + '">' + esc(c.n) + ':</b> ' + esc(c.t) + '</div>').join('') || '<div style="opacity:.45;font-style:italic">— the wire is quiet —</div>';
  box.scrollTop = box.scrollHeight;
}
function renderTape(v) {
  const t = v.tape || [];
  $('tapePanel').style.display = v.phase === 'lobby' ? 'none' : '';
  $('tape').innerHTML = t.slice().reverse().map(l => '<div>' + esc(l) + '</div>').join('');
}

function renderLobby(v) {
  const host = L.role === 'host';
  const me = v.seats[v.me] || {};
  const dis = host ? '' : ' disabled';
  const s = v.settings;
  const sizeOpts = ['20', '30', '40', '60', '100', 'all'].map(x => '<option value="' + x + '"' + (s.size === x ? ' selected' : '') + '>' + (x === 'all' ? 'THE WHOLE DECK (' + v.pool + ')' : x + ' cards') + '</option>').join('');
  const capOpts = [['0', 'no limit — play to the last card'], ['20', '20 rounds'], ['40', '40 rounds'], ['60', '60 rounds'], ['100', '100 rounds']].map(([x, l]) => '<option value="' + x + '"' + (s.cap === x ? ' selected' : '') + '>' + l + '</option>').join('');
  const timerOpts = [['15', '15 seconds'], ['30', '30 seconds'], ['60', '60 seconds'], ['0', 'no timer']].map(([x, l]) => '<option value="' + x + '"' + (s.timer === x ? ' selected' : '') + '>' + l + '</option>').join('');
  const n = v.seats.length;
  const used = new Set(v.seats.filter((x, i) => i !== v.me).map(x => x.char));
  $('main').innerHTML =
    '<div class="codeline"><div class="cl">ROOM CODE — READ IT OUT</div><div class="codebig">' + esc(v.room || '') + '</div>'
    + '<button class="copybtn" type="button" data-act="copy">📋 copy code</button></div>'
    + '<div class="setgrid">'
    + '<div class="setbox"><div class="cl">EDITIONS IN THE DECK</div>'
    + '<label><input type="checkbox" data-set="classic"' + (s.classic ? ' checked' : '') + dis + '> CLASSIC (' + BASE_NODES.length + ')</label>'
    + '<label><input type="checkbox" data-set="geo"' + (s.geo ? ' checked' : '') + dis + '> 🌍 GEOGRAPHY DLC (' + GEO_NODES.length + ')</label>'
    + '<label><input type="checkbox" data-set="world"' + (s.world ? ' checked' : '') + dis + '> 🌐 GLOBAL EDITION (' + WORLD_NODES.length + ')</label>'
    + '<div class="note">' + v.pool + ' exhibits in the pool</div></div>'
    + '<div class="setbox"><div class="cl">DECK SIZE</div><select data-set="size"' + dis + '>' + sizeOpts + '</select><div class="note">dealt evenly; spare cards stay in the box</div></div>'
    + '<div class="setbox"><div class="cl">ROUND LIMIT</div><select data-set="cap"' + dis + '>' + capOpts + '</select><div class="note">at the limit, most cards wins</div></div>'
    + '<div class="setbox"><div class="cl">TIME TO CALL A STAT</div><select data-set="timer"' + dis + '>' + timerOpts + '</select><div class="note">out of time: your card calls its best stat</div></div>'
    + '</div>'
    + '<div class="sublabel">AT THE TABLE — ' + n + ' OF ' + MAXPLAYERS + '</div>'
    + v.seats.map((x, i) => '<div class="lrow" style="border-left:4px solid ' + colorFor(v, i) + '"><img src="' + esc(faceOf(x)) + '" alt="" style="border-color:' + colorFor(v, i) + '">'
      + '<span class="ln">' + esc(x.name) + (x.char ? ' · ' + esc((charMeta(x.char) || {}).name || '') : '') + '</span>'
      + '<span class="lh">' + (x.bot ? '🤖 BOT' : i === 0 ? 'HOST' : 'CONNECTED') + (i === v.me ? ' · YOU' : '')
      + (host && x.bot ? ' <button class="xbtn" type="button" data-kick="' + i + '" title="Send this bot home">✕</button>' : '') + '</span></div>').join('')
    + (host && n < MAXPLAYERS ? '<div style="margin-top:8px"><button class="addbot" type="button" data-act="bot">🤖 ADD A BOT</button></div>' : '')
    + '<div class="sublabel">PICK A FACE</div>'
    + '<div class="chargrid">' + CHARS.map(ch => '<button type="button" class="charpick' + (me.char === ch.id ? ' on' : '') + '" data-char="' + ch.id + '"' + (used.has(ch.id) ? ' disabled' : '') + ' style="border-bottom:3px solid ' + ch.color + '"><img src="' + esc(charSrc(ch.id)) + '" alt="">' + esc(ch.name) + '</button>').join('') + '</div>'
    + (host
      ? '<button class="gobtn" type="button" data-act="start" style="width:100%;margin-top:16px"' + (n < 2 ? ' disabled' : '') + '>' + (n < 2 ? 'DEAL THE CARDS (need 2 players — add a bot)' : '🃏 DEAL THE CARDS — ' + n + ' PLAYERS') + '</button>'
      : '<div class="small" style="margin-top:16px;text-align:center">Waiting for the host to deal…</div>');
}

function stripHTML(v) {
  return '<div class="strip">' + v.seats.map((s, i) => {
    if (s.spect) return '';
    const calling = v.phase === 'choose' && v.chooser === i;
    return '<div class="pchip' + (calling ? ' calling' : '') + (s.out ? ' out' : '') + '" style="--pc:' + colorFor(v, i) + '"><img src="' + esc(faceOf(s)) + '" alt="">'
      + '<div><div class="pn">' + esc(s.name) + (i === v.me ? ' (you)' : '') + '</div><div class="pc"><b>' + (s.count | 0) + '</b> cards'
      + (calling ? '<span class="badge">CALLING</span>' : '') + (s.out ? '<span class="badge dc">OUT</span>' : '') + (s.dc ? '<span class="badge dc">AWAY</span>' : '') + (s.bot ? '<span class="badge bot">BOT</span>' : '') + '</div></div></div>';
  }).join('')
    + (v.seats.some(s => s.spect) ? '<div class="pchip" style="--pc:#555"><div class="pc">👁 ' + v.seats.filter(s => s.spect).map(s => esc(s.name)).join(', ') + ' watching</div></div>' : '')
    + '</div>';
}
function renderGame(v) {
  const me = v.seats[v.me] || {};
  const key = [v.phase, v.key, v.myTop, v.me].join('|');
  /* the strip always updates (counts, away badges); the table only rebuilds when the hand changes,
     so a chat line never restarts the flip */
  let strip = $('ttStrip');
  if (!strip || L.tableKey !== key) {
    L.tableKey = key;
    $('main').innerHTML = '<div id="ttStrip"></div><div id="ttTable"></div>';
    strip = $('ttStrip');
    $('ttTable').innerHTML = tableHTML(v, me);
  }
  strip.innerHTML = stripHTML(v);
}
function tableHTML(v, me) {
  const chooserName = v.seats[v.chooser] ? v.seats[v.chooser].name : '';
  if (v.phase === 'choose') {
    const mine = v.chooser === v.me && v.myTop;
    const opp = v.seats.map((s, i) => ({ s, i })).filter(x => !x.s.spect && !x.s.out && x.i !== v.me && x.s.count > 0);
    let side = '<div class="sidebox">';
    if (mine) side += '<div class="bigq">YOUR CALL.</div>Pick the stat you think beats everyone else\'s top card. Highest number takes the lot.' + '<div class="keys">Keys 1–5 pick a stat. Click the picture to read the ability.</div>';
    else if (v.myTop) side += '<div class="bigq">' + esc(chooserName) + ' is calling…</div>Your top card is shown. Sweat it out.';
    else side += '<div class="bigq">' + (me.out ? 'You\'re out.' : 'You\'re watching.') + '</div>' + esc(chooserName) + ' is calling a stat.';
    side += '<div class="opps">' + opp.map(x => '<div class="opp">' + backHTML('') + '<span style="color:' + colorFor(v, x.i) + '">' + esc(x.s.name) + '</span><b style="color:#f5c542">' + x.s.count + '</b></div>').join('') + '</div></div>';
    const hand = v.myTop
      ? '<div class="handwrap">' + (me.count > 1 ? '<div class="stack">' + backHTML('height:100%') + '</div>' : '') + cardHTML(v.myTop, { choosable: mine, w: 'min(300px, 82vw)', cls: 'flip' }) + '<div class="handcount">' + me.count + '</div></div>'
      : '';
    return '<div class="prompt">' + (mine ? '<b>YOUR CALL</b> — pick a stat' : 'Round ' + v.round + ' · <b>' + esc(chooserName) + '</b> calls the stat') + '</div>'
      + '<div class="table">' + hand + side + '</div>';
  }
  if (v.phase === 'reveal' && v.result) {
    const r = v.result, st = STATMAP[r.stat];
    const banner = r.winner != null
      ? '<div class="banner"><div class="bt">' + esc(v.seats[r.winner].name) + (r.winner === v.me ? ' (YOU)' : '') + ' WINS</div><div class="bs">' + st.label + ' · ' + esc(st.fmt(r.value)) + ' · takes ' + r.took + ' card' + (r.took === 1 ? '' : 's') + (r.pot ? ' + the pot of ' + r.pot : '') + '</div></div>'
      : '<div class="banner tie"><div class="bt">TIE ON ' + st.label + '</div><div class="bs">' + r.tie.map(i => esc(v.seats[i].name)).join(' & ') + ' at ' + esc(st.fmt(r.value)) + ' · ' + r.took + ' cards go in the pot · ' + esc(chooserName) + ' calls again</div></div>';
    const w = v.shown.length > 4 ? 'min(190px, 44vw)' : 'min(230px, 44vw)';
    return banner + '<div class="reveal">' + v.shown.map((x, k) => {
      const cls = r.winner != null ? (x.pi === r.winner ? 'win' : 'lose') : (r.tie.includes(x.pi) ? 'tie' : 'lose');
      const s = v.seats[x.pi] || {};
      return '<div class="rslot ' + cls + '" style="--pc:' + colorFor(v, x.pi) + '"><div class="owner"><img src="' + esc(faceOf(s)) + '" alt=""><span>' + esc(s.name || '') + '</span></div>'
        + '<div class="flip" style="animation-delay:' + (k * 90) + 'ms">' + cardHTML(x.id, { hl: r.stat, w }) + '</div></div>';
    }).join('') + '</div>';
  }
  if (v.phase === 'over') {
    const ws = v.winners || [];
    const w0 = v.seats[ws[0]] || {};
    const rank = v.seats.map((s, i) => ({ s, i })).filter(x => !x.s.spect).sort((a, b) => (b.s.count | 0) - (a.s.count | 0) || (b.s.won | 0) - (a.s.won | 0));
    return '<div class="over"><img class="wface" src="' + esc(faceOf(w0)) + '" alt=""><div class="wname">' + ws.map(i => esc(v.seats[i].name)).join(' & ') + '</div>'
      + '<div class="small" style="font-size:14px">' + (ws.length > 1 ? 'share the con: ' : '') + esc(v.why || '') + ' · ' + (v.round || 0) + ' rounds · ' + (v.deckSize || 0) + ' cards</div>'
      + '<div class="standings">' + rank.map((x, k) => '<div class="lrow" style="border-left:4px solid ' + colorFor(v, x.i) + '"><span class="ln">' + (k + 1) + '. ' + esc(x.s.name) + '</span><span class="lh">' + (x.s.won | 0) + ' hands won</span><b>' + (x.s.count | 0) + ' cards</b></div>').join('') + '</div>'
      + (L.role === 'host' ? '<button class="gobtn" type="button" data-act="again">🃏 NEW DEAL — BACK TO THE LOBBY</button>' : '<div class="small">The host can deal a new game.</div>')
      + '</div>';
  }
  return '';
}

/* ---- the full-ability overlay ---- */
function showInfo(id) {
  const c = CMAP[id]; if (!c) return;
  const n = c.n;
  const box = $('infoBox');
  box.style.setProperty('--c', colorOf(c));
  box.innerHTML = (n.image ? '<img src="' + encodeURI(n.image) + '" alt="">' : '')
    + '<div class="bd"><button class="close" type="button" data-act="closeinfo">✕</button><h3>' + esc(c.name) + '</h3>'
    + '<div class="meta">' + esc(c.code) + ' · ' + esc(n.type) + ' · ' + EDS[c.ed].label + ' · +$' + n.income + '/TURN · SEIZE $' + n.cost + '</div>'
    + '<p><i>' + esc(n.sub || '') + '</i></p><p>' + esc(n.sp || '') + '</p></div>';
  $('info').classList.add('show');
}

/* ================= INPUT ================= */
function canChoose() { const v = L.view; return v && v.phase === 'choose' && v.chooser === v.me && v.myTop; }
function sendChat() {
  const inp = $('chatInput'); const t = inp.value.trim().slice(0, 140);
  if (!t) return; inp.value = '';
  act({ t: 'chat', text: t });
}
function wire() {
  $('btnHost').onclick = () => { $('btnHost').classList.add('on'); $('btnJoin').classList.remove('on'); $('hostForm').classList.add('show'); $('joinForm').classList.remove('show'); $('hostName').focus(); };
  $('btnJoin').onclick = () => { $('btnJoin').classList.add('on'); $('btnHost').classList.remove('on'); $('joinForm').classList.add('show'); $('hostForm').classList.remove('show'); $('joinName').focus(); };
  $('btnCreate').onclick = () => {
    const name = cleanName($('hostName').value) || 'Host';
    try { localStorage.setItem('bigcon-tt-name', name); } catch (_) {}
    $('btnCreate').disabled = true;
    hostCreate(name);
  };
  $('btnJoinGo').onclick = () => {
    const name = cleanName($('joinName').value) || 'Player';
    const code = matchBuzzword($('joinCode').value);
    if (!code) { setNetStatus('Type the room buzzword the host read out.', true); return; }
    try { localStorage.setItem('bigcon-tt-name', name); } catch (_) {}
    guestJoin(name, code);
  };
  $('hostName').onkeydown = e => { if (e.key === 'Enter') $('btnCreate').click(); };
  $('joinCode').onkeydown = e => { if (e.key === 'Enter') $('btnJoinGo').click(); };
  $('buzzwords').innerHTML = BUZZWORDS.map(b => '<option value="' + esc(b) + '">').join('');
  try { const nm = localStorage.getItem('bigcon-tt-name'); if (nm) { $('hostName').value = nm; $('joinName').value = nm; } } catch (_) {}
  const q = new URLSearchParams(location.search).get('room');
  if (q) { $('btnJoin').click(); $('joinCode').value = q; }

  $('chatSend').onclick = sendChat;
  $('chatInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); sendChat(); } };

  document.addEventListener('click', e => {
    const t = e.target;
    const info = t.closest('[data-info]');
    if (info) { showInfo(info.dataset.info); return; }
    if (t.id === 'info' || t.closest('[data-act="closeinfo"]')) { $('info').classList.remove('show'); return; }
    const stat = t.closest('[data-stat]');
    if (stat && canChoose()) { act({ t: 'choose', stat: stat.dataset.stat }); return; }
    const ch = t.closest('[data-char]');
    if (ch && !ch.disabled) { act({ t: 'pick', char: ch.dataset.char }); return; }
    const kick = t.closest('[data-kick]');
    if (kick && L.role === 'host') { hostKickBot(Number(kick.dataset.kick)); return; }
    const a = t.closest('[data-act]');
    if (!a) return;
    const what = a.dataset.act;
    if (what === 'copy') { try { navigator.clipboard.writeText(L.label); toast('Copied “' + L.label + '”'); } catch (_) {} }
    else if (L.role !== 'host') return;
    else if (what === 'bot') hostAddBot();
    else if (what === 'start') hostStart();
    else if (what === 'again') hostNewDeal();
  });
  document.addEventListener('change', e => {
    const s = e.target.closest('[data-set]');
    if (!s || L.role !== 'host') return;
    hostSetting(s.dataset.set, s.type === 'checkbox' ? s.checked : s.value);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') $('info').classList.remove('show');
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName)) return;
    const k = Number(e.key);
    if (k >= 1 && k <= STATS.length && canChoose()) act({ t: 'choose', stat: STATS[k - 1].k });
  });
  /* a failed picture becomes the text placeholder, never a broken image */
  document.addEventListener('error', e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.dataset.card || !CMAP[img.dataset.card]) return;
    const c = CMAP[img.dataset.card];
    const ph = document.createElement('div'); ph.className = 'ph';
    ph.innerHTML = '<i>' + esc(c.n.icon || '📌') + '</i>' + esc(c.name);
    img.replaceWith(ph);
  }, true);
  window.addEventListener('beforeunload', e => { if (L.role === 'host' && H.phase !== 'lobby' && H.phase !== 'over') { e.preventDefault(); e.returnValue = ''; } });
}

/* a handle for tests/toptrumps.test.mjs (nothing on the page reads it) */
export const __tt = { L, H, hostCreate, guestJoin, hostAddBot, hostKickBot, hostSetting, hostStart, hostNewDeal, act, publicFor };

if (typeof document !== 'undefined' && document.getElementById('setup')) {
  loadTransportSettings();
  wire();
}
