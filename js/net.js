// Impost – P2P-nätverk (PeerJS / WebRTC).
// Alla spelare kopplar upp sig mot alla (mesh). Händelser skickas vidare
// (gossip) så att loggen sprids även om någon – t.ex. hosten – är offline.
/* global Peer */

const PREFIX = 'impost-v1-';
const CHUNK = 5000;           // tecken per del (JSON-kanalen klarar ~16 kB)
const HB_EVERY = 4000;        // heartbeat
const DEAD_AFTER = 16000;     // ingen data på så länge => död koppling
const PENDING_TIMEOUT = 12000;

export function peerIdFor(code, pid) {
  return `${PREFIX}${code}-${pid}`.toLowerCase();
}

function pidFromPeerId(code, id) {
  const pre = peerIdFor(code, '');
  return id && id.toLowerCase().startsWith(pre) ? id.slice(pre.length) : null;
}

// Fler STUN-servrar än PeerJS standard (bara en från Google) + PeerJS egna TURN.
export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
];

export function serverOptions() {
  const q = new URLSearchParams(location.search);
  const ps = q.get('ps'); // t.ex. ?ps=localhost:9000 för egen PeerJS-server
  if (!ps) return {};
  const [host, port] = ps.split(':');
  return { host, port: Number(port || 443), path: q.get('pspath') || '/', secure: location.protocol === 'https:' && host !== 'localhost' };
}

export class Net {
  constructor({ code, pid, onOpen, onData, onPeerOpen, onPeerClose, onStatus, onError }) {
    this.code = code;
    this.pid = pid;
    this.cb = { onOpen, onData, onPeerOpen, onPeerClose, onStatus, onError };
    this.peer = null;
    this.conns = new Map();    // pid -> rec
    this.pending = new Map();  // pid -> {conn, at}
    this.backoff = new Map();  // pid -> {next, delay}
    this.wanted = new Set();
    this.status = 'connecting';
    this.lastPeerAttempt = 0;
    this.peerRetryDelay = 2000;
    this.destroyed = false;
    this.msgSeq = 0;
    this._timer = setInterval(() => this._tick(), 2000);
    this._onWake = () => { if (document.visibilityState === 'visible') this.wake(); };
    document.addEventListener('visibilitychange', this._onWake);
    window.addEventListener('online', this._onWake);
    window.addEventListener('pageshow', this._onWake);
    this._createPeer();
  }

  get openCount() { return [...this.conns.values()].filter(r => r.conn.open).length; }
  get openPids() { return [...this.conns.values()].filter(r => r.conn.open).map(r => r.pid); }
  get serverUp() { return !!(this.peer && this.peer.open && !this.peer.disconnected); }
  isConnected(pid) { return this.conns.get(pid)?.conn.open; }

  setWanted(pids) {
    this.wanted = new Set([...pids].filter(p => p !== this.pid));
  }

  /** Mobilen vaknade: försök igen direkt. */
  wake() {
    if (this.destroyed) return;
    this.backoff.clear();
    this.peerRetryDelay = 2000;
    this.lastPeerAttempt = 0;
    // Kopplingar som legat tysta under sömnen är troligen döda.
    const now = Date.now();
    for (const [pid, r] of this.conns) {
      if (now - r.lastRx > DEAD_AFTER) this._drop(pid, r.conn);
    }
    this._tick();
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this._timer);
    document.removeEventListener('visibilitychange', this._onWake);
    window.removeEventListener('online', this._onWake);
    window.removeEventListener('pageshow', this._onWake);
    try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
  }

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.cb.onStatus && this.cb.onStatus(s);
  }

  _createPeer() {
    if (this.destroyed) return;
    this.lastPeerAttempt = Date.now();
    if (this.peer) { try { this.peer.destroy(); } catch (e) { /* ignore */ } }
    this._setStatus('connecting');
    let p;
    try {
      p = new Peer(peerIdFor(this.code, this.pid), { debug: 1, config: { iceServers: ICE_SERVERS, sdpSemantics: 'unified-plan' }, ...serverOptions() });
    } catch (e) {
      this.cb.onError && this.cb.onError({ type: 'fatal', message: String(e) });
      return;
    }
    this.peer = p;
    p.on('open', () => {
      if (this.peer !== p) return;
      this.peerRetryDelay = 2000;
      this._setStatus('online');
      this.cb.onOpen && this.cb.onOpen();
      this._tick();
    });
    p.on('connection', conn => this._setup(conn, false, conn.metadata && conn.metadata.pid));
    p.on('disconnected', () => {
      if (this.peer !== p) return;
      this._setStatus('offline');
    });
    p.on('close', () => { if (this.peer === p) this._setStatus('offline'); });
    p.on('error', err => this._onPeerError(err, p));
  }

  _onPeerError(err, p) {
    if (this.peer !== p) return;
    const type = err && err.type;
    if (type === 'peer-unavailable') {
      const m = /peer\s+(\S+)/i.exec(err.message || '');
      const pid = m ? pidFromPeerId(this.code, m[1]) : null;
      if (pid) {
        const pd = this.pending.get(pid);
        if (pd) { try { pd.conn.close(); } catch (e) { /* ignore */ } this.pending.delete(pid); }
        this._bump(pid);
      }
      this.cb.onError && this.cb.onError({ type, pid });
      return;
    }
    if (type === 'unavailable-id') {
      // ID:t hålls fortfarande av vår gamla (sovande) session på servern – försök igen strax.
      this._setStatus('offline');
      this.peerRetryDelay = Math.min(this.peerRetryDelay * 1.5, 8000);
      this.cb.onError && this.cb.onError({ type });
      return;
    }
    if (type === 'browser-incompatible') {
      this.cb.onError && this.cb.onError({ type: 'fatal', message: 'Webbläsaren saknar stöd för WebRTC.' });
      return;
    }
    // network, server-error, socket-error, socket-closed, disconnected ...
    this._setStatus('offline');
    this.peerRetryDelay = Math.min(this.peerRetryDelay * 1.5, 10000);
  }

  _ensurePeer() {
    const p = this.peer;
    const now = Date.now();
    if (p && p.open && !p.disconnected) return true;
    if (now - this.lastPeerAttempt < this.peerRetryDelay) return false;
    this.lastPeerAttempt = now;
    if (!p || p.destroyed) { this._createPeer(); return false; }
    if (p.disconnected) {
      try { p.reconnect(); } catch (e) { this._createPeer(); }
    }
    return false;
  }

  _bump(pid) {
    const b = this.backoff.get(pid) || { delay: 2500 };
    b.delay = Math.min(b.delay * 1.6, 20000);
    b.next = Date.now() + b.delay;
    this.backoff.set(pid, b);
  }

  _tick() {
    if (this.destroyed) return;
    const ok = this._ensurePeer();
    const now = Date.now();
    for (const [pid, r] of this.conns) {
      if (!r.conn.open || now - r.lastRx > DEAD_AFTER) { this._drop(pid, r.conn); continue; }
      if (now - r.lastTx > HB_EVERY) this._raw(r, { t: 'hb' });
    }
    for (const [pid, pd] of this.pending) {
      if (now - pd.at > PENDING_TIMEOUT) {
        try { pd.conn.close(); } catch (e) { /* ignore */ }
        this.pending.delete(pid);
        this._bump(pid);
      }
    }
    if (!ok) return;
    for (const pid of this.wanted) {
      if (this.conns.has(pid) || this.pending.has(pid)) continue;
      const b = this.backoff.get(pid);
      if (b && now < b.next) continue;
      this._connect(pid);
    }
  }

  _connect(pid) {
    let conn;
    try {
      conn = this.peer.connect(peerIdFor(this.code, pid), { serialization: 'json', reliable: true, metadata: { pid: this.pid } });
    } catch (e) { conn = null; }
    if (!conn) { this._bump(pid); return; }
    this.pending.set(pid, { conn, at: Date.now() });
    this._bump(pid); // nästa försök tidigast om en stund om detta misslyckas
    this._setup(conn, true, pid);
  }

  _setup(conn, outbound, pid) {
    if (!pid || pid === this.pid) { try { conn.close(); } catch (e) { /* ignore */ } return; }
    const rec = { conn, pid, outbound, openedAt: 0, lastRx: Date.now(), lastTx: 0, parts: new Map() };
    const initiator = r => (r.outbound ? this.pid : r.pid);
    conn.on('open', () => {
      if (this.pending.get(pid)?.conn === conn) this.pending.delete(pid);
      this.backoff.delete(pid);
      rec.openedAt = Date.now();
      rec.lastRx = Date.now();
      const ex = this.conns.get(pid);
      if (ex && ex.conn !== conn && ex.conn.open) {
        // Två kopplingar mellan samma par: välj en deterministiskt.
        let keepNew;
        if (rec.openedAt - ex.openedAt > 5000) keepNew = true;
        else if (initiator(rec) === initiator(ex)) keepNew = true;
        else keepNew = initiator(rec) < initiator(ex);
        if (!keepNew) { setTimeout(() => { try { conn.close(); } catch (e) { /* ignore */ } }, 1500); return; }
        const old = ex.conn;
        setTimeout(() => { try { old.close(); } catch (e) { /* ignore */ } }, 1500);
      }
      this.conns.set(pid, rec);
      this.cb.onPeerOpen && this.cb.onPeerOpen(pid);
    });
    conn.on('data', d => {
      rec.lastRx = Date.now();
      this._recv(rec, d);
    });
    const gone = () => {
      if (this.pending.get(pid)?.conn === conn) this.pending.delete(pid);
      if (this.conns.get(pid)?.conn === conn) {
        this.conns.delete(pid);
        this.cb.onPeerClose && this.cb.onPeerClose(pid);
      }
    };
    conn.on('close', gone);
    conn.on('error', gone);
    conn.on('iceStateChanged', s => { if (s === 'failed' || s === 'closed') { try { conn.close(); } catch (e) { /* ignore */ } gone(); } });
  }

  _drop(pid, conn) {
    try { conn.close(); } catch (e) { /* ignore */ }
    if (this.conns.get(pid)?.conn === conn) {
      this.conns.delete(pid);
      this.cb.onPeerClose && this.cb.onPeerClose(pid);
    }
  }

  _recv(rec, d) {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'hb') return;
    if (d.t === 'part') {
      let p = rec.parts.get(d.id);
      if (!p) { p = { n: d.n, got: 0, s: new Array(d.n) }; rec.parts.set(d.id, p); }
      if (p.s[d.k] == null) { p.s[d.k] = d.s; p.got++; }
      if (p.got === p.n) {
        rec.parts.delete(d.id);
        let msg;
        try { msg = JSON.parse(p.s.join('')); } catch (e) { return; }
        this.cb.onData && this.cb.onData(rec.pid, msg);
      }
      return;
    }
    this.cb.onData && this.cb.onData(rec.pid, d);
  }

  _raw(rec, msg) {
    try {
      rec.conn.send(msg);
      rec.lastTx = Date.now();
      return true;
    } catch (e) { return false; }
  }

  send(pid, msg) {
    const rec = this.conns.get(pid);
    if (!rec || !rec.conn.open) return false;
    const s = JSON.stringify(msg);
    if (s.length <= CHUNK) return this._raw(rec, msg);
    const id = `${this.pid}.${++this.msgSeq}.${Date.now() % 1e6}`;
    const n = Math.ceil(s.length / CHUNK);
    for (let k = 0; k < n; k++) {
      if (!this._raw(rec, { t: 'part', id, n, k, s: s.slice(k * CHUNK, (k + 1) * CHUNK) })) return false;
    }
    return true;
  }

  broadcast(msg, except) {
    for (const pid of this.conns.keys()) if (pid !== except) this.send(pid, msg);
  }
}
