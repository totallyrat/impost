import {
  HOST, TEAMS, ABILITIES, mergeConfig, sortEvents, derive, validateSetup, assignRoles,
  killReadyAt, roleOf, canKill, validTargets, fmtTime, distance, winnerOf, GATHER_FALLBACK,
} from './game.js';
import { Net } from './net.js';
import { Relay } from './relay.js';
import { runDiagnostics, verdict } from './diag.js';

/* ============================== hjälpare ============================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn('storage', e); } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function rnd(n, chars = 'abcdefghijklmnopqrstuvwxyz0123456789') {
  const a = new Uint32Array(n);
  crypto.getRandomValues(a);
  return [...a].map(x => chars[x % chars.length]).join('');
}
const newId = () => rnd(12);
const newCode = () => rnd(4, CODE_CHARS);
const vibrate = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) { /* ignore */ } };
const safeColor = c => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '#5E4560');
const fmtDur = s => (s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
const AV_COLORS = ['#6E1F24', '#2D4436', '#1E2A3A', '#8C6D35', '#5E4560', '#3E6763', '#A0645A', '#4A443B'];
const colorFor = pid => AV_COLORS[[...String(pid)].reduce((a, c) => a + c.charCodeAt(0), 0) % AV_COLORS.length];
function roman(n) {
  const m = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  if (n > 39) return String(n);
  let s = '';
  for (const [v, r] of m) while (n >= v) { s += r; n -= v; }
  return s;
}
const ORN = '<div class="ornament"><i></i>❦<i></i></div>';
/** Längsta ordet i en titel – används för att skala texten så att den ryms på kortet. */
const fitN = t => Math.max(6, ...String(t || '').split(/\s+/).map(w => [...w].length));

const svg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICONS = {
  knife: svg('<path d="M12 2.5l2 3.6v8.4h-4V6.1z"/><path d="M7.5 14.5h9"/><path d="M12 14.5v5"/><circle cx="12" cy="20.8" r="1.2"/>'),
  star: svg('<circle cx="12" cy="12" r="9.5"/><path d="M12 6.4l1.7 3.5 3.8.5-2.8 2.7.7 3.8L12 15.1l-3.4 1.8.7-3.8-2.8-2.7 3.8-.5z"/>'),
  crew: svg('<path d="M12 2.8l7.5 2.8v5.8c0 4.8-3.2 8.6-7.5 9.9-4.3-1.3-7.5-5.1-7.5-9.9V5.6z"/><path d="M8.7 12.1l2.3 2.3 4.4-4.6"/>'),
  mask: svg('<path d="M3 6c3 1.3 6 1.3 9 0 3 1.3 6 1.3 9 0 0 8-4 13.5-9 13.5S3 14 3 6z"/><path d="M6.8 10.5c.8-.8 2.4-.8 3.2 0M14 10.5c.8-.8 2.4-.8 3.2 0"/><path d="M9.5 15c1.5 1 3.5 1 5 0"/>'),
  skip: svg('<path d="M5 6l6 6-6 6M12 6l6 6-6 6"/>'),
};

/* ============================== tillstånd ============================== */
let session = store.get('impost:session');   // {code, pid, name, photo, host}
let events = new Map();
let sorted = [];
let net = null;     // P2P (PeerJS/WebRTC)
let relay = null;   // reserv: publika MQTT-mäklare
const relaySeen = new Map(); // händelse-id -> när den senast sågs på reläet
let helloTimer = null, lastRelayHello = 0;
let offset = store.get('impost:offset', 0);
let bestRtt = Infinity;
let state = derive([], Date.now());
const now = () => Date.now() + offset;
const me = () => session && session.pid;
const isHost = () => !!(session && session.host);

const ui = {
  profileFor: null, joinCode: '', photo: null,
  joining: null, creating: null,
  cfgDraft: null, cfgTimer: null, bumpKey: null,
  vote: null, killArm: null,
  lastPhaseKey: null, sigs: {}, screen: null,
};
const locs = new Map();
let myLoc = null;
let geoWatch = null;
let geoError = '';

/* ============================== händelser ============================== */
const TYPES = new Set(['join', 'leave', 'config', 'start', 'reset', 'close', 'seen', 'advance', 'kill', 'emergency', 'meetstart', 'vote']);
function okEvent(e) {
  if (!e || typeof e !== 'object' || typeof e.id !== 'string' || e.id.length > 48) return false;
  if (typeof e.t !== 'number' || !isFinite(e.t) || typeof e.from !== 'string' || e.from.length > 16) return false;
  if (!TYPES.has(e.type)) return false;
  if (e.type === 'join') {
    if (typeof e.name !== 'string' || e.name.length > 24) return false;
    if (e.photo != null && (typeof e.photo !== 'string' || e.photo.length > 90000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(e.photo))) return false;
  }
  return true;
}

const evKey = () => `impost:ev:${session.code}`;
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (session) store.set(evKey(), sorted); }, 400);
}
function loadEvents() {
  events = new Map();
  for (const e of store.get(evKey(), []) || []) if (okEvent(e)) events.set(e.id, e);
  sorted = sortEvents([...events.values()]);
}

/** via: 'local' (egen), 'p2p' eller 'relay'. */
function addEvents(list, fromPid, via = 'local') {
  const fresh = [];
  for (const e of list || []) {
    if (!okEvent(e)) continue;
    if (via === 'relay') relaySeen.set(e.id, Date.now());
    if (events.has(e.id)) continue;
    events.set(e.id, e);
    fresh.push(e);
  }
  if (!fresh.length) return;
  sorted = sortEvents([...events.values()]);
  saveSoon();
  spread(fresh, fromPid, via);
  refresh();
}

/** Sprid nya händelser vidare – P2P till grannarna, och via reläet. */
function spread(fresh, fromPid, via) {
  if (net) {
    for (const pid of net.openPids) {
      if (pid === fromPid) continue;
      // Kom det via reläet har de som själva hörs på reläet redan fått det.
      if (via === 'relay' && relay && relay.hasPeer(pid)) continue;
      sendEvents(fresh, pid);
    }
  }
  if (!relay) return;
  if (via === 'local') relayEvents(fresh);
  else if (via === 'p2p') {
    // Brygga: om ingen annan lagt ut det på reläet strax, gör vi det.
    setTimeout(() => relayEvents(fresh.filter(e => !relaySeen.has(e.id))), 1200 + Math.random() * 1600);
  }
}

function batches(list, max) {
  const out = [];
  let batch = [], size = 0;
  for (const e of list) {
    const n = JSON.stringify(e).length;
    if (batch.length && size + n > max) { out.push(batch); batch = []; size = 0; }
    batch.push(e); size += n;
  }
  if (batch.length) out.push(batch);
  return out;
}

function sendEvents(list, to) {
  if (!net) return;
  for (const b of batches(list, 40000)) net.send(to, { t: 'ev', evs: b });
}

function relayEvents(list) {
  if (!relay || !relay.upCount || !list.length) return;
  const t = Date.now();
  for (const e of list) relaySeen.set(e.id, t);
  for (const b of batches(list, 24000)) relay.send({ t: 'ev', evs: b });
}

/** Skicka till en spelare – direkt om vi har P2P, annars via reläet. */
function sendTo(pid, msg) {
  if (net && net.isConnected(pid)) return net.send(pid, msg);
  if (relay) return relay.send(msg, pid);
  return false;
}
const p2pTo = pid => !!(net && net.isConnected(pid));
const reachable = pid => p2pTo(pid) || !!(relay && relay.hasPeer(pid));
const linkUp = () => !!((net && net.serverUp) || (relay && relay.upCount));

/* ---------- synk över reläet ---------- */
function idHash() {
  let x = 0;
  for (const id of events.keys()) {
    let h = 2166136261;
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
    x ^= h >>> 0;
  }
  return x >>> 0;
}
function relayHelloSoon(delay = 0) {
  if (!relay || helloTimer) return;
  helloTimer = setTimeout(() => {
    helloTimer = null;
    if (!relay || !relay.upCount) return;
    lastRelayHello = Date.now();
    relay.send({ t: 'hello', ids: [...events.keys()] });
  }, Math.max(delay, lastRelayHello + 2500 - Date.now()));
}
function onRelayHello(from, ids) {
  const have = new Set(Array.isArray(ids) ? ids : []);
  const at = Date.now();
  const missing = sorted.filter(e => !have.has(e.id));
  if (missing.length) {
    // Hosten svarar direkt, övriga väntar lite och hoppar över det någon annan redan skickat.
    setTimeout(() => {
      if (!relay) return;
      relayEvents(missing.filter(e => !((relaySeen.get(e.id) || 0) > at) && events.has(e.id)));
    }, isHost() ? 0 : 500 + Math.random() * 2000);
  }
  if ([...have].some(id => !events.has(id))) relayHelloSoon(300 + Math.random() * 900);
}
setInterval(() => {
  if (relay && relay.upCount && session) relay.send({ t: 'sum', n: events.size, h: idHash() });
}, 15000);

function emit(type, data = {}) {
  const e = { id: newId(), t: Math.round(now()), from: me(), type, ...data };
  addEvents([e]);
  return e;
}

/* ============================== nätverk ============================== */
function stopNet(delay = 0) {
  const n = net, r = relay;
  net = null; relay = null;
  clearTimeout(helloTimer); helloTimer = null; lastRelayHello = 0;
  relaySeen.clear();
  const kill = () => { if (n) n.destroy(); if (r) r.destroy(); };
  if (delay) setTimeout(kill, delay); else kill();
}

function startNet() {
  stopNet();
  const q = new URLSearchParams(location.search);
  if (q.get('p2p') !== 'off') {
    net = new Net({
      code: session.code,
      pid: session.pid,
      onOpen: onLinkUp,
      onPeerOpen: pid => {
        net.send(pid, { t: 'hello', ids: [...events.keys()] });
        if (pid === HOST && !isHost()) syncClock();
        renderNet();
      },
      onPeerClose: () => renderNet(),
      onData: (from, d) => onData(from, d, 'p2p'),
      onStatus: () => renderNet(),
      onError: onNetError,
    });
  }
  relay = new Relay({
    code: session.code,
    pid: session.pid,
    onData: (from, d) => onData(from, d, 'relay'),
    onPeer: pid => {
      if (pid === HOST && !isHost() && !p2pTo(HOST)) syncClock();
      renderNet();
    },
    onStatus: b => {
      if (b && b.state === 'up') {
        onLinkUp();
        relayHelloSoon(relay.upCount > 1 ? 800 : 0);
        // Egna händelser som skapades innan reläet var uppe.
        relayEvents(sorted.filter(e => e.from === me() && !relaySeen.has(e.id)));
      }
      renderNet();
    },
  });
  updateWanted();
}

function onLinkUp() {
  if (ui.creating) {
    ui.creating = null;
    emit('join', { name: session.name, photo: session.photo });
    emit('config', { config: mergeConfig(store.get('impost:lastcfg')) });
    saveSession();
  } else if (session && !events.size) {
    emit('join', { name: session.name, photo: session.photo });
    if (isHost()) emit('config', { config: mergeConfig(store.get('impost:lastcfg')) });
  }
  refresh();
}

function onNetError(err) {
  if (err.type === 'unavailable-id' && ui.creating) {
    if (++ui.creating.tries > 6) { failConnect('Kunde inte skapa spel. Försök igen.'); return; }
    session.code = newCode();
    startNet();
    return;
  }
  // Hosten saknas på signalservern – den kan ändå nås via reläet, så vänta.
  if (err.type === 'peer-unavailable' && err.pid === HOST && ui.joining) ui.joining.noPeer = true;
  if (err.type === 'fatal') failConnect(err.message || 'Nätverksfel.');
}

function onData(from, d, via) {
  switch (d.t) {
    case 'hello': {
      if (via === 'relay') { onRelayHello(from, d.ids); break; }
      const have = new Set(Array.isArray(d.ids) ? d.ids : []);
      const missing = sorted.filter(e => !have.has(e.id));
      if (missing.length) sendEvents(missing, from);
      break;
    }
    case 'sum':
      if (via === 'relay' && (d.n !== events.size || d.h !== idHash())) relayHelloSoon(300 + Math.random() * 1500);
      break;
    case 'ev': addEvents(d.evs, from, via); break;
    case 'ping': {
      const pong = { t: 'pong', t0: d.t0, th: now() };
      if (via === 'relay') { if (relay) relay.send(pong, from); } else if (net) net.send(from, pong);
      break;
    }
    case 'pong': {
      if (from !== HOST || isHost()) break;
      const t1 = Date.now();
      const rtt = t1 - d.t0;
      if (!(rtt >= 0 && rtt < 8000)) break;
      if (rtt <= bestRtt) {
        bestRtt = rtt;
        offset = d.th + rtt / 2 - t1;
        store.set('impost:offset', offset);
      }
      break;
    }
    case 'loc':
      if (typeof d.lat === 'number' && typeof d.lon === 'number') locs.set(from, { lat: d.lat, lon: d.lon, acc: d.acc, at: Date.now() });
      break;
  }
}

function syncClock() {
  bestRtt = Infinity;
  for (let i = 0; i < 5; i++) setTimeout(() => session && sendTo(HOST, { t: 'ping', t0: Date.now() }), i * 350);
}

function wantedPids() {
  const s = new Set();
  if (!session) return s;
  s.add(HOST);
  for (const p of state.lobby) s.add(p.pid);
  if (state.game) for (const p of state.game.pids) s.add(p);
  for (const p of [...s]) if (state.players.get(p)?.left) s.delete(p);
  s.delete(me());
  return s;
}
function updateWanted() { if (net) net.setWanted(wantedPids()); }

/** Läget under anslutning – visas på väntskärmen och i felmeddelandet. */
function connDiag() {
  const rows = [];
  const srv = net ? (net.serverUp ? 'ok' : 'run') : 'off';
  rows.push(['Signalserver', srv, srv === 'ok' ? 'ansluten' : srv === 'off' ? 'avstängd' : 'väntar…']);
  if (relay) {
    const up = relay.upCount;
    rows.push(['Reläer', up ? 'ok' : relay.error ? 'bad' : 'run', relay.error || `${up} av ${relay.total}`]);
  }
  if (ui.joining) {
    const found = state.players.has(HOST);
    const seen = found || reachable(HOST);
    rows.push(['Värden', seen ? 'ok' : 'run', seen ? 'hittad' : ui.joining.noPeer ? 'syns inte på servern – letar via relä…' : 'letar…']);
  }
  return rows;
}
function renderConnDiag() {
  const box = $('#conn-diag');
  if (!box) return;
  const html = connDiag().map(([l, st, t]) => `<div class="diag-row ${st}"><span class="dot"></span><span class="lbl">${esc(l)}</span><span class="val">${esc(t)}</span></div>`).join('');
  if (box.dataset.h !== html) { box.dataset.h = html; box.innerHTML = html; }
}

/* ============================== session ============================== */
function saveSession() { if (session) store.set('impost:session', session); }

function startHost(name, photo) {
  session = { code: newCode(), pid: HOST, name, photo, host: true };
  offset = 0; store.set('impost:offset', 0);
  events = new Map(); sorted = [];
  ui.creating = { tries: 0, at: Date.now() };
  setConnecting('Dukar upp…', 'Skapar ett nytt sällskap');
  startNet();
  refresh();
}

function startJoin(code, name, photo) {
  session = { code, pid: rnd(6), name, photo, host: false };
  bestRtt = Infinity;
  events = new Map(); sorted = [];
  ui.joining = { code, at: Date.now() };
  setConnecting(`Ansluter till ${code}…`, 'Letar efter hosten');
  emit('join', { name, photo });
  startNet();
  refresh();
}

function failConnect(msg) {
  stopNet();
  session = null; events = new Map(); sorted = [];
  ui.joining = null; ui.creating = null;
  refresh();
  openModal(`<h3>Det gick inte</h3><p>${esc(msg)}</p><div class="actions"><button class="btn" id="mm-test">Testa anslutningen</button><button class="btn primary" id="mm-ok">OK</button></div>`, box => {
    $('#mm-ok', box).addEventListener('click', closeModal);
    $('#mm-test', box).addEventListener('click', openDiag);
  });
}

function leaveGame(closeAll) {
  if (session) {
    flushCfg();
    if (closeAll) emit('close'); else emit('leave', { pid: me() });
  }
  stopNet(1200);
  clearSession();
}

function clearSession() {
  if (session) store.del(`impost:ev:${session.code}`);
  stopNet();
  store.del('impost:session');
  session = null; events = new Map(); sorted = [];
  ui.joining = null; ui.creating = null; ui.lastPhaseKey = null; ui.sigs = {};
  $('#lobby-players').innerHTML = '';
  stopGeo();
  refresh();
}

/* ============================== rendering ============================== */
const PHASE_SCREEN = {
  roles: 'roles', intro: 'intro', mingle: 'mingle', gather: 'gather', discuss: 'meeting',
  // röstning, röstkort och resultat är samma skärm – bara det som behövs ändras
  vote: 'vote', votecards: 'vote', result: 'vote', ended: 'ended',
};
const TIMED = new Set(['mingle', 'meeting']);
const TIME_EL = { mingle: '#m-time', discuss: '#mt-time', vote: '#v-time', votecards: '#vc-time', result: '#r-time' };
const THEME_COLOR = { paper: '#1F1E1C', felt: '#1F1E1C', dark: '#1F1E1C' };

function refresh() {
  state = derive(sorted, now());
  if (ui.joining && state.players.has(HOST)) {
    ui.joining = null;
    saveSession();
  }
  render();
}

function show(screen) {
  if (ui.screen === screen) return;
  ui.screen = screen;
  let theme = 'paper';
  for (const s of $$('.screen')) {
    const on = s.id === 's-' + screen;
    if (!on && s.classList.contains('active')) {
      // Den gamla skärmen lyfts bort uppåt medan den nya stiger in underifrån.
      s.classList.add('leave');
      clearTimeout(s._lt);
      s._lt = setTimeout(() => s.classList.remove('leave'), 700);
    }
    if (on) { clearTimeout(s._lt); s.classList.remove('leave'); }
    s.classList.toggle('active', on);
    if (on) theme = s.classList.contains('felt') ? 'felt' : s.classList.contains('dark') ? 'dark' : 'paper';
  }
  if (!TIMED.has(screen)) setFill(0); // nästa timer fylls på underifrån
  document.body.dataset.theme = theme;
  document.body.classList.toggle('timed', TIMED.has(screen));
  document.body.classList.toggle('flashing', screen === 'gather');
  const mc = $('meta[name="theme-color"]');
  if (mc) mc.setAttribute('content', TIMED.has(screen) ? '#1F1E1C' : THEME_COLOR[theme]);
  ui.sigs = {};
}

function render() {
  const s = state;
  const g = s.game;
  const mine = me();
  document.body.classList.toggle('is-host', isHost());
  let screen;
  if (ui.profileFor) screen = 'profile';
  else if (!session) screen = 'home';
  else if (ui.creating || ui.joining) screen = 'connecting';
  else if (s.closed) { screen = 'msg'; setMsg('closed'); }
  else if (s.players.get(mine)?.left) { screen = 'msg'; setMsg('kicked'); }
  else if (!g) screen = 'lobby';
  else if (!g.pids.includes(mine)) { screen = 'msg'; setMsg('spectate'); }
  else screen = PHASE_SCREEN[g.phase] || 'lobby';
  show(screen);
  if (session && !ui.creating && !ui.joining) phaseEffects(g);
  if (!(screen === 'vote' && g && g.phase === 'result')) clearStage();

  switch (screen) {
    case 'lobby': renderLobby(); break;
    case 'roles': renderRoles(g); break;
    case 'intro': $('#intro-round').textContent = roman(1); break;
    case 'mingle': renderMingle(g); break;
    case 'gather': renderGather(g); break;
    case 'meeting': renderMeeting(g); break;
    case 'vote': renderVote(g); break;
    case 'ended': renderEnded(g); break;
  }
  document.body.classList.toggle('is-dead', !!(g && g.pids.includes(mine) && !g.alive[mine]));
  if (g && g.pids.includes(mine)) checkDeath(g);
  if (!$('#o-role').hidden && !(g && ['mingle', 'gather', 'discuss', 'vote'].includes(g.phase))) hideOverlay($('#o-role'));
  renderNet();
  updateWanted();
  manageGeo(g);
}

function setConnecting(title, sub) {
  $('#conn-title').textContent = title;
  $('#conn-sub').textContent = sub || '';
}

function setMsg(kind) {
  const M = {
    closed: ['Spelet är slut', 'Hosten har avslutat sällskapet.', 'Till start', () => clearSession()],
    kicked: ['Du är borttagen', 'Hosten tog bort dig från spelet.', 'Till start', () => clearSession()],
    spectate: ['Spelet pågår', 'En omgång är redan igång. Du är med från nästa – vänta här.', 'Lämna', () => leaveGame(false)],
  };
  const [t, x, b, fn] = M[kind];
  $('#msg-title').textContent = t;
  $('#msg-text').textContent = x;
  $('#msg-btn').textContent = b;
  $('#msg-btn').onclick = fn;
}

function pname(pid) { return state.players.get(pid)?.name || '?'; }

function avatar(pid, cls = '') {
  const p = state.players.get(pid);
  if (p && p.photo) return `<img class="av ${cls}" src="${esc(p.photo)}" alt="">`;
  return `<div class="av init ${cls}" style="background:${colorFor(pid)}">${esc((p?.name || '?').slice(0, 1).toUpperCase())}</div>`;
}

/* ---------- lobby ---------- */
const cfg = () => ui.cfgDraft || state.config;

function syncPlayers() {
  const box = $('#lobby-players');
  const existing = new Map($$(':scope > .pcard:not(.leaving)', box).map(el => [el.dataset.pid, el]));
  const seen = new Set();
  let added = 0;
  let prev = null;
  for (const p of state.lobby) {
    seen.add(p.pid);
    const self = p.pid === me();
    const sig = `${p.name}|${p.photo ? p.photo.length : 0}|${self}`;
    let el = existing.get(p.pid);
    if (!el || el.dataset.sig !== sig) {
      const fresh = document.createElement('button');
      fresh.className = 'pcard';
      fresh.dataset.pid = p.pid;
      fresh.dataset.sig = sig;
      fresh.innerHTML = `${p.pid === HOST ? '<span class="tag">Värd</span>' : ''}${avatar(p.pid)}<span class="name">${esc(p.name)}</span>`;
      if (!el) {
        fresh.classList.add('entering');
        fresh.style.setProperty('--i', added++);
        fresh.addEventListener('animationend', () => fresh.classList.remove('entering'), { once: true });
        box.insertBefore(fresh, prev ? prev.nextSibling : box.firstChild);
      } else el.replaceWith(fresh);
      el = fresh;
    }
    el.classList.toggle('off', !self && !reachable(p.pid));
    prev = el;
  }
  for (const [pid, el] of existing) {
    if (seen.has(pid)) continue;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 520);
  }
}

function renderLobby() {
  const s = state;
  const host = isHost();
  const codeEl = $('#lobby-code');
  if (codeEl.dataset.c !== session.code) {
    codeEl.dataset.c = session.code;
    codeEl.innerHTML = [...session.code].map((ch, i) => `<span style="--l:${i}">${esc(ch)}</span>`).join('');
  }
  syncPlayers();
  $('#lobby-count').textContent = s.lobby.length;
  if (host) renderHostSettings(); else renderSettingsSummary();
  const err = validateSetup(s.lobby.length, cfg());
  $('#lobby-warn').textContent = host ? err : '';
  $('#lobby-start').hidden = !host;
  $('#lobby-start').disabled = !!err;
  $('#lobby-wait').hidden = host;
}

const SETTINGS = [
  { sec: 'Roller' },
  { k: 'impostors', label: 'Impostors', min: 1, max: 6, step: 1 },
  { k: 'sheriffs', label: 'Sheriffer', sub: 'Skjuter – fel person och sheriffen dör', min: 0, max: 4, step: 1 },
  { custom: true },
  { sec: 'Tider' },
  { k: 'roundTime', label: 'Mingel', sub: 'Tid mellan de obligatoriska mötena', min: 60, max: 3600, step: 30, fmt: fmtDur },
  { k: 'discussTime', label: 'Diskussion', sub: 'Samtal innan röstningen', min: 15, max: 900, step: 15, fmt: fmtDur },
  { k: 'voteTime', label: 'Röstning', min: 15, max: 300, step: 15, fmt: fmtDur },
  { k: 'revealTime', label: 'Visa röstkort', sub: 'Tid att gå laget runt', min: 15, max: 300, step: 15, fmt: fmtDur },
  { sec: 'Regler' },
  { k: 'killCooldown', label: 'Tid mellan mord', min: 15, max: 900, step: 15, fmt: fmtDur },
  { k: 'emergencyDelay', label: 'Nödmöte tidigast', sub: 'Efter att rundan börjat', min: 0, max: 900, step: 15, fmt: fmtDur },
  { k: 'emergencies', label: 'Nödmöten per person', min: 0, max: 5, step: 1 },
  { k: 'proximity', label: 'Kräv närhet', sub: 'Av – alla levande kan dödas', toggle: true },
  { k: 'killRadius', label: 'Mordavstånd', sub: 'GPS är ungefär ±5–15 m', min: 3, max: 100, step: 1, fmt: v => `${v} m`, showIf: c => c.proximity },
  { k: 'confirmEjects', label: 'Avslöja roll vid utröstning', toggle: true },
  { k: 'impostorsSeeEachOther', label: 'Impostors känner varandra', toggle: true },
];

function renderHostSettings() {
  const c = cfg();
  const sig = 'h' + JSON.stringify(c);
  if (ui.sigs.settings === sig) return;
  ui.sigs.settings = sig;
  let html = '';
  let open = false;
  for (const d of SETTINGS) {
    if (d.sec) { if (open) html += '</div>'; html += `<div class="settings"><h3 class="caps">${d.sec}</h3>`; open = true; continue; }
    if (d.custom) {
      html += c.customRoles.map(r => `<button class="custom-role" data-role="${esc(r.id)}"><span class="sw" style="background:${safeColor(r.color)}"></span><span class="info"><b>${esc(r.name)}</b><span>${esc(TEAMS[r.team]?.short || '')} · ${esc(ABILITIES[r.ability] || '')}${r.desc ? ' · ' + esc(r.desc) : ''}</span></span><span class="n">×${r.count}</span></button>`).join('');
      html += '<button class="btn small add-role" data-act="addrole">Lägg till egen roll</button>';
      continue;
    }
    if (d.showIf && !d.showIf(c)) continue;
    const lab = `<div class="lab">${d.label}${d.sub ? `<small>${d.sub}</small>` : ''}</div>`;
    if (d.toggle) html += `<div class="row">${lab}<button class="toggle ${c[d.k] ? 'on' : ''}" data-tog="${d.k}" aria-label="${d.label}"></button></div>`;
    else html += `<div class="row">${lab}<div class="stepper"><button data-step="${d.k}" data-dir="-1" aria-label="Minska">−</button><span class="val ${ui.bumpKey === d.k ? 'bump' : ''}">${d.fmt ? d.fmt(c[d.k]) : c[d.k]}</span><button data-step="${d.k}" data-dir="1" aria-label="Öka">+</button></div></div>`;
  }
  if (open) html += '</div>';
  ui.bumpKey = null;
  $('#lobby-settings').innerHTML = html;
}

function renderSettingsSummary() {
  const c = cfg();
  const sig = 's' + JSON.stringify(c);
  if (ui.sigs.settings === sig) return;
  ui.sigs.settings = sig;
  const it = (a, b) => `<div class="it"><span>${a}</span><b>${b}</b></div>`;
  let html = '<div class="sec-title caps" style="margin:6px 0 4px">Villkor</div><div class="summary">';
  html += it('Impostors', c.impostors);
  html += it('Sheriffer', c.sheriffs);
  html += it('Mingel', fmtDur(c.roundTime));
  html += it('Diskussion', fmtDur(c.discussTime));
  html += it('Röstning', fmtDur(c.voteTime));
  html += it('Mord var', fmtDur(c.killCooldown));
  html += it('Nödmöten', `${c.emergencies} st`);
  html += it('Närhet', c.proximity ? `${c.killRadius} m` : 'av');
  html += '</div>';
  if (c.customRoles.length) {
    html += '<div class="role-list">' + c.customRoles.map(r => `<div class="role-li" style="--rc:${safeColor(r.color)}"><b>${esc(r.name)} ×${r.count}</b><span>${esc(TEAMS[r.team]?.short || '')} · ${esc(ABILITIES[r.ability] || '')}${r.desc ? ' – ' + esc(r.desc) : ''}</span></div>`).join('') + '</div>';
  }
  $('#lobby-settings').innerHTML = html;
}

function setCfg(patch) {
  ui.cfgDraft = { ...cfg(), ...patch };
  clearTimeout(ui.cfgTimer);
  ui.cfgTimer = setTimeout(flushCfg, 400);
  render();
}
function flushCfg() {
  clearTimeout(ui.cfgTimer);
  if (!ui.cfgDraft || !isHost()) { ui.cfgDraft = null; return; }
  const c = ui.cfgDraft;
  store.set('impost:lastcfg', c);
  ui.cfgDraft = null;
  emit('config', { config: c });
}

$('#lobby-settings').addEventListener('click', e => {
  if (!isHost()) return;
  const b = e.target.closest('button');
  if (!b) return;
  const c = cfg();
  if (b.dataset.step) {
    const d = SETTINGS.find(x => x.k === b.dataset.step);
    const v = Math.min(d.max, Math.max(d.min, c[d.k] + d.step * Number(b.dataset.dir)));
    if (v === c[d.k]) return;
    ui.bumpKey = d.k;
    vibrate(8);
    setCfg({ [d.k]: v });
  } else if (b.dataset.tog) {
    vibrate(8);
    setCfg({ [b.dataset.tog]: !c[b.dataset.tog] });
  } else if (b.dataset.role) {
    editRole(b.dataset.role);
  } else if (b.dataset.act === 'addrole') {
    editRole(null);
  }
});

$('#lobby-players').addEventListener('click', async e => {
  const b = e.target.closest('.pcard');
  if (!b || !isHost()) return;
  const pid = b.dataset.pid;
  if (pid === HOST) return;
  if (await confirmModal({ title: 'Ta bort gäst?', text: `Vill du ta bort ${pname(pid)} från sällskapet?`, ok: 'Ta bort' })) {
    emit('leave', { pid });
  }
});

$('#lobby-start').addEventListener('click', () => {
  flushCfg();
  const c = state.config;
  const pids = state.lobby.map(p => p.pid);
  const err = validateSetup(pids.length, c);
  if (err) { toast(err, true); return; }
  const { roles, roleDefs } = assignRoles(pids, c);
  emit('start', { config: c, pids, roles, roleDefs });
});

$('#lobby-share').addEventListener('click', async () => {
  const url = `${location.origin}${location.pathname}?join=${session.code}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Impost', text: `Gå med i mitt Impost-spel. Kod: ${session.code}`, url }); return; }
  } catch (e) { return; }
  try { await navigator.clipboard.writeText(url); toast('Länken är kopierad'); } catch (e) { toast(url); }
});

/* ---------- egna roller ---------- */
const ROLE_COLORS = ['#5E4560', '#3E6763', '#8C6D35', '#7D8B6F', '#A0645A', '#3D4F6B', '#6B5B4B', '#6E1F24'];
const PRESETS = [
  { name: 'Narren', team: 'neutral', ability: 'none', color: '#5E4560', desc: 'Du vinner om du blir utröstad. Var misstänkt – men inte för misstänkt.' },
  { name: 'Spionen', team: 'impostor', ability: 'none', color: '#6B5B4B', desc: 'Du tillhör impostors men kan inte döda. Ljug, styr rösterna och skydda dina kollegor.' },
  { name: 'Hämnaren', team: 'crew', ability: 'kill', color: '#3E6763', desc: 'Du är besättning men kan döda. Använd det klokt – dödar du fel hjälper du impostorn.' },
];

function editRole(id) {
  const c = cfg();
  const ex = c.customRoles.find(r => r.id === id);
  const r = ex ? { ...ex } : { id: rnd(6), name: '', desc: '', team: 'crew', ability: 'none', count: 1, color: ROLE_COLORS[c.customRoles.length % ROLE_COLORS.length] };
  const seg = (key, opts) => `<div class="seg" data-seg="${key}">${Object.entries(opts).map(([k, v]) => `<button type="button" data-v="${k}" class="${r[key] === k ? 'on' : ''}">${esc(v)}</button>`).join('')}</div>`;
  openModal(`
    <h3>${ex ? 'Redigera roll' : 'Ny roll'}</h3>
    ${ex ? '' : `<label class="f">Förslag<div class="seg presets">${PRESETS.map((p, i) => `<button type="button" data-p="${i}">${esc(p.name)}</button>`).join('')}</div></label>`}
    <label class="f">Namn<input class="in" id="r-name" maxlength="18" value="${esc(r.name)}" placeholder="t.ex. Doktorn"></label>
    <label class="f">Beskrivning<textarea class="in" id="r-desc" rows="3" maxlength="200" placeholder="Vad gör rollen? Står på rollkortet.">${esc(r.desc)}</textarea></label>
    <label class="f">Lag ${seg('team', { crew: 'Besättning', impostor: 'Impostor', neutral: 'Neutral' })}</label>
    <label class="f">Förmåga i appen ${seg('ability', ABILITIES)}</label>
    <div class="row"><div class="lab">Antal</div><div class="stepper"><button type="button" data-cnt="-1">−</button><span class="val" id="r-count">${r.count}</span><button type="button" data-cnt="1">+</button></div></div>
    <label class="f">Färg<div class="swatches">${ROLE_COLORS.map(col => `<button type="button" data-col="${col}" class="${r.color === col ? 'on' : ''}" style="background:${col}"></button>`).join('')}</div></label>
    <div class="actions">${ex ? '<button class="btn danger" id="r-del">Ta bort</button>' : '<button class="btn" id="r-cancel">Avbryt</button>'}<button class="btn primary" id="r-save">Spara</button></div>
  `, box => {
    const sync = () => {
      for (const sg of $$('[data-seg]', box)) for (const b of $$('button', sg)) b.classList.toggle('on', r[sg.dataset.seg] === b.dataset.v);
      for (const b of $$('[data-col]', box)) b.classList.toggle('on', b.dataset.col === r.color);
      $('#r-count', box).textContent = r.count;
    };
    box.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.v) r[b.closest('[data-seg]').dataset.seg] = b.dataset.v;
      else if (b.dataset.cnt) r.count = Math.max(1, Math.min(6, r.count + Number(b.dataset.cnt)));
      else if (b.dataset.col) r.color = b.dataset.col;
      else if (b.dataset.p) {
        const p = PRESETS[Number(b.dataset.p)];
        Object.assign(r, p);
        $('#r-name', box).value = p.name;
        $('#r-desc', box).value = p.desc;
      } else if (b.id === 'r-cancel') { closeModal(); return; }
      else if (b.id === 'r-del') {
        setCfg({ customRoles: cfg().customRoles.filter(x => x.id !== r.id) });
        closeModal(); return;
      } else if (b.id === 'r-save') {
        r.name = $('#r-name', box).value.trim();
        r.desc = $('#r-desc', box).value.trim();
        if (!r.name) { toast('Ge rollen ett namn', true); return; }
        const list = cfg().customRoles.filter(x => x.id !== r.id);
        const idx = cfg().customRoles.findIndex(x => x.id === r.id);
        if (idx >= 0) list.splice(idx, 0, r); else list.push(r);
        setCfg({ customRoles: list });
        closeModal(); return;
      }
      sync();
    });
  });
}

/* ---------- 3D-kort ---------- */
function createCard(inner, { onSeen, minHold = 700, deal = true } = {}) {
  const el = document.createElement('div');
  el.className = 'card3d idle' + (deal ? ' deal' : '');
  el.innerHTML = `<div class="card-tilt"><div class="card-inner">${inner}</div></div>`;
  let active = null;
  let downAt = 0;
  let idleTimer = null;
  const tilt = (x, y) => {
    const r = el.getBoundingClientRect();
    const px = Math.max(-0.5, Math.min(0.5, (x - r.left) / r.width - 0.5));
    const py = Math.max(-0.5, Math.min(0.5, (y - r.top) / r.height - 0.5));
    el.style.setProperty('--tx', `${(py * 16).toFixed(1)}deg`);
    el.style.setProperty('--ty', `${(px * 16).toFixed(1)}deg`);
    el.style.setProperty('--gx', px.toFixed(3)); // glansen följer lutningen
  };
  el.addEventListener('pointerdown', e => {
    if (active !== null) return;
    e.preventDefault();
    active = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    downAt = performance.now();
    clearTimeout(idleTimer);
    el.classList.remove('idle', 'deal');
    el.classList.add('flipped');
    tilt(e.clientX, e.clientY);
    vibrate(15);
    sound.flip();
  });
  el.addEventListener('pointermove', e => { if (active === e.pointerId) tilt(e.clientX, e.clientY); });
  const up = e => {
    if (active !== e.pointerId) return;
    active = null;
    const held = performance.now() - downAt;
    el.classList.remove('flipped');
    el.style.setProperty('--tx', '0deg');
    el.style.setProperty('--ty', '0deg');
    el.style.setProperty('--gx', '0');
    idleTimer = setTimeout(() => el.classList.add('idle'), 1000);
    if (held >= minHold && onSeen) onSeen();
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('lostpointercapture', up);
  el.addEventListener('contextmenu', e => e.preventDefault());
  return el;
}

function ensureCard(slot, key, htmlFn, opts) {
  if (slot.dataset.key === key) return;
  slot.dataset.key = key;
  slot.innerHTML = '';
  slot.appendChild(createCard(htmlFn(), opts));
}

const cardBack = vote => `<div class="card-face card-back ${vote ? 'vote' : ''}"><div class="cb-inner"><div class="cb-logo">${vote ? 'Röst' : 'Impost'}</div><div class="cb-emblem"><span class="q">${vote ? 'R' : 'I'}</span></div><div class="cb-logo" style="transform:rotate(180deg)">${vote ? 'Röst' : 'Impost'}</div></div></div>`;

function roleCardHTML(g, pid) { return cardBack(false) + roleFace(g, pid, true); }
function roleFace(g, pid, withMates) {
  const r = roleOf(g, pid);
  const t = TEAMS[r.team] || TEAMS.crew;
  const col = safeColor(r.color);
  const icon = ICONS[r.icon] || ICONS.mask;
  let mates = '';
  if (withMates && r.team === 'impostor' && g.cfg.impostorsSeeEachOther) {
    const others = g.pids.filter(q => q !== pid && roleOf(g, q).team === 'impostor');
    mates = others.length
      ? `<div class="cf-mates">I ditt lag<div class="m">${others.map(q => `<span>${avatar(q, 'xs')}${esc(pname(q))}</span>`).join('')}</div></div>`
      : '<div class="cf-mates">Du är ensam i ditt lag</div>';
  }
  const ini = esc((r.name || '?').slice(0, 1).toUpperCase());
  return `
    <div class="card-face card-front" style="--rc:${col}">
      <div class="corner tl"><b>${ini}</b>${icon}</div>
      <div class="corner br"><b>${ini}</b>${icon}</div>
      <div class="cf-who">${esc(pname(pid))}</div>
      <div class="cf-body">
        <div class="cf-icon">${icon}</div>
        <div class="cf-name" style="--n:${fitN(r.name)}">${esc(r.name)}</div>
        <div class="cf-team">${esc(t.name)}</div>
        <div class="cf-orn">— ❦ —</div>
        <p class="cf-desc">${esc(r.desc)}</p>
        ${mates}
      </div>
    </div>`;
}

/* ---------- rollvisning ---------- */
function renderRoles(g) {
  const mine = me();
  ensureCard($('#roles-slot'), 'role:' + g.id, () => roleCardHTML(g, mine), {
    onSeen: () => { if (!state.game?.seen[mine]) { emit('seen', { gid: g.id }); vibrate(40); } },
  });
  const n = g.pids.filter(p => g.seen[p]).length;
  const done = !!g.seen[mine];
  const sig = `${n}:${done}`;
  if (ui.sigs.roles !== sig) {
    ui.sigs.roles = sig;
    $('#roles-sub').innerHTML = done ? 'Ditt kort är låst. Håll igen om du vill se det.' : 'Håll fingret på kortet för att se din roll.<br>Släpp för att låsa.';
    $('#roles-status').innerHTML = `${done ? '<div class="ok">Låst</div>' : ''}<div>${n} av ${g.pids.length} har sett sitt kort</div><div class="progress-dots">${g.pids.map(p => `<i class="${g.seen[p] ? 'on' : ''}"></i>`).join('')}</div>`;
  }
  $('#roles-force').hidden = n === g.pids.length;
}
$('#roles-force').addEventListener('click', async () => {
  const g = state.game;
  if (!g) return;
  if (await confirmModal({ title: 'Börja ändå?', text: 'Alla har inte sett sitt kort. Starta första rundan nu?', ok: 'Starta' })) {
    emit('advance', { gid: g.id, phase: 'roles', round: g.round });
  }
});

/* ---------- mingel ---------- */
function renderMingle(g) {
  const mine = me();
  const alive = g.alive[mine];
  const t = now();
  $('#m-round').textContent = `Runda ${roman(g.round)}`;
  $('#m-dead').hidden = alive;
  const killer = alive && canKill(g, mine);
  $('#m-kill').hidden = !killer;
  if (killer) renderTargets(g);
  const btn = $('#m-emerg');
  btn.hidden = !alive;
  const used = g.emergUsed[mine] || 0;
  const left = g.cfg.emergencies - used;
  const availAt = g.roundStart + g.cfg.emergencyDelay * 1000;
  let sub;
  if (left <= 0) { btn.disabled = true; sub = g.cfg.emergencies ? 'Redan använt' : 'Avstängt'; }
  else if (t < availAt) { btn.disabled = true; sub = `Öppnas om ${fmtTime(availAt - t)}`; }
  else { btn.disabled = false; sub = `${left} kvar`; }
  $('#m-emerg-sub').textContent = sub;
}

function renderTargets(g) {
  const mine = me();
  const r = roleOf(g, mine);
  const cd = killReadyAt(g, mine) - now();
  const sheriff = r.ability === 'sheriff';
  let title = sheriff ? 'Skjut någon nära' : 'I närheten';
  let list = validTargets(g, mine).map(pid => ({ pid, d: null }));
  let note = '';
  if (g.cfg.proximity) {
    const fresh = myLoc && Date.now() - myLoc.at < 30000;
    if (fresh) title += ` · ±${Math.round(myLoc.acc)} m`;
    if (!fresh) { note = geoError || 'Väntar på din position…'; list = []; }
    else {
      list = list.map(x => {
        const l = locs.get(x.pid);
        if (!l || Date.now() - l.at > 25000) return null;
        return { ...x, d: distance(myLoc, l) };
      }).filter(x => x && x.d <= g.cfg.killRadius).sort((a, b) => a.d - b.d);
      if (!list.length) note = 'Ingen står tillräckligt nära.';
    }
  } else if (!list.length) note = 'Inga mål kvar.';
  $('#m-kill-title').textContent = title;
  $('#m-kill-cd').textContent = cd > 0 ? `redo om ${fmtTime(cd)}` : 'redo';
  const ready = cd <= 0;
  const arm = ui.killArm && Date.now() < ui.killArm.until ? ui.killArm.pid : null;
  const sig = JSON.stringify([list.map(x => [x.pid, x.d == null ? -1 : Math.round(x.d / 2)]), ready, arm, note]);
  if (ui.sigs.targets === sig) return;
  const firstFill = !ui.sigs.targets;
  ui.sigs.targets = sig;
  $('#m-targets').innerHTML = list.length ? list.map((x, i) => `
    <div class="target" style="--i:${firstFill ? i : 0};${firstFill ? '' : 'animation:none'}">${avatar(x.pid, 'sm')}
      <div class="info"><b>${esc(pname(x.pid))}</b><span>${x.d != null ? `ca ${Math.round(x.d)} m bort` : 'vid liv'}</span></div>
      <button class="btn kill ${sheriff ? 'sheriff' : ''} ${arm === x.pid ? 'armed' : ''}" data-kill="${esc(x.pid)}" ${ready ? '' : 'disabled'}>${arm === x.pid ? 'Säker?' : sheriff ? 'Skjut' : 'Döda'}</button>
    </div>`).join('') : `<div class="empty">${esc(note)}</div>`;
}

$('#m-targets').addEventListener('click', e => {
  const b = e.target.closest('[data-kill]');
  if (!b || b.disabled) return;
  const pid = b.dataset.kill;
  if (ui.killArm && ui.killArm.pid === pid && Date.now() < ui.killArm.until) {
    ui.killArm = null;
    doKill(pid);
  } else {
    ui.killArm = { pid, until: Date.now() + 3000 };
    vibrate(20);
    setTimeout(() => { ui.sigs.targets = 'x'; render(); }, 3050);
  }
  ui.sigs.targets = 'x';
  render();
});

function doKill(target) {
  const g0 = state.game;
  if (!g0) return;
  const e = emit('kill', { gid: g0.id, target });
  const g = state.game;
  const d = g && g.deaths.find(x => x.t === e.t && (x.by === me() || x.pid === me()));
  if (!d) { toast('Det gick inte – försök igen.', true); return; }
  sound.kill();
  vibrate(120);
  if (d.how === 'kill') toast(`${pname(target)} är död. Gå därifrån – lugnt.`);
  else if (d.how === 'shot') toast(`Träff. ${pname(target)} var ${roleOf(g, target).name}.`);
}

$('#m-emerg').addEventListener('click', async () => {
  const g = state.game;
  if (!g) return;
  const left = g.cfg.emergencies - (g.emergUsed[me()] || 0);
  if (await confirmModal({ title: 'Nödmöte?', text: `Alla kallas till mötesrummet. Du har ${left} nödmöte${left === 1 ? '' : 'n'} kvar.`, ok: 'Slå larm' })) {
    const g2 = state.game;
    if (g2 && g2.phase === 'mingle') emit('emergency', { gid: g2.id });
  }
});

$('#m-role').addEventListener('click', () => {
  const g = state.game;
  if (!g) return;
  const slot = $('#o-role-slot');
  slot.dataset.key = '';
  ensureCard(slot, 'peek:' + Date.now(), () => roleCardHTML(g, me()), { deal: false });
  showOverlay($('#o-role'));
});
$('#o-role-close').addEventListener('click', () => hideOverlay($('#o-role')));

/* ---------- samling: alla till bordet ---------- */
function renderGather(g) {
  const m = g.meeting || {};
  const emerg = m.kind === 'emergency';
  document.body.classList.toggle('flash-calm', !emerg);
  const sig = JSON.stringify([m.kind, m.by, m.t, g.pids.map(p => g.alive[p]), isHost(), !!g.alive[me()]]);
  if (ui.sigs.gather !== sig) {
    ui.sigs.gather = sig;
    $('#g-title').textContent = emerg ? 'Nödmöte!' : 'Möte!';
    const by = $('#g-by');
    by.classList.toggle('plain', !emerg);
    by.innerHTML = emerg
      ? `${avatar(m.by, 'sm')}<span>${esc(pname(m.by))} slog larm</span>`
      : '<span>Tiden är ute</span>';
    $('#g-sub').textContent = isHost()
      ? 'Samla alla vid bordet och tryck när alla är på plats.'
      : g.alive[me()] ? 'Gå till bordet. Mötet börjar när alla är där.' : 'Du är död – sätt dig vid bordet, men var tyst.';
    $('#g-alive').innerHTML = g.pids.map((p, i) => `<div class="a ${g.alive[p] ? '' : 'dead'}" style="--i:${i}">${avatar(p, 'sm')}</div>`).join('');
  }
  // Reserv om värden är borta: efter en stund får vem som helst starta.
  const waited = now() - g.phaseStart;
  $('#g-fallback').hidden = isHost() || !(waited > GATHER_FALLBACK * 1000 && (!reachable(HOST) || waited > 60000));
}
$('#g-start').addEventListener('click', () => {
  const g = state.game;
  if (g && g.phase === 'gather') { emit('meetstart', { gid: g.id, round: g.round }); vibrate(30); }
});
$('#g-fallback').addEventListener('click', async () => {
  if (await confirmModal({ title: 'Starta mötet?', text: 'Gör det bara om hosten inte kan. Diskussionen börjar för alla.', ok: 'Starta' })) {
    const g = state.game;
    if (g && g.phase === 'gather') emit('meetstart', { gid: g.id, round: g.round });
  }
});

/* ---------- möte ---------- */
function renderMeeting(g) {
  const m = g.meeting || {};
  const sig = JSON.stringify([m.kind, m.by, m.t, g.pids.map(p => g.alive[p])]);
  if (ui.sigs.meeting !== sig) {
    ui.sigs.meeting = sig;
    $('#mt-kind').textContent = m.kind === 'emergency' ? 'Nödmöte' : 'Möte';
    const by = $('#mt-by');
    by.classList.toggle('plain', m.kind !== 'emergency');
    by.innerHTML = m.kind === 'emergency'
      ? `${avatar(m.by, 'sm')}<span>${esc(pname(m.by))} slog larm</span>`
      : '<span>Tiden är ute – diskutera</span>';
    $('#mt-alive').innerHTML = g.pids.map((p, i) => `<div class="a ${g.alive[p] ? '' : 'dead'}" style="--i:${i}">${avatar(p, 'sm')}</div>`).join('');
  }
  $('#mt-me-dead').hidden = !!g.alive[me()];
}
$('#mt-skip').addEventListener('click', () => {
  const g = state.game;
  if (g && g.phase === 'discuss') emit('advance', { gid: g.id, phase: 'discuss', round: g.round });
});

/* ---------- röstning: korten i en karusell ---------- */
// Kortets läge som funktion av avståndet från mitten (i antal kort):
// x i kortbredder, skala, vridning (grader), synlighet och nedtoning.
const CAR = { x: [0, .43, .73, .92], s: [1, .7, .54, .44], r: [0, 9, 13, 15], o: [1, 1, .96, 0], dim: [0, .26, .46, .7] };
const lerpTab = (t, a) => {
  a = Math.min(a, t.length - 1);
  const i = Math.min(t.length - 2, Math.floor(a));
  return t[i] + (t[i + 1] - t[i]) * (a - i);
};
const car = { key: '', mode: '', ids: [], pos: 0, vel: 0, target: null, drag: null, raf: 0, idx: -1, locked: false, wheelT: 0 };
const carEl = $('#v-car');
const carW = () => carEl._cw || (carEl._cw = carEl.querySelector('.vslot')?.offsetWidth || 220);
const carStep = () => carW() * 0.62; // så många pixlar man drar för att byta ett kort
const carClampIdx = p => Math.max(0, Math.min(car.ids.length - 1, Math.round(p)));

/** Vilket kort har jag den här rundan? pick = väljer, sealed = röstat, none = hann inte, dead = ingen röst. */
function myBallot(g) {
  const mine = me();
  if (g.phase === 'vote') {
    if (!g.alive[mine]) return { mode: 'dead' };
    return g.votes[mine] ? { mode: 'sealed', target: g.votes[mine] } : { mode: 'pick' };
  }
  const r = g.phase === 'votecards' ? g.pending : g.result;
  if (!r) return { mode: 'dead' };
  if (r.votes[mine]) return { mode: 'sealed', target: r.votes[mine] };
  if (r.noVote.includes(mine)) return { mode: 'none' };
  return { mode: 'dead' };
}

function ballotCardHTML(id) {
  const skip = id === 'skip', none = id == null;
  const p = skip || none ? null : id;
  const name = skip ? 'Avstå' : none ? 'Ingen röst' : pname(p);
  const ini = p ? esc(name.slice(0, 1).toUpperCase()) : '–';
  const sub = p === me() ? 'Du själv' : skip ? 'Rösta inte på någon' : none ? 'Tiden tog slut' : '';
  const who = p ? `${pname(me())} röstade på` : skip ? `${pname(me())} avstod` : '';
  return `<div class="vcard"><div class="card-tilt"><div class="card-inner">
    <div class="card-face vfront">
      <div class="corner tl"><b>${ini}</b></div><div class="corner br"><b>${ini}</b></div>
      <div class="vf-who">${esc(who)}</div>
      <div class="vf-portrait ${p ? '' : 'icon'}">${p ? avatar(p) : ICONS.skip}</div>
      <div class="vf-name" style="--n:${fitN(name)}">${esc(name)}</div>
      <div class="vf-sub">${esc(sub)}</div>
      <i class="vdim"></i>
    </div>
    <div class="card-face card-back vote vback"><div class="cb-inner"><div class="cb-logo">Röst</div><div class="cb-emblem"><span class="q">R</span></div><div class="vb-label">Röstat</div></div></div>
  </div></div></div>`;
}

function buildCarousel(ids, start, sealed) {
  car.ids = ids;
  car.pos = start; car.vel = 0; car.target = null; car.drag = null; car.idx = -1;
  car.locked = sealed;
  carEl._cw = 0;
  carEl.innerHTML = ids.map((id, i) => `<div class="vslot" data-i="${i}" style="--k:${Math.abs(i - start)}">${ballotCardHTML(id)}</div>`).join('');
  if (sealed) carEl.querySelector('.vcard').classList.add('voted');
  carEl.classList.remove('dealt');
  void carEl.offsetWidth;
  carEl.classList.add('dealt');
  carLayout();
}

function carLayout() {
  const slots = carEl.querySelectorAll('.vslot');
  if (!slots.length) return;
  const cw = carW();
  slots.forEach((el, i) => {
    const d = i - car.pos, a = Math.abs(d), sg = Math.sign(d);
    const x = sg * lerpTab(CAR.x, a) * cw;
    el.style.transform = `translate3d(${x.toFixed(1)}px,0,0) rotateY(${(-sg * lerpTab(CAR.r, a)).toFixed(2)}deg) scale(${lerpTab(CAR.s, a).toFixed(4)})`;
    el.style.opacity = lerpTab(CAR.o, a).toFixed(3);
    el.style.zIndex = String(100 - Math.round(a * 10));
    el.style.visibility = a > 3.05 ? 'hidden' : '';
    el.style.setProperty('--dim', lerpTab(CAR.dim, a).toFixed(3));
  });
  const idx = carClampIdx(car.pos);
  if (idx !== car.idx) {
    const first = car.idx === -1;
    car.idx = idx;
    if (!first && car.mode === 'pick') { vibrate(6); sound.card(); }
    if (ui.voteArm && ui.voteArm.id !== car.ids[idx]) ui.voteArm = null;
    renderVoteBtn();
  }
}

/** Fjäder mot målkortet (kritiskt dämpad: snabb, utan att studsa förbi). */
function carAnimate() {
  if (car.raf) return;
  let last = performance.now();
  const step = ts => {
    const dt = Math.min(0.034, Math.max(0, (ts - last) / 1000));
    last = ts;
    if (!car.drag && car.target != null) {
      const k = 110, c = 2 * Math.sqrt(k);
      car.vel += (-k * (car.pos - car.target) - c * car.vel) * dt;
      car.pos += car.vel * dt;
      if (Math.abs(car.pos - car.target) < 0.001 && Math.abs(car.vel) < 0.01) { car.pos = car.target; car.vel = 0; car.target = null; }
    }
    carLayout();
    car.raf = car.drag || car.target != null ? requestAnimationFrame(step) : 0;
  };
  car.raf = requestAnimationFrame(step);
}

carEl.addEventListener('pointerdown', e => {
  const g = state.game;
  if (!g || car.drag) return;
  const slot = e.target.closest('.vslot');
  if (car.mode === 'pick' && !car.locked) {
    e.preventDefault();
    try { carEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    car.drag = { id: e.pointerId, x0: e.clientX, p0: car.pos, moved: false, slot, samples: [[performance.now(), e.clientX]] };
    car.target = null; car.vel = 0;
    carAnimate();
  } else if (car.mode === 'sealed' && g.phase === 'votecards' && slot) {
    // Visa rösten: håll för att vända kortet.
    e.preventDefault();
    try { carEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    car.drag = { id: e.pointerId, peek: true };
    peek(true, e);
  }
});
carEl.addEventListener('pointermove', e => {
  const d = car.drag;
  if (!d || d.id !== e.pointerId) return;
  if (d.peek) { peekTilt(e); return; }
  const dx = e.clientX - d.x0;
  if (Math.abs(dx) > 7) d.moved = true;
  const raw = d.p0 - dx / carStep();
  const max = car.ids.length - 1;
  car.pos = raw < 0 ? raw * 0.3 : raw > max ? max + (raw - max) * 0.3 : raw; // gummiband vid kanterna
  const t = performance.now();
  d.samples.push([t, e.clientX]);
  while (d.samples.length > 2 && t - d.samples[0][0] > 120) d.samples.shift();
});
const carUp = e => {
  const d = car.drag;
  if (!d || d.id !== e.pointerId) return;
  car.drag = null;
  if (d.peek) { peek(false); return; }
  const t = performance.now();
  const s = d.samples.filter(([st]) => t - st < 110);
  let v = 0; // kort per sekund
  if (s.length >= 2) {
    const [t0, x0] = s[0], [t1, x1] = s[s.length - 1];
    if (t1 - t0 > 0) v = -((x1 - x0) / (t1 - t0)) * 1000 / carStep();
  }
  v = Math.max(-40, Math.min(40, v));
  if (!d.moved && d.slot) { car.target = +d.slot.dataset.i; car.vel = 0; } // tryck på ett kort = gå dit
  else { car.vel = v; car.target = carClampIdx(car.pos + v * 0.24); } // snabbare svep = fler kort
  carAnimate();
};
carEl.addEventListener('pointerup', carUp);
carEl.addEventListener('pointercancel', carUp);
carEl.addEventListener('lostpointercapture', carUp);
carEl.addEventListener('contextmenu', e => e.preventDefault());
carEl.addEventListener('wheel', e => {
  if (car.mode !== 'pick' || car.locked || !car.ids.length) return;
  e.preventDefault();
  const dl = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  car.pos = Math.max(-0.35, Math.min(car.ids.length - 0.65, car.pos + dl / (carStep() * 1.4)));
  car.target = null; car.vel = 0;
  carLayout();
  clearTimeout(car.wheelT);
  car.wheelT = setTimeout(() => { car.target = carClampIdx(car.pos); carAnimate(); }, 130);
}, { passive: false });
document.addEventListener('keydown', e => {
  if (ui.screen !== 'vote' || car.mode !== 'pick' || car.locked) return;
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  car.target = carClampIdx((car.target ?? car.idx) + (e.key === 'ArrowRight' ? 1 : -1));
  carAnimate();
});
window.addEventListener('resize', () => { carEl._cw = 0; if (car.ids.length) carLayout(); });

function peek(on, e) {
  const c = carEl.querySelector('.vcard');
  if (!c) return;
  c.classList.toggle('peek', on);
  if (on) { sound.flip(); vibrate(15); peekTilt(e); } else { c.style.setProperty('--tx', '0deg'); c.style.setProperty('--ty', '0deg'); }
}
function peekTilt(e) {
  const c = carEl.querySelector('.vcard');
  if (!c) return;
  const r = c.getBoundingClientRect();
  const px = Math.max(-0.5, Math.min(0.5, (e.clientX - r.left) / r.width - 0.5));
  const py = Math.max(-0.5, Math.min(0.5, (e.clientY - r.top) / r.height - 0.5));
  c.style.setProperty('--tx', `${(py * 14).toFixed(1)}deg`);
  c.style.setProperty('--ty', `${(px * 14).toFixed(1)}deg`);
}

function renderVoteBtn() {
  const g = state.game;
  const btn = $('#v-btn');
  if (!g || g.phase !== 'vote' || car.mode !== 'pick') return;
  const id = car.ids[car.idx];
  const armed = !!(ui.voteArm && ui.voteArm.id === id && Date.now() < ui.voteArm.until);
  btn.classList.toggle('armed', armed);
  const txt = armed ? 'Säker?' : id === 'skip' ? 'Avstå' : 'Rösta';
  if (btn.textContent !== txt) btn.textContent = txt;
}
$('#v-btn').addEventListener('click', () => {
  const g = state.game;
  if (!g || g.phase !== 'vote' || car.mode !== 'pick' || car.locked || !car.ids.length) return;
  const idx = carClampIdx(car.target ?? car.pos);
  const id = car.ids[idx];
  if (ui.voteArm && ui.voteArm.id === id && Date.now() < ui.voteArm.until) {
    ui.voteArm = null;
    castVote(g, id, idx);
  } else {
    ui.voteArm = { id, until: Date.now() + 3200 };
    clearTimeout(ui.voteArmT);
    ui.voteArmT = setTimeout(renderVoteBtn, 3250);
    car.target = idx;
    carAnimate();
    vibrate(20);
    sound.tick();
    renderVoteBtn();
  }
});

/** Lägg rösten: kortet vänds till "Röstat" och de andra korten flyger bort. */
function castVote(g, id, idx) {
  const prevKey = car.key;
  car.key = `${g.id}:${g.round}:sealed:${id}`;
  car.mode = 'sealed';
  car.locked = true;
  emit('vote', { gid: g.id, round: g.round, target: id });
  const g2 = state.game;
  if (!g2 || g2.votes[me()] !== id) {
    car.key = prevKey; car.mode = 'pick'; car.locked = false;
    toast('Rösten gick inte igenom – försök igen.', true);
    render();
    return;
  }
  sound.seal();
  vibrate([30, 60, 30]);
  car.target = idx; car.vel = 0;
  carAnimate();
  const slots = [...carEl.querySelectorAll('.vslot')];
  const center = slots[idx];
  setTimeout(() => center.querySelector('.vcard').classList.add('voted'), 140);
  slots.forEach((s, i) => {
    if (i === idx) return;
    const sg = Math.sign(i - idx), k = Math.abs(i - idx);
    s.firstElementChild.animate(
      [{ transform: 'none', opacity: 1 }, { transform: `translate3d(${sg * 90}vw, ${-3 * k}vh, 0) rotate(${sg * 18}deg)`, opacity: 0 }],
      { duration: 650, delay: 40 + 70 * Math.min(k, 3), easing: 'cubic-bezier(.55,0,.8,.3)', fill: 'forwards' });
  });
  const key = car.key;
  setTimeout(() => {
    if (car.key !== key) return;
    slots.forEach((s, i) => { if (i !== idx) s.remove(); });
    center.dataset.i = 0;
    car.ids = [id]; car.idx = 0; car.pos = 0; car.target = null; car.vel = 0;
    carLayout();
  }, 1250);
}

function renderVote(g) {
  const ph = g.phase;
  const scr = $('#s-vote');
  scr.classList.toggle('vs-pick', ph === 'vote');
  scr.classList.toggle('vs-cards', ph === 'votecards');
  scr.classList.toggle('vs-result', ph === 'result');
  const b = myBallot(g);
  const key = `${g.id}:${g.round}:${b.mode}:${b.target || ''}`;
  if (car.key !== key) {
    car.key = key;
    car.mode = b.mode;
    ui.voteArm = null;
    if (b.mode === 'dead') {
      car.ids = [];
      carEl.innerHTML = `<div class="v-dead"><div class="h2">Ingen röst</div><p class="sub">${g.alive[me()] ? 'Du var död under röstningen.' : 'Du är död och röstar inte. Lyssna och vänta på resultatet.'}</p></div>`;
    } else if (b.mode === 'pick') {
      const ids = [...g.pids.filter(p => g.alive[p]), 'skip'];
      buildCarousel(ids, Math.floor((ids.length - 1) / 2), false);
    } else {
      buildCarousel([b.mode === 'none' ? null : b.target], 0, b.mode === 'sealed');
    }
  }
  const aliveP = g.pids.filter(p => g.alive[p]);
  const nVoted = ph === 'vote' ? aliveP.filter(p => g.votes[p]).length : 0;
  const sig = JSON.stringify([ph, b.mode, nVoted, aliveP.length]);
  if (ui.sigs.vote !== sig && ph !== 'result') { // under resultatet tonar huvudet bara bort
    ui.sigs.vote = sig;
    $('#v-title').textContent = ph === 'vote' ? 'Omröstning' : ph === 'votecards' ? 'Visa din röst' : 'Resultat';
    const SUB = {
      vote: { pick: 'Svep bland korten. Vem är impostor?', sealed: 'Din röst är lagd.', dead: 'Du är död och röstar inte.' },
      votecards: { sealed: 'Gå laget runt. Håll på kortet och visa vem du röstade på.', none: 'Du hann inte rösta.', dead: 'Du hade ingen röst den här gången.' },
    };
    $('#v-sub').textContent = SUB[ph]?.[b.mode] || '';
    $('#v-btn').hidden = !(ph === 'vote' && b.mode === 'pick');
    $('#vc-wrap').hidden = ph !== 'votecards';
    $('#vc-skip').hidden = ph !== 'votecards';
    $('#v-status').textContent = ph !== 'vote' ? ''
      : b.mode === 'sealed' ? `Väntar på de andra · ${nVoted} av ${aliveP.length} har röstat`
        : `${nVoted} av ${aliveP.length} har röstat`;
  }
  renderVoteBtn();
  if (ph === 'result') ensureStage(g);
}
$('#vc-skip').addEventListener('click', () => {
  const g = state.game;
  if (g && g.phase === 'votecards') emit('advance', { gid: g.id, phase: 'votecards', round: g.round });
});

/* ---------- resultat: koreografi, synkad mot fasens start ---------- */
// Alla animationer får fördröjningen (tidpunkt − hur långt in i fasen vi är),
// så alla telefoner visar samma ögonblick – och den som laddar om hamnar rätt.
const stage = { key: '', anims: [], timers: [], bars: [] };
const stageEl = $('#r-stage');

function clearStage() {
  if (!stage.key) return;
  stage.key = '';
  stage.timers.forEach(clearTimeout);
  const anims = stage.anims;
  stage.anims = []; stage.timers = []; stage.bars = [];
  // Låt skärmen hinna tona ut innan allt nollställs.
  const wipe = () => { anims.forEach(a => a.cancel()); if (!stage.key) stageEl.innerHTML = ''; };
  if (ui.screen === 'vote') wipe(); else setTimeout(wipe, 800);
}

function ensureStage(g) {
  const r = g.result;
  if (!r) return;
  const key = `${g.id}:${g.round}:${r.ejected || ''}:${innerWidth}x${innerHeight}`;
  if (stage.key === key) return;
  clearStage();
  stage.key = key;
  buildStage(g, r);
}

/** Enkel, deterministisk slump (samma skärvor på alla telefoner). */
function seeded(str) {
  let h = 2166136261;
  for (const c of String(str)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
}
function shardsHTML(pid) {
  const rnd = seeded('shard' + pid);
  const K = 7, cx = 44 + rnd() * 12, cy = 44 + rnd() * 12, R = 80;
  const ang = Array.from({ length: K }, (_, j) => (j + (rnd() - 0.5) * 0.5) * (Math.PI * 2 / K));
  const pt = a => `${(cx + R * Math.cos(a)).toFixed(1)}% ${(cy + R * Math.sin(a)).toFixed(1)}%`;
  return ang.map((a, j) => {
    const b = j === K - 1 ? ang[0] + Math.PI * 2 : ang[j + 1];
    const mid = (a + b) / 2;
    return `<div class="rs-sh" data-a="${mid.toFixed(3)}" style="clip-path:polygon(${cx.toFixed(1)}% ${cy.toFixed(1)}%, ${pt(a)}, ${pt(mid)}, ${pt(b)})">${avatar(pid)}</div>`;
  }).join('');
}

function ejectWhat(g, r) {
  const role = g.roleDefs[r.ejectedRole];
  const imp = role.team === 'impostor';
  const what = role.id === 'impostor' ? 'impostor' : imp ? `${role.name}, i impostors lag` : role.id === 'crew' ? 'inte impostor' : `${role.name} – inte impostor`;
  return { imp, what };
}

function resultCardFaces(g, r) {
  const ej = r.ejected;
  if (!ej) {
    const why = r.tie ? 'Rösterna stod lika.' : r.skip > 0 ? 'Flest valde att avstå.' : 'Ingen röstade.';
    return `<div class="card-face rs-front empty" style="--rc:var(--brass)"><div class="corner tl"><b>–</b></div><div class="corner br"><b>–</b></div>
      <div class="rs-fbody"><div class="rs-orn">— ❦ —</div><div class="rs-name">Ingen röstades ut</div><div class="rs-why">${why}</div></div></div>`;
  }
  const ini = esc(pname(ej).slice(0, 1).toUpperCase());
  const front = `<div class="card-face rs-front" style="--rc:var(--red)"><div class="corner tl"><b>${ini}</b></div><div class="corner br"><b>${ini}</b></div>
    <div class="rs-fbody"><div class="rs-pslot"><div class="rs-pimg">${avatar(ej)}</div></div><div class="rs-name" style="--n:${fitN(pname(ej))}">${esc(pname(ej))}</div><div class="rs-out">Röstades ut</div></div></div>`;
  const back = g.cfg.confirmEjects ? roleFace(g, ej, false)
    : `<div class="card-face card-front" style="--rc:#4A443B"><div class="corner tl"><b>?</b></div><div class="corner br"><b>?</b></div>
        <div class="cf-who">${esc(pname(ej))}</div>
        <div class="cf-body"><div class="cf-icon">${ICONS.mask}</div><div class="cf-name" style="--n:7">Hemlig</div><div class="cf-orn">— ❦ —</div><p class="cf-desc">Rollen visas inte när någon röstas ut.</p></div></div>`;
  return front + back;
}

function buildStage(g, r) {
  const el0 = now() - g.phaseStart; // hur långt in i koreografin vi redan är
  stage.el0 = el0;
  const EASE = 'cubic-bezier(.16,1,.3,1)', IN = 'cubic-bezier(.55,0,.75,.2)';
  /** En animation per element och egenskap: [[ms, {stil}, easing till nästa], ...] */
  const track = (node, tl) => {
    if (!node) return;
    const t0 = tl[0][0], span = Math.max(1, tl[tl.length - 1][0] - t0);
    const kf = tl.map(([t, props, ez]) => ({ ...props, offset: (t - t0) / span, easing: ez || 'linear' }));
    stage.anims.push(node.animate(kf, { duration: span, delay: t0 - el0, fill: 'both' }));
  };
  const cue = (ms, fn) => { const d = ms - el0; if (d > -250) stage.timers.push(setTimeout(fn, Math.max(0, d))); };

  // Topp 3 – "avstå" räknas som ett eget alternativ.
  const entries = Object.entries(r.tally).map(([id, n]) => ({ id, n }));
  if (r.skip) entries.push({ id: 'skip', n: r.skip });
  entries.sort((a, b) => b.n - a.n || (a.id === 'skip') - (b.id === 'skip') || g.pids.indexOf(a.id) - g.pids.indexOf(b.id));
  const top = entries.slice(0, 3);
  const ej = r.ejected;
  const disc = id => (id === 'skip' ? `<div class="av init skipav">${ICONS.skip}</div>` : avatar(id));
  const order = [1, 0, 2].filter(i => top[i]); // 2:a till vänster, 1:a i mitten, 3:e till höger
  const ending = winnerOf(g);

  let after = '';
  if (ej) {
    if (g.cfg.confirmEjects) {
      const { imp, what } = ejectWhat(g, r);
      after = `<div class="${imp ? 'bad' : 'good'}">${esc(pname(ej))} var ${esc(what)}.</div><div class="caps">${r.impostorsLeft} impostor${r.impostorsLeft === 1 ? '' : 's'} kvar</div>`;
    } else after = `<div>Rollen förblir hemlig.</div>`;
    if (ej === me()) after += '<div class="caps">Du är ute ur spelet</div>';
  }
  const wall = g.pids.map((p, i) => {
    const deadBefore = !g.alive[p] && p !== ej;
    return `<div class="rs-w ${deadBefore ? 'dead' : ''} ${p === ej ? 'ej' : ''}" data-i="${i}"><div class="rs-wav">${avatar(p)}${p === ej ? `<i class="rs-flash"></i><div class="rs-shards">${shardsHTML(p)}</div>` : ''}</div><span>${esc(pname(p))}</span></div>`;
  }).join('');

  stageEl.innerHTML = `
    <div class="rs-title caps">Rösterna är räknade</div>
    <div class="rs-chart">${top.length ? `<div class="rs-cols">${order.map(i => `
      <div class="rs-col p${i + 1}" data-i="${i}"><div class="rs-zone"><div class="rs-bar ${i === 0 && ej ? 'win' : ''}">
        <span class="rs-n">0</span><div class="rs-disc"><div class="rs-spin"><div class="rs-df">?</div><div class="rs-db">${disc(top[i].id)}</div></div></div>
      </div></div><div class="rs-lbl">${esc(top[i].id === 'skip' ? 'Avstå' : pname(top[i].id))}</div></div>`).join('')}</div><i class="rs-base"></i>`
      : '<div class="rs-none">Inga röster lades</div>'}
    </div>
    ${ej ? `<div class="rs-fly"><div class="rs-spin"><div class="rs-df">?</div><div class="rs-db">${avatar(ej)}</div></div></div>` : ''}
    <div class="rs-cardwrap"><div class="rs-card"><div class="card-inner">${resultCardFaces(g, r)}</div></div></div>
    <div class="rs-after">${after}</div>
    <div class="rs-wall">${wall}</div>
    <div class="rs-next"><div class="caps">${ending ? 'Spelet avgörs om' : `Runda ${roman(g.round + 1)} börjar om`}</div>
      <div class="timer-time small" id="r-time"></div>
      ${ending ? '' : '<div class="sub">Sprid ut er.</div>'}
      <button class="btn host-only" id="r-skip">${ending ? 'Visa slutresultatet' : 'Starta nästa runda nu'}</button></div>`;
  lastTimeKey = '';

  // Staplarnas slutliga höjd (px) – sätts innan vi mäter, animationerna börjar från 0.
  const zone = stageEl.querySelector('.rs-zone');
  const barMax = zone ? Math.max(40, zone.clientHeight - 96) : 0;
  const max = top[0]?.n || 1;
  const H = top.map(e => Math.max(8, Math.round(barMax * e.n / max)));
  stage.bars = [];
  for (const col of stageEl.querySelectorAll('.rs-col')) {
    const i = +col.dataset.i;
    const bar = col.querySelector('.rs-bar');
    bar.style.height = H[i] + 'px';
    stage.bars.push({ bar, n: top[i].n, h: H[i], num: bar.querySelector('.rs-n'), shown: null });
  }
  let geo = null; // var 1:a platsens skiva står och var den ska landa på kortet
  if (ej) {
    const sR = stageEl.getBoundingClientRect();
    const a = stageEl.querySelector('.rs-col.p1 .rs-disc').getBoundingClientRect();
    const b = stageEl.querySelector('.rs-pimg').getBoundingClientRect();
    geo = {
      PW: b.width, dw: a.width,
      ax: a.left + a.width / 2 - sR.left, ay: a.top + a.height / 2 - sR.top,
      bx: b.left + b.width / 2 - sR.left, by: b.top + b.height / 2 - sR.top,
    };
  }

  // 1. Röstkortet åker ner och krymper, rubrik och knappar tonar bort.
  track(carEl, [[0, { transform: 'none', opacity: 1 }, IN], [1000, { transform: 'translateY(62vh) scale(.82)', opacity: 0 }]]);
  for (const n of [$('#v-head'), $('#v-foot')]) track(n, [[0, { opacity: 1, transform: 'none' }, IN], [450, { opacity: 0, transform: 'translateY(-10px)' }]]);

  // 2. Diagrammet: 3:e plats, 2:a, en paus – sedan 1:a, långsamt tills den passerat 2:a, sedan fort.
  const B3 = 1500, B2 = 2700, B1 = 4300;
  let R; // ögonblicket då diagrammet är klart och bilderna visas
  if (!top.length) R = 2600;
  else {
    const h1 = H[0], h2 = top[1] ? H[1] : 0;
    const q = h2 / h1;
    let tl;
    if (!top[1]) tl = [[B1, { height: '0px' }, 'cubic-bezier(.6,0,.3,1)'], [B1 + 2300, { height: h1 + 'px' }]];
    else if (q >= 0.999) tl = [[B1, { height: '0px' }, 'cubic-bezier(.3,.1,.5,1)'], [B1 + 2600, { height: h1 + 'px' }]];
    else {
      const A = 1500 + 1300 * q, B = 450 + 600 * (1 - q);
      tl = [[B1, { height: '0px' }, 'cubic-bezier(.35,.15,.55,1)'], [B1 + A, { height: h2 + 'px' }, 'cubic-bezier(.25,.75,.35,1)'], [B1 + A + B, { height: h1 + 'px' }]];
    }
    R = tl[tl.length - 1][0] + 350;
    for (const col of stageEl.querySelectorAll('.rs-col')) {
      const i = +col.dataset.i;
      const bar = col.querySelector('.rs-bar');
      if (i === 2) track(bar, [[B3, { height: '0px' }, 'cubic-bezier(.2,.8,.3,1)'], [B3 + 1000, { height: H[2] + 'px' }]]);
      if (i === 1) track(bar, [[B2, { height: '0px' }, 'cubic-bezier(.2,.8,.3,1)'], [B2 + 1100, { height: H[1] + 'px' }]]);
      if (i === 0) track(bar, tl);
    }
  }
  const title = stageEl.querySelector('.rs-title');
  track(title, [[600, { opacity: 0, transform: 'translateY(14px)' }, EASE], [1400, { opacity: 1, transform: 'none' }],
    [R + 1400, { opacity: 1, transform: 'none' }, IN], [R + 1900, { opacity: 0, transform: 'translateY(-14px)' }]]);
  track(stageEl.querySelector('.rs-chart'), [[800, { opacity: 0, transform: 'translateY(18px)' }, EASE], [1600, { opacity: 1, transform: 'none' }],
    [R + 1400, { opacity: 1, transform: 'none' }, IN], [R + 2000, { opacity: 0, transform: 'translateY(-26px)' }]]);
  track(stageEl.querySelector('.rs-base'), [[900, { transform: 'scaleX(0)' }, EASE], [1900, { transform: 'scaleX(1)' }]]);

  // Skivorna med "?" – vänds först när diagrammet är klart, så ingen vet vem det är.
  const P = 'perspective(500px)';
  for (const col of stageEl.querySelectorAll('.rs-col')) {
    const i = +col.dataset.i, k = order.indexOf(i);
    const d = col.querySelector('.rs-disc'), spin = d.querySelector('.rs-spin'), n = col.querySelector('.rs-n'), lbl = col.querySelector('.rs-lbl');
    const t0 = 1000 + k * 140;
    const pop = [[t0, { transform: `${P} scale(.3) rotateY(0deg)` }, 'cubic-bezier(.3,1.5,.5,1)'], [t0 + 700, { transform: `${P} scale(1) rotateY(0deg)` }]];
    track(n, [[t0, { opacity: 0 }], [t0 + 500, { opacity: 1 }]]);
    if (i === 0 && ej) {
      // 1:a platsens skiva tas över av en kopia som snurrar, växer och flyger till kortet.
      track(d, [[t0, { opacity: 0 }], [t0 + 450, { opacity: 1 }], [R, { opacity: 1 }], [R + 10, { opacity: 0 }]]);
      track(spin, pop);
    } else {
      const rt = R + (i === 0 ? 0 : 250 + k * 120);
      track(d, [[t0, { opacity: 0 }], [t0 + 450, { opacity: 1 }]]);
      track(spin, [...pop, [rt, { transform: `${P} scale(1) rotateY(0deg)` }, 'cubic-bezier(.3,1.3,.5,1)'], [rt + 850, { transform: `${P} scale(1) rotateY(180deg)` }]]);
      track(lbl, [[rt + 300, { opacity: 0, transform: 'translateY(6px)' }, EASE], [rt + 900, { opacity: 1, transform: 'none' }]]);
    }
  }
  if (!top.length) track(stageEl.querySelector('.rs-none'), [[900, { opacity: 0, transform: 'translateY(10px)' }, EASE], [1700, { opacity: 1, transform: 'none' }]]);

  // 3. Kortet glider in underifrån.
  const card = stageEl.querySelector('.rs-card');
  const inner = card.querySelector('.card-inner');
  const after_ = stageEl.querySelector('.rs-after');
  const off = { transform: 'translateY(105vh) rotate(7deg)', opacity: 1 };
  const on = { transform: 'none', opacity: 1 };
  const down = { transform: 'translateY(70vh) scale(.84)', opacity: 0 };
  let W; // väggen med alla bilder
  if (ej) {
    const fly = stageEl.querySelector('.rs-fly');
    const pimg = stageEl.querySelector('.rs-pimg');
    const { PW, ax, ay, bx, by } = geo;
    Object.assign(fly.style, { left: `${ax - PW / 2}px`, top: `${ay - PW / 2}px`, width: `${PW}px`, height: `${PW}px` });
    fly.style.setProperty('--P', PW + 'px');
    const s0 = geo.dw / PW, sBig = 1.14;
    const hx = bx - ax, hy = by - Math.min(90, PW * 0.55) - ay; // svävar ovanför platsen på kortet
    const T = (x, y, s, deg) => `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) perspective(900px) scale(${s.toFixed(3)}) rotateY(${deg}deg)`;
    track(fly, [[R, { opacity: 0 }], [R + 10, { opacity: 1 }], [R + 3000, { opacity: 1 }], [R + 3010, { opacity: 0 }]]);
    track(fly.querySelector('.rs-spin'), [
      [R, { transform: T(0, 0, s0, 0) }, 'cubic-bezier(.45,0,.2,1)'],
      [R + 1500, { transform: T(hx, hy, sBig, 1260) }],
      [R + 2300, { transform: T(hx, hy, sBig, 1260) }, 'cubic-bezier(.5,0,.8,.45)'],
      [R + 2850, { transform: T(bx - ax, by - ay, 0.97, 1260) }, 'cubic-bezier(.2,.8,.4,1)'],
      [R + 3010, { transform: T(bx - ax, by - ay, 1, 1260) }],
    ]);
    track(pimg, [[R + 3000, { opacity: 0 }], [R + 3010, { opacity: 1 }]]);
    track(card, [[R + 1300, off, EASE], [R + 2350, on], [R + 2850, on, 'ease-out'], [R + 2960, { transform: 'scale(.965)', opacity: 1 }, 'cubic-bezier(.3,1.6,.5,1)'],
      [R + 3400, on], [R + 8700, on, IN], [R + 9600, down]]);
    track(stageEl.querySelector('.rs-out'), [[R + 3500, { opacity: 0, transform: 'scale(1.7)' }, 'cubic-bezier(.2,1.3,.4,1)'], [R + 4000, { opacity: 1, transform: 'none' }]]);
    // 4. Kortet vänds och visar rollen.
    track(inner, [[R + 5300, { transform: 'rotateY(0deg)' }, 'cubic-bezier(.3,1.2,.4,1)'], [R + 6500, { transform: 'rotateY(180deg)' }]]);
    track(after_, [[R + 6500, { opacity: 0, transform: 'translateY(12px)' }, EASE], [R + 7300, { opacity: 1, transform: 'none' }],
      [R + 8700, { opacity: 1, transform: 'none' }, IN], [R + 9200, { opacity: 0, transform: 'translateY(10px)' }]]);
    W = R + 9500;
    cue(R + 600, () => { sound.reveal(); vibrate(30); });
    cue(R + 2850, () => { sound.flip(); vibrate(25); });
    cue(R + 3500, () => { sound.seal(); vibrate([40, 50, 90]); });
    cue(R + 5300, () => sound.flip());
    cue(R + 6000, () => { if (g.cfg.confirmEjects && ejectWhat(g, r).imp) sound.go(); else sound.reveal(); });
  } else {
    track(card, [[R + 1500, off, EASE], [R + 2550, on], [R + 5600, on, IN], [R + 6500, down]]);
    W = R + 6400;
    cue(R + 300, () => sound.reveal());
  }

  // 5. Väggen med allas bilder. Den utröstades bild krossas och blir grå.
  stageEl.querySelectorAll('.rs-w').forEach((w, k) => {
    track(w, [[W + k * 55, { opacity: 0, transform: 'translateY(16px) scale(.85)' }, EASE], [W + k * 55 + 700, { opacity: 1, transform: 'none' }]]);
  });
  let N = W + 1500;
  const ejW = stageEl.querySelector('.rs-w.ej');
  if (ejW) {
    const S = W + 1700;
    const wav = ejW.querySelector('.rs-wav');
    track(wav, [[S - 460, { transform: 'none' }], [S - 370, { transform: 'translateX(-3px) rotate(-4deg)' }], [S - 280, { transform: 'translateX(3px) rotate(4deg)' }],
      [S - 190, { transform: 'translateX(-2px) rotate(-2deg)' }], [S - 100, { transform: 'translateX(1px) rotate(1deg)' }], [S, { transform: 'none' }]]);
    track(ejW.querySelector('.rs-wav > .av'), [[S, { opacity: 0 }], [S + 10, { opacity: 0.45 }]]);
    track(ejW.querySelector('span'), [[S, { opacity: 1 }], [S + 700, { opacity: 0.45 }]]);
    track(ejW.querySelector('.rs-flash'), [[S - 10, { opacity: 0, transform: 'scale(.7)' }], [S, { opacity: 0.9, transform: 'scale(.7)' }, EASE], [S + 650, { opacity: 0, transform: 'scale(1.9)' }]]);
    const rnd = seeded('fly' + ej);
    ejW.querySelectorAll('.rs-sh').forEach(sh => {
      const a = +sh.dataset.a, dist = 38 + rnd() * 34, rot = (rnd() - 0.5) * 160;
      const dx = Math.cos(a) * dist, dy = Math.sin(a) * dist;
      track(sh, [[S, { transform: 'none', opacity: 1 }, 'cubic-bezier(.12,.8,.3,1)'],
        [S + 380, { transform: `translate(${(dx * 0.75).toFixed(1)}px,${(dy * 0.75).toFixed(1)}px) rotate(${(rot * 0.6).toFixed(0)}deg)`, opacity: 1 }, 'ease-in'],
        [S + 1150, { transform: `translate(${dx.toFixed(1)}px,${(dy + 34).toFixed(1)}px) rotate(${rot.toFixed(0)}deg) scale(.7)`, opacity: 0 }]]);
    });
    cue(S, () => { sound.shatter(); vibrate([20, 30, 70]); });
    N = S + 1300;
  }
  // 6. Nedräkningen till nästa runda.
  track(stageEl.querySelector('.rs-next'), [[N, { opacity: 0, transform: 'translateY(16px)', visibility: 'hidden' }], [N + 10, { opacity: 0, transform: 'translateY(16px)', visibility: 'visible' }, EASE],
    [N + 900, { opacity: 1, transform: 'none', visibility: 'visible' }]]);
  cue(N, () => sound.go());
}
stageEl.addEventListener('click', e => {
  if (!e.target.closest('#r-skip')) return;
  const g = state.game;
  if (g && g.phase === 'result') emit('advance', { gid: g.id, phase: 'result', round: g.round });
});
/** Siffrorna på staplarna räknas upp i takt med att de växer. */
function tickBars() {
  for (const b of stage.bars) {
    const v = Math.round(b.n * Math.min(1, b.bar.offsetHeight / b.h));
    if (b.shown === v) continue;
    if (b.shown != null && v > b.shown) sound.card();
    b.shown = v;
    b.num.textContent = v;
  }
}

/* ---------- slut ---------- */
function renderEnded(g) {
  const sig = 'e' + g.id;
  if (ui.sigs.ended === sig) return;
  ui.sigs.ended = sig;
  const myTeam = roleOf(g, me()).team;
  const you = myTeam === 'neutral' ? '' : `<div class="you">${myTeam === g.winner ? 'Du vann' : 'Du förlorade'}</div>`;
  $('#e-banner').className = 'win-banner ' + g.winner;
  $('#e-banner').innerHTML = `<div class="caps k anim" style="--d:0">Spelet är avgjort</div>${ORN}<div class="w anim" style="--d:2">${g.winner === 'crew' ? 'Besättningen vinner' : 'Impostors vinner'}</div><div class="r anim" style="--d:3">${esc(g.winReason)}</div><div class="anim" style="--d:4">${you}</div>`;
  const status = p => {
    const d = g.deaths.find(x => x.pid === p);
    if (!d) return 'Överlevde';
    return { kill: 'Mördad', shot: 'Skjuten', misfire: 'Sköt fel', eject: 'Utröstad' }[d.how] + `, runda ${roman(d.round)}`;
  };
  const order = [...g.pids].sort((a, b) => (roleOf(g, a).team === 'impostor' ? -1 : 0) - (roleOf(g, b).team === 'impostor' ? -1 : 0));
  $('#e-list').innerHTML = order.map((p, i) => {
    const r = roleOf(g, p);
    return `<div class="frow ${g.alive[p] ? '' : 'dead'}" style="--rc:${safeColor(r.color)};--i:${i}">${avatar(p, 'sm')}<div class="info"><b>${esc(pname(p))}</b><span>${esc(r.name)}</span></div><div class="st">${status(p)}</div></div>`;
  }).join('');
}
$('#e-lobby').addEventListener('click', () => {
  const g = state.game;
  if (g) emit('reset', { gid: g.id });
});

/* ---------- effekter ---------- */
function phaseEffects(g) {
  const key = g ? `${g.id}:${g.phase}:${g.round}` : 'lobby';
  if (key === ui.lastPhaseKey) return;
  const first = ui.lastPhaseKey === null;
  ui.lastPhaseKey = key;
  ui.voteArm = null;
  ui.killArm = null;
  if (first || !g) return;
  switch (g.phase) {
    case 'roles': sound.deal(); vibrate(60); break;
    case 'mingle': sound.go(); vibrate(200); break;
    case 'gather': sound.alarm(); vibrate([400, 150, 400, 150, 400, 150, 400]); break;
    case 'discuss': sound.go(); vibrate(150); break;
    case 'vote': sound.deal(); vibrate(80); break;
    case 'votecards': sound.flip(); vibrate(40); break;
    case 'ended': sound.end(); vibrate([200, 100, 200]); break;
  }
}

function checkDeath(g) {
  if (g.alive[me()]) return;
  const k = 'impost:dead:' + g.id;
  if (store.get(k)) return;
  store.set(k, 1);
  const d = g.deaths.find(x => x.pid === me());
  if (!d || d.how === 'eject') return;
  if (now() - d.t > 10 * 60 * 1000) return;
  $('#death-sub').textContent = d.how === 'misfire'
    ? `${pname(d.by)} var inte impostor. Sätt dig ner där du står.`
    : d.how === 'shot' ? 'Sheriffen fick dig. Sätt dig ner där du står.'
      : 'Sätt dig ner där du står. Inget prat.';
  showOverlay($('#o-death'));
  $('#death-ok').hidden = true;
  setTimeout(() => { $('#death-ok').hidden = false; }, 3500);
  sound.death();
  vibrate([600, 200, 600, 200, 900]);
}
$('#death-ok').addEventListener('click', () => hideOverlay($('#o-death')));

/* ---------- nätverksstatus & meny ---------- */
function renderNet() {
  const el = $('#net');
  if (!session || ui.profileFor || ui.joining || ui.creating) { el.hidden = true; return; }
  el.hidden = false;
  const want = wantedPids();
  const open = [...want].filter(reachable).length;
  const st = !linkUp() ? 'offline' : open >= want.size ? 'online' : 'partial';
  el.className = 'net ' + st;
  $('#net-txt').textContent = st === 'offline' ? 'offline' : `${open}/${want.size}`;
}

/* ---------- anslutningstest ---------- */
function openDiag() {
  const live = () => {
    const rows = [];
    if (net) rows.push(['Signalserver (P2P)', net.serverUp ? 'ok' : 'bad', net.serverUp ? 'ansluten' : 'inte ansluten']);
    if (relay) for (const b of relay.status()) rows.push([`Relä ${b.name}`, b.state === 'up' ? 'ok' : b.state === 'down' ? 'bad' : 'run', b.state === 'up' ? 'ansluten' : b.state === 'down' ? (b.error || 'nere') : 'ansluter…']);
    return rows;
  };
  const rowHTML = ([l, st, t, sub]) => `<div class="diag-row ${st}"><span class="dot"></span><span class="lbl">${esc(l)}${sub ? `<small>${esc(sub)}</small>` : ''}</span><span class="val">${esc(t)}</span></div>`;
  openModal(`
    <h3>Anslutningstest</h3>
    <p class="muted" style="margin:0">Testar varje väg för sig – tar upp till 15 sekunder.</p>
    <div class="diag" id="dg-rows"></div>
    <p class="diag-verdict" id="dg-verdict"></p>
    ${session ? `<div><div class="caps muted" style="font-size:11px;margin:4px 0 8px">I spelet just nu</div><div class="diag" id="dg-live">${live().map(rowHTML).join('')}</div></div>` : ''}
    <button class="btn ghost" id="dg-x">Stäng</button>
  `, box => {
    $('#dg-x', box).addEventListener('click', closeModal);
    runDiagnostics(rows => {
      const el = $('#dg-rows', box);
      if (!el || !el.isConnected) return;
      el.innerHTML = rows.map(r => rowHTML([r.label, r.state, r.state === 'run' ? 'testar…' : r.text, r.sub])).join('');
    }).then(rows => {
      const el = $('#dg-verdict', box);
      if (!el || !el.isConnected) return;
      const v = verdict(rows);
      el.textContent = v.text;
      el.classList.add(v.good ? 'good' : 'bad');
      console.info('Impost diag', JSON.stringify(rows.map(r => [r.label, r.state, r.text])));
    });
  });
}

$('#net').addEventListener('click', () => {
  const g = state.game;
  const want = [...wantedPids()];
  openModal(`
    <h3>Sällskapet</h3>
    <div class="menu-info">${avatar(me(), 'sm')}<div><b>${esc(session.name)}</b><span>Kod ${esc(session.code)}${isHost() ? ' · du är värd' : ''}</span></div></div>
    <div><div class="caps muted" style="font-size:11px;margin-bottom:8px">Anslutningar</div>
      <div class="peer-list">${want.map(p => `<span class="${reachable(p) ? 'on' : ''}" title="${p2pTo(p) ? 'direkt' : reachable(p) ? 'via relä' : 'ej nåbar'}">${esc(pname(p))}${reachable(p) ? `<small>${p2pTo(p) ? 'direkt' : 'relä'}</small>` : ''}</span>`).join('') || '<span>Inga andra gäster än</span>'}</div>
      <p class="hint" style="text-align:left;margin-top:10px">Timern går ändå – appen återansluter av sig själv.</p></div>
    <button class="btn" id="mn-diag">Testa anslutningen</button>
    ${isHost() && g ? '<button class="btn" id="mn-abort">Avbryt omgången</button>' : ''}
    ${isHost() ? '<button class="btn danger" id="mn-close">Avsluta för alla</button>' : '<button class="btn danger" id="mn-leave">Lämna spelet</button>'}
    <button class="btn ghost" id="mn-x">Stäng</button>
  `, box => {
    box.addEventListener('click', async e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.id === 'mn-x') closeModal();
      if (b.id === 'mn-diag') openDiag();
      if (b.id === 'mn-abort') { closeModal(); if (await confirmModal({ title: 'Avbryt omgången?', text: 'Alla skickas tillbaka till lobbyn.', ok: 'Avbryt omgången' })) { const g2 = state.game; if (g2) emit('reset', { gid: g2.id }); } }
      if (b.id === 'mn-close') { closeModal(); if (await confirmModal({ title: 'Avsluta spelet?', text: 'Spelet avslutas för alla gäster.', ok: 'Avsluta' })) leaveGame(true); }
      if (b.id === 'mn-leave') { closeModal(); if (await confirmModal({ title: 'Lämna spelet?', text: 'Du kan gå med igen med koden.', ok: 'Lämna' })) leaveGame(false); }
    });
  });
});

/* ---------- modal & toast ---------- */
/** Visa ett överlägg (avbryter en pågående stängning). */
function showOverlay(el) {
  clearTimeout(el._ct);
  el.classList.remove('closing');
  el.hidden = false;
}
/** Stäng med en kort uttoning i stället för att bara försvinna. */
function hideOverlay(el, after) {
  if (el.hidden || el.classList.contains('closing')) return;
  el.classList.add('closing');
  clearTimeout(el._ct);
  el._ct = setTimeout(() => {
    el.hidden = true;
    el.classList.remove('closing');
    if (after) after();
  }, 420);
}
function openModal(html, bind) {
  const box = $('#modal-box');
  const fresh = box.cloneNode(false);
  box.replaceWith(fresh);
  fresh.innerHTML = html;
  showOverlay($('#o-modal'));
  if (bind) bind(fresh);
}
function closeModal() {
  const box = $('#modal-box');
  hideOverlay($('#o-modal'), () => { if (box.isConnected) box.innerHTML = ''; });
  if (ui.modalResolve) { const r = ui.modalResolve; ui.modalResolve = null; r(false); }
}
$('#o-modal').addEventListener('click', e => { if (e.target.id === 'o-modal') closeModal(); });

function confirmModal({ title, text, ok = 'OK', cancel = 'Avbryt' }) {
  return new Promise(resolve => {
    openModal(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="actions"><button class="btn" data-a="0">${esc(cancel)}</button><button class="btn primary" data-a="1">${esc(ok)}</button></div>`, box => {
      ui.modalResolve = resolve;
      box.addEventListener('click', e => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        ui.modalResolve = null;
        hideOverlay($('#o-modal'));
        resolve(b.dataset.a === '1');
      });
    });
  });
}
function showMsgModal(title, text) {
  openModal(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="actions"><button class="btn primary" id="mm-ok">OK</button></div>`, box => {
    $('#mm-ok', box).addEventListener('click', closeModal);
  });
}

function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(t._h);
  t._h = setTimeout(() => {
    t.classList.add('out');
    t._h = setTimeout(() => { t.hidden = true; }, 400);
  }, 4000);
}

/* ============================== start & profil ============================== */
const codeField = $('#code-field');
function syncCodeBoxes() {
  const v = codeField.value;
  $$('#code-input .box').forEach((b, i) => {
    if (b.textContent !== (v[i] || '')) b.textContent = v[i] || '';
    b.classList.toggle('filled', !!v[i]);
    b.classList.toggle('cur', document.activeElement === codeField && i === Math.min(v.length, 3));
  });
  $('#btn-join').disabled = v.length !== 4;
}
codeField.addEventListener('input', () => {
  codeField.value = codeField.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  syncCodeBoxes();
});
codeField.addEventListener('focus', syncCodeBoxes);
codeField.addEventListener('blur', syncCodeBoxes);
codeField.addEventListener('keydown', e => { if (e.key === 'Enter' && codeField.value.length === 4) $('#btn-join').click(); });

$('#btn-host').addEventListener('click', () => openProfile('host'));
$('#btn-join').addEventListener('click', () => {
  if (codeField.value.length !== 4) return;
  ui.joinCode = codeField.value;
  openProfile('join');
});
$('#conn-cancel').addEventListener('click', () => {
  stopNet();
  session = null; ui.joining = null; ui.creating = null;
  refresh();
});
$('#btn-diag').addEventListener('click', openDiag);

let camStream = null;
function openProfile(mode) {
  ui.profileFor = mode;
  ui.photo = store.get('impost:photo');
  $('#prof-name').value = store.get('impost:name', '') || '';
  $('#prof-title').textContent = mode === 'host' ? 'Ditt porträtt' : `Gå med i ${ui.joinCode}`;
  $('#prof-go').textContent = mode === 'host' ? 'Skapa sällskapet' : 'Gå med';
  if (ui.photo) setPhoto(ui.photo); else startCam();
  refresh();
}
function closeProfile() {
  stopCam();
  ui.profileFor = null;
  refresh();
}
async function startCam() {
  stopCam();
  $('#cam-photo').hidden = true;
  $('#cam-video').hidden = false;
  $('#cam-shutter').hidden = false;
  $('#cam-retake').hidden = true;
  $('#cam-file').hidden = true;
  $('#cam-msg').textContent = 'Startar kameran…';
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('nocam');
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 900 } }, audio: false });
    if (!ui.profileFor) { stopCam(); return; }
    const v = $('#cam-video');
    v.srcObject = camStream;
    await v.play().catch(() => {});
    $('#cam-msg').textContent = '';
  } catch (e) {
    $('#cam-msg').textContent = 'Kameran gick inte att starta. Tillåt kameran eller välj en bild.';
    $('#cam-shutter').hidden = true;
    $('#cam-file').hidden = false;
  }
}
function stopCam() {
  if (camStream) camStream.getTracks().forEach(t => t.stop());
  camStream = null;
  const v = $('#cam-video');
  if (v) v.srcObject = null;
}
function portraitJpeg(src, w, h, mirror) {
  const W = 192, H = 240;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  let sw = w, sh = h;
  if (w / h > W / H) sw = h * W / H; else sh = w * H / W;
  if (mirror) { x.translate(W, 0); x.scale(-1, 1); }
  x.drawImage(src, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, W, H);
  return c.toDataURL('image/jpeg', 0.72);
}
function setPhoto(url) {
  ui.photo = url;
  stopCam();
  $('#cam-photo').src = url;
  $('#cam-photo').hidden = false;
  $('#cam-video').hidden = true;
  $('#cam-shutter').hidden = true;
  $('#cam-file').hidden = true;
  $('#cam-retake').hidden = false;
  $('#cam-msg').textContent = '';
}
$('#cam-shutter').addEventListener('click', () => {
  const v = $('#cam-video');
  if (!v.videoWidth) return;
  const url = portraitJpeg(v, v.videoWidth, v.videoHeight, true);
  $('#cam').classList.remove('flash');
  void $('#cam').offsetWidth;
  $('#cam').classList.add('flash');
  vibrate(20);
  sound.shutter();
  setPhoto(url);
});
$('#cam-retake').addEventListener('click', () => { ui.photo = null; startCam(); });
$('#cam-file input').addEventListener('change', e => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const img = new Image();
  img.onload = () => { setPhoto(portraitJpeg(img, img.naturalWidth, img.naturalHeight, false)); URL.revokeObjectURL(img.src); };
  img.src = URL.createObjectURL(f);
  e.target.value = '';
});
$('#prof-back').addEventListener('click', closeProfile);
$('#prof-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('#prof-name').blur(); });
$('#prof-go').addEventListener('click', () => {
  const name = $('#prof-name').value.trim().replace(/\s+/g, ' ');
  if (!name) { toast('Skriv ditt namn', true); $('#prof-name').focus(); return; }
  if (!ui.photo && camStream) { toast('Ta ett porträtt först – tryck på den röda knappen', true); return; }
  store.set('impost:name', name);
  if (ui.photo) store.set('impost:photo', ui.photo);
  try { navigator.geolocation && navigator.geolocation.getCurrentPosition(() => {}, () => {}, { enableHighAccuracy: true, timeout: 15000 }); } catch (e) { /* ignore */ }
  sound.unlock();
  keepAwake();
  const mode = ui.profileFor;
  const photo = ui.photo || undefined;
  stopCam();
  ui.profileFor = null;
  if (mode === 'host') startHost(name, photo); else startJoin(ui.joinCode, name, photo);
});

/* ============================== plats ============================== */
function manageGeo(g) {
  const need = !!(g && g.cfg.proximity && g.pids.includes(me()) && g.phase !== 'ended');
  if (need && geoWatch == null && navigator.geolocation) {
    geoWatch = navigator.geolocation.watchPosition(pos => {
      myLoc = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy, at: Date.now() };
      geoError = '';
    }, err => {
      geoError = err.code === 1 ? 'Platsåtkomst nekad – tillåt plats för sidan i webbläsaren.' : 'Hittar ingen position…';
    }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  } else if (!need && geoWatch != null) stopGeo();
}
function stopGeo() {
  if (geoWatch != null && navigator.geolocation) navigator.geolocation.clearWatch(geoWatch);
  geoWatch = null;
  myLoc = null;
}
let locTick = 0;
setInterval(() => {
  const g = state.game;
  if (!session || !g || g.phase !== 'mingle' || !g.cfg.proximity || !g.alive[me()] || !myLoc || Date.now() - myLoc.at > 30000) return;
  const msg = { t: 'loc', lat: myLoc.lat, lon: myLoc.lon, acc: Math.round(myLoc.acc) };
  const viaRelay = [];
  for (const pid of g.pids) {
    if (pid === me() || !g.alive[pid] || !canKill(g, pid)) continue;
    if (p2pTo(pid)) net.send(pid, msg); else viaRelay.push(pid);
  }
  // Via reläet: ett gemensamt meddelande, var 5:e sekund.
  if (relay && viaRelay.length && (++locTick % 2 === 0)) relay.send(msg, viaRelay);
}, 2500);

/* ============================== skärm & ljud ============================== */
let wakeLock = null;
async function keepAwake() {
  if (!session || wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) { wakeLock = null; }
}

const sound = (() => {
  let ctx = null;
  const unlock = () => {
    try {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume();
    } catch (e) { /* ignore */ }
  };
  const tone = (f, dur, { type = 'sine', vol = 0.15, at = 0, slide = null } = {}) => {
    if (!ctx || ctx.state !== 'running') return;
    const t0 = ctx.currentTime + at;
    const o = ctx.createOscillator();
    const gn = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, t0);
    if (slide) o.frequency.exponentialRampToValueAtTime(slide, t0 + dur);
    gn.gain.setValueAtTime(0.0001, t0);
    gn.gain.exponentialRampToValueAtTime(vol, t0 + 0.015);
    gn.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(gn).connect(ctx.destination);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  };
  const bell = (f, at = 0, vol = 0.12) => { tone(f, 2.2, { vol, at }); tone(f * 2.76, 1.2, { vol: vol * 0.35, at }); tone(f * 5.4, 0.6, { vol: vol * 0.15, at }); };
  return {
    unlock,
    alarm() { for (let i = 0; i < 4; i++) { bell(784, i * 0.55); bell(659, i * 0.55 + 0.27, 0.1); } },
    go() { bell(523, 0, 0.1); bell(784, 0.25, 0.1); },
    deal() { for (let i = 0; i < 4; i++) tone(1800, 0.05, { type: 'triangle', vol: 0.04, at: i * 0.09, slide: 900 }); },
    tick() { tone(1500, 0.04, { type: 'triangle', vol: 0.05 }); },
    card() { tone(1100, 0.03, { type: 'triangle', vol: 0.025, slide: 700 }); },
    shatter() {
      [3100, 2500, 3700, 2000, 2900].forEach((f, i) => tone(f, 0.09, { type: 'triangle', vol: 0.05, at: i * 0.035, slide: f * 0.6 }));
      tone(120, 0.35, { vol: 0.16, slide: 50 });
    },
    flip() { tone(500, 0.12, { type: 'triangle', vol: 0.05, slide: 900 }); },
    seal() { tone(180, 0.25, { vol: 0.2, slide: 90 }); bell(1046, 0.1, 0.06); },
    shutter() { tone(2400, 0.04, { type: 'square', vol: 0.03 }); tone(1600, 0.05, { type: 'square', vol: 0.03, at: 0.07 }); },
    kill() { tone(150, 0.5, { type: 'sawtooth', vol: 0.12, slide: 45 }); },
    death() { bell(220, 0, 0.18); bell(207, 0.6, 0.16); bell(196, 1.2, 0.14); },
    reveal() { bell(392, 0, 0.1); bell(311, 0.4, 0.1); },
    end() { [523, 659, 784, 1046].forEach((f, i) => bell(f, i * 0.22, 0.08)); },
  };
})();

document.addEventListener('pointerdown', () => { sound.unlock(); keepAwake(); }, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { keepAwake(); refresh(); }
});

/* ============================== timerloop ============================== */
const fillEl = $('#timerbg');
let lastTimeKey = '';
let lastSec = -1;
/** Siffror som rullar: den gamla faller ut nedåt, den nya faller in ovanifrån. */
function setTimerDigits(el, txt) {
  const chars = [...txt];
  if (el.dataset.len !== String(chars.length)) {
    el.dataset.len = chars.length;
    el.innerHTML = chars.map(c => (c === ':' ? '<span class="c">:</span>' : '<span class="d"><span class="v"></span></span>')).join('');
  }
  chars.forEach((c, i) => {
    if (c === ':') return;
    const box = el.children[i];
    const cur = box.querySelector('.v');
    if (cur.textContent === c) return;
    const n = document.createElement('span');
    n.className = 'v';
    n.textContent = c;
    for (const o of box.querySelectorAll('.out')) o.remove();
    if (cur.textContent !== '') {
      cur.className = 'out';
      cur.addEventListener('animationend', () => cur.remove(), { once: true });
      n.classList.add('in');
    } else cur.remove();
    box.appendChild(n);
  });
}
let lastFill = 0, refillTimer = null;
function setFill(f) {
  // Stort hopp uppåt (ny fas) => fyll på mjukt underifrån i stället för att blinka till.
  if (f - lastFill > 0.12) {
    fillEl.classList.add('refill');
    clearTimeout(refillTimer);
    refillTimer = setTimeout(() => fillEl.classList.remove('refill'), 1900);
  }
  lastFill = f;
  fillEl.style.setProperty('--f', f.toFixed(4));
}
function frame() {
  const g = state.game;
  const t = now();
  const sel = g && TIME_EL[g.phase];
  if (sel && ui.screen === PHASE_SCREEN[g.phase]) {
    const total = g.phaseEnd - g.phaseStart;
    const rem = Math.max(0, g.phaseEnd - t);
    const f = total > 0 && isFinite(total) ? Math.min(1, rem / total) : 0;
    if (TIMED.has(ui.screen)) setFill(f);
    if (g.phase === 'vote') $('#v-drain').style.setProperty('--f', f.toFixed(4));
    const txt = fmtTime(rem);
    const el = $(sel);
    const key = g.phase + txt;
    if (el && key !== lastTimeKey) {
      lastTimeKey = key;
      if (el.classList.contains('timer-time')) setTimerDigits(el, txt); else el.textContent = txt;
      const sec = Math.ceil(rem / 1000);
      if (sec !== lastSec && sec > 0 && sec <= 10 && (g.phase === 'mingle' || g.phase === 'vote')) sound.tick();
      lastSec = sec;
    }
    document.body.classList.toggle('urgent', TIMED.has(ui.screen) && rem > 0 && rem <= 10000);
  } else {
    document.body.classList.remove('urgent');
  }
  if (g && g.phase === 'result' && ui.screen === 'vote' && stage.bars.length) tickBars();
  if (g && g.phase === 'intro') {
    const c = $('#intro-count');
    const v = String(Math.max(1, Math.ceil((g.phaseEnd - t) / 1000)));
    if (c.dataset.v !== v) { c.dataset.v = v; c.innerHTML = `<span>${v}</span>`; }
  }
  requestAnimationFrame(frame);
}

/* ============================== uppstart ============================== */
(function boot() {
  const q = new URLSearchParams(location.search);
  const jc = (q.get('join') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (jc) {
    codeField.value = jc;
    q.delete('join');
    const rest = q.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : ''));
  }
  syncCodeBoxes();
  if (session && session.code && session.pid) {
    if (session.host) offset = 0;
    loadEvents();
    startNet();
  } else {
    session = null;
  }
  refresh();
  setInterval(() => {
    if (ui.joining && Date.now() - ui.joining.at > 35000) {
      failConnect(linkUp()
        ? `Hittade inget spel med koden ${ui.joining.code}. Kontrollera koden och att värden har appen öppen.`
        : 'Kunde inte nå någon server – varken signalservern eller reläerna svarar. Kontrollera internet eller prova att byta mellan wifi och mobildata.');
    } else if (ui.creating && ui.creating.at && Date.now() - ui.creating.at > 30000) {
      failConnect('Kunde inte nå någon server – varken signalservern eller reläerna svarar. Kontrollera internet eller prova att byta mellan wifi och mobildata.');
    }
    if (ui.creating || ui.joining) renderConnDiag();
    refresh();
  }, 250);
  requestAnimationFrame(frame);
  window.impost = { get state() { return state; }, get net() { return net; }, get relay() { return relay; }, get session() { return session; }, emit, now, reach: () => [...wantedPids()].filter(reachable).length, get car() { return car; }, get stage() { return stage; } };
})();
