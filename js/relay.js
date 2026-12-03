// Impost – relä-fallback via publika MQTT-mäklare (MQTT 3.1.1 över WebSocket).
//
// Körs parallellt med P2P-nätet (PeerJS/WebRTC). Om signalservern är seg eller
// mobilnätet stoppar WebRTC går meddelandena i stället via flera publika
// mäklare samtidigt – räcker att en av dem fungerar. Allt som skickas krypteras
// (AES-GCM) med en nyckel som härleds ur spelkoden, och ämnet (topic) är en hash
// av koden, så den som saknar koden ser bara brus.

const enc = new TextEncoder();
const dec = new TextDecoder();

// Samma lista som Trystero (0.27, nov 2026) använder – underhålls aktivt.
export const DEFAULT_BROKERS = [
  { name: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
  { name: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { name: 'Mosquitto', url: 'wss://test.mosquitto.org:8081/mqtt' },
  { name: 'shiftr.io', url: 'wss://public.cloud.shiftr.io', user: 'public', pass: 'public' },
];

const KEEPALIVE = 30;          // sekunder (till mäklaren)
const PING_EVERY = 12000;      // PINGREQ om vi varit tysta så länge
const DEAD_AFTER = 40000;      // inget mottaget på så länge => död socket
const CONNECT_TIMEOUT = 12000;
const PROBE_TIMEOUT = 5000;    // efter väckning: svar inom så lång tid
const HB_EVERY = 8000;         // närvarosignal till de andra spelarna
const PRESENT_FOR = 25000;     // hörd inom så lång tid => nåbar via reläet

/** Mäklarlista. ?relay=off stänger av, ?relay=ws://a,ws://b ersätter (för test). */
export function brokerList() {
  const r = new URLSearchParams(location.search).get('relay');
  if (r === 'off') return [];
  if (r) return r.split(',').filter(Boolean).map((url, i) => ({ name: `R${i + 1}`, url }));
  return DEFAULT_BROKERS;
}

/* ---------------------------- MQTT-paket ---------------------------- */
function cat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}
function mqStr(s) {
  const b = enc.encode(s);
  const o = new Uint8Array(2 + b.length);
  o[0] = b.length >> 8; o[1] = b.length & 255; o.set(b, 2);
  return o;
}
function pkt(type, ...parts) {
  const body = cat(parts.map(p => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
  const len = [];
  let n = body.length;
  do { let d = n % 128; n = Math.floor(n / 128); if (n) d |= 128; len.push(d); } while (n);
  return cat([Uint8Array.from([type, ...len]), body]);
}
function clientId() {
  const a = crypto.getRandomValues(new Uint8Array(16));
  const c = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return 'imp' + [...a].map(x => c[x % c.length]).join(''); // 19 tecken, [a-z0-9]
}

/** En anslutning till en mäklare, med egen återanslutning. */
export class Broker {
  constructor({ name, url, user, pass }, { topic, onMessage, onState }) {
    Object.assign(this, { name, url, user, pass, topic, onMessage, onState });
    this.state = 'idle';      // idle | connecting | up | down
    this.error = '';
    this.ws = null;
    this.buf = null;
    this.delay = 1500;
    this.retryAt = 0;
    this.openedAt = 0;
    this.upAt = 0;
    this.lastRx = 0;
    this.lastTx = 0;
    this.probeAt = 0;
    this.stopped = false;
  }

  _set(s, err) {
    if (err !== undefined) this.error = err;
    if (this.state === s) return;
    this.state = s;
    this.onState && this.onState(this);
  }

  start() {
    if (this.stopped || this.ws) return;
    this._set('connecting');
    this.openedAt = Date.now();
    let ws;
    try {
      ws = new WebSocket(this.url, ['mqtt']);
    } catch (e) {
      this._closed(String(e && e.message || e));
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.buf = null;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const flags = 0x02 | (this.user ? 0x80 : 0) | (this.pass ? 0x40 : 0); // clean session
      this._send(pkt(0x10, mqStr('MQTT'), [4, flags, KEEPALIVE >> 8, KEEPALIVE & 255], mqStr(clientId()),
        this.user ? mqStr(this.user) : [], this.pass ? mqStr(this.pass) : []));
    };
    ws.onmessage = ev => {
      if (this.ws !== ws || typeof ev.data === 'string') return;
      this.lastRx = Date.now();
      this._bytes(new Uint8Array(ev.data));
    };
    ws.onerror = () => { /* onclose följer */ };
    ws.onclose = ev => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._closed(this.state === 'up' ? 'tappade anslutningen' : `stängd (${ev.code || '?'})`);
    };
  }

  _closed(reason) {
    this.ws = null;
    this.buf = null;
    if (this.stopped) return;
    this.retryAt = Date.now() + this.delay * (0.8 + Math.random() * 0.4);
    this.delay = Math.min(this.delay * 1.7, 30000);
    this._set('down', reason);
  }

  _kill(reason) {
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
    this._closed(reason);
  }

  tick() {
    if (this.stopped) return;
    const now = Date.now();
    if (!this.ws) { if (now >= this.retryAt) this.start(); return; }
    if (this.state === 'connecting' && now - this.openedAt > CONNECT_TIMEOUT) { this._kill('tidsgräns'); return; }
    if (this.state !== 'up') return;
    if (now - this.lastRx > DEAD_AFTER) { this._kill('svarar inte'); return; }
    if (this.probeAt && this.lastRx < this.probeAt && now - this.probeAt > PROBE_TIMEOUT) { this._kill('svarar inte efter väckning'); return; }
    if (now - this.lastTx > PING_EVERY) this._send(Uint8Array.of(0xC0, 0));
  }

  /** Mobilen vaknade: kolla att socketen lever, annars återanslut direkt. */
  wake() {
    if (this.stopped) return;
    if (!this.ws) { this.delay = 1500; this.retryAt = 0; this.start(); return; }
    if (this.state === 'up') { this.probeAt = Date.now(); this._send(Uint8Array.of(0xC0, 0)); }
  }

  stop() {
    this.stopped = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { if (ws.readyState === 1) ws.send(Uint8Array.of(0xE0, 0)); } catch (e) { /* ignore */ }
      try { ws.close(); } catch (e) { /* ignore */ }
    }
    this.state = 'idle';
  }

  _send(u8) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(u8); this.lastTx = Date.now(); return true; } catch (e) { return false; }
  }

  publish(payload) {
    if (this.state !== 'up') return false;
    return this._send(pkt(0x30, mqStr(this.topic), payload));
  }

  _bytes(u8) {
    let b = this.buf && this.buf.length ? cat([this.buf, u8]) : u8;
    for (;;) {
      if (b.length < 2) break;
      let len = 0, mul = 1, i = 1, d;
      do {
        if (i >= b.length) { this.buf = b; return; }
        if (i > 4) { this._kill('trasigt paket'); return; }
        d = b[i++];
        len += (d & 127) * mul;
        mul *= 128;
      } while (d & 128);
      if (b.length < i + len) break;
      const type = b[0];
      const body = b.subarray(i, i + len);
      b = b.subarray(i + len);
      this._packet(type, body);
      if (!this.ws) return;
    }
    this.buf = b.length ? b.slice() : null;
  }

  _packet(type, body) {
    switch (type >> 4) {
      case 2: // CONNACK
        if (body[1] !== 0) { this.delay = Math.max(this.delay, 15000); this._kill(`nekad (kod ${body[1]})`); return; }
        this._send(pkt(0x82, [0, 1], mqStr(this.topic), [0]));
        break;
      case 9: // SUBACK
        if (body[2] === 0x80) { this.delay = Math.max(this.delay, 15000); this._kill('prenumeration nekad'); return; }
        this.delay = 1500;
        this.upAt = Date.now();
        this._set('up', '');
        break;
      case 3: { // PUBLISH
        if (body.length < 2) return;
        const qos = (type >> 1) & 3;
        let off = 2 + ((body[0] << 8) | body[1]);
        if (qos) {
          if (qos === 1) this._send(Uint8Array.of(0x40, 2, body[off], body[off + 1]));
          off += 2;
        }
        if (off <= body.length) this.onMessage && this.onMessage(body.slice(off), this);
        break;
      }
      default: break; // PINGRESP m.m.
    }
  }
}

/* ---------------------------- kryptering ---------------------------- */
async function sha256(s) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}
const hex = u8 => [...u8].map(x => x.toString(16).padStart(2, '0')).join('');

export async function roomKeys(code) {
  if (!globalThis.crypto || !crypto.subtle) throw new Error('Kräver https (krypto saknas)');
  const c = String(code).toUpperCase();
  const topic = 'impost/v1/' + hex((await sha256('impost-relay-topic-v1:' + c)).slice(0, 16));
  const key = await crypto.subtle.importKey('raw', await sha256('impost-relay-key-v1:' + c), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { topic, key };
}

/* ---------------------------- reläet ---------------------------- */
export class Relay {
  constructor({ code, pid, brokers, onData, onPeer, onStatus }) {
    this.pid = pid;
    this.cb = { onData, onPeer, onStatus };
    this.list = brokers || brokerList();
    this.brokers = [];
    this.inst = clientId().slice(3, 11);
    this.seq = 0;
    this.seen = new Map();     // pid -> senast hörd
    this.dedupe = new Map();   // samma meddelande kommer från flera mäklare
    this.queue = Promise.resolve();
    this.key = null;
    this.error = '';
    this.lastHb = 0;
    this.destroyed = false;
    roomKeys(code).then(({ topic, key }) => {
      if (this.destroyed) return;
      this.key = key;
      this.topic = topic;
      this.brokers = this.list.map(b => new Broker(b, {
        topic,
        onMessage: m => this._rx(m),
        onState: br => this._state(br),
      }));
      for (const b of this.brokers) b.start();
    }).catch(e => {
      this.error = String(e && e.message || e);
      this.cb.onStatus && this.cb.onStatus(null);
    });
    this._timer = setInterval(() => this._tick(), 1000);
    this._onWake = () => { if (document.visibilityState === 'visible') this.wake(); };
    document.addEventListener('visibilitychange', this._onWake);
    window.addEventListener('online', this._onWake);
    window.addEventListener('pageshow', this._onWake);
  }

  get total() { return this.list.length; }
  get upCount() { return this.brokers.filter(b => b.state === 'up').length; }
  hasPeer(pid) { const t = this.seen.get(pid); return !!t && Date.now() - t < PRESENT_FOR; }
  status() { return this.brokers.map(b => ({ name: b.name, state: b.state, error: b.error })); }

  /** Skicka till alla (to utelämnat) eller till en/flera pid. */
  send(m, to) {
    if (this.destroyed || !this.key) return false;
    const env = { f: this.pid, n: this.inst, i: ++this.seq, m };
    if (to != null) env.to = to;
    const data = enc.encode(JSON.stringify(env));
    const up = this.upCount > 0;
    this.queue = this.queue.then(async () => {
      if (this.destroyed) return;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, data));
      const payload = cat([iv, ct]);
      for (const b of this.brokers) b.publish(payload);
    }).catch(() => { /* ignore */ });
    return up;
  }

  async _rx(bytes) {
    if (this.destroyed || !this.key || bytes.length < 30) return;
    let env;
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, this.key, bytes.subarray(12));
      env = JSON.parse(dec.decode(pt));
    } catch (e) { return; } // annat spel/brus
    if (this.destroyed || !env || typeof env.f !== 'string' || env.f.length > 16 || env.f === this.pid) return;
    const k = `${env.f}|${env.n}|${env.i}`;
    if (this.dedupe.has(k)) return;
    this.dedupe.set(k, 1);
    if (this.dedupe.size > 5000) {
      let c = 0;
      for (const key of this.dedupe.keys()) { this.dedupe.delete(key); if (++c >= 1500) break; }
    }
    const isNew = !this.hasPeer(env.f);
    this.seen.set(env.f, Date.now());
    if (isNew) this.cb.onPeer && this.cb.onPeer(env.f);
    const m = env.m;
    if (!m || typeof m !== 'object' || m.t === 'hb') return;
    if (env.to != null && !(Array.isArray(env.to) ? env.to : [env.to]).includes(this.pid)) return;
    this.cb.onData && this.cb.onData(env.f, m);
  }

  _state(b) {
    if (b.state === 'up') this.lastHb = 0; // säg hej direkt
    this.cb.onStatus && this.cb.onStatus(b);
  }

  _tick() {
    if (this.destroyed) return;
    for (const b of this.brokers) b.tick();
    const now = Date.now();
    if (this.upCount && now - this.lastHb > HB_EVERY) {
      this.lastHb = now;
      this.send({ t: 'hb' });
    }
  }

  wake() {
    if (this.destroyed) return;
    for (const b of this.brokers) b.wake();
    this.lastHb = 0;
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this._timer);
    document.removeEventListener('visibilitychange', this._onWake);
    window.removeEventListener('online', this._onWake);
    window.removeEventListener('pageshow', this._onWake);
    for (const b of this.brokers) b.stop();
  }
}

/** Diagnos: anslut till en mäklare, skicka ett meddelande och vänta på ekot. */
export function probeBroker(def, timeout = 12000) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const token = clientId();
    const topic = 'impost/diag/' + token;
    let done = false, upAt = 0;
    const finish = r => {
      if (done) return;
      done = true;
      clearInterval(tk); clearTimeout(to);
      b.stop();
      resolve(r);
    };
    const b = new Broker(def, {
      topic,
      onState: br => {
        if (br.state === 'up') { upAt = Date.now(); br.publish(enc.encode(token)); }
        else if (br.state === 'down') finish({ ok: false, error: br.error || 'fel' });
      },
      onMessage: m => {
        if (dec.decode(m) === token) finish({ ok: true, connectMs: upAt - t0, rttMs: Date.now() - upAt });
      },
    });
    const tk = setInterval(() => b.tick(), 500);
    const to = setTimeout(() => finish({ ok: false, error: upAt ? 'inget eko' : 'tidsgräns' }), timeout);
    b.start();
  });
}
