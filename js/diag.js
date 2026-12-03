// Impost – anslutningstest. Kollar varje väg separat så att man ser exakt vad
// som strular på just den här mobilen/det här nätet.
/* global Peer */
import { ICE_SERVERS, serverOptions } from './net.js';
import { brokerList, probeBroker } from './relay.js';

const STUN = ICE_SERVERS.filter(s => [].concat(s.urls).every(u => u.startsWith('stun:')));
const TURN = ICE_SERVERS.filter(s => [].concat(s.urls).some(u => u.startsWith('turn:')));

function probePeerServer(timeout = 15000) {
  return new Promise(resolve => {
    if (typeof Peer === 'undefined') { resolve({ ok: false, error: 'PeerJS laddades inte' }); return; }
    const t0 = Date.now();
    let p, done = false;
    const finish = r => {
      if (done) return;
      done = true;
      clearTimeout(to);
      try { p && p.destroy(); } catch (e) { /* ignore */ }
      resolve(r);
    };
    const to = setTimeout(() => finish({ ok: false, error: 'tidsgräns (servern svarar inte)' }), timeout);
    try {
      p = new Peer('impost-diag-' + Math.random().toString(36).slice(2, 12), { debug: 0, ...serverOptions() });
    } catch (e) { finish({ ok: false, error: String(e && e.message || e) }); return; }
    p.on('open', () => finish({ ok: true, ms: Date.now() - t0 }));
    p.on('error', e => finish({ ok: false, error: (e && (e.type || e.message)) || 'fel' }));
  });
}

function probeIce(servers, want, relayOnly, timeout = 8000) {
  return new Promise(resolve => {
    if (typeof RTCPeerConnection === 'undefined') { resolve({ ok: false, error: 'WebRTC saknas' }); return; }
    const t0 = Date.now();
    let pc, done = false;
    const finish = r => {
      if (done) return;
      done = true;
      clearTimeout(to);
      try { pc && pc.close(); } catch (e) { /* ignore */ }
      resolve(r);
    };
    const to = setTimeout(() => finish({ ok: false, error: 'ingen kandidat (blockerat?)' }), timeout);
    try {
      pc = new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
      pc.createDataChannel('diag');
      pc.onicecandidate = ev => {
        const c = ev.candidate;
        if (!c) { finish({ ok: false, error: 'ingen kandidat' }); return; }
        const type = c.type || (/ typ (\w+)/.exec(c.candidate) || [])[1];
        if (type === want) finish({ ok: true, ms: Date.now() - t0 });
      };
      pc.createOffer().then(o => pc.setLocalDescription(o)).catch(e => finish({ ok: false, error: String(e && e.message || e) }));
    } catch (e) { finish({ ok: false, error: String(e && e.message || e) }); }
  });
}

/**
 * Kör alla test parallellt. onUpdate(rows) anropas när något ändras.
 * rows: [{id, label, sub, state: 'run'|'ok'|'bad', text}]
 */
export async function runDiagnostics(onUpdate) {
  const brokers = brokerList();
  const rows = [
    { id: 'peer', label: 'Signalserver', sub: 'PeerJS – för direktkoppling', state: 'run', text: '' },
    { id: 'stun', label: 'Direktkoppling', sub: 'STUN – mobil till mobil', state: 'run', text: '' },
    { id: 'turn', label: 'Reservväg för direktkoppling', sub: 'TURN – PeerJS', state: 'run', text: '' },
    ...brokers.map((b, i) => ({ id: 'b' + i, label: `Relä ${b.name}`, sub: 'MQTT – fallback', state: 'run', text: '' })),
  ];
  const set = (id, r, okText) => {
    const row = rows.find(x => x.id === id);
    row.state = r.ok ? 'ok' : 'bad';
    row.text = r.ok ? okText(r) : r.error || 'fel';
    onUpdate(rows);
  };
  onUpdate(rows);
  await Promise.all([
    probePeerServer().then(r => set('peer', r, x => `${x.ms} ms`)),
    probeIce(STUN, 'srflx', false).then(r => set('stun', r, x => `${x.ms} ms`)),
    probeIce(TURN, 'relay', true).then(r => set('turn', r, x => `${x.ms} ms`)),
    ...brokers.map((b, i) => probeBroker(b).then(r => set('b' + i, r, x => `${x.connectMs + x.rttMs} ms`))),
  ]);
  return rows;
}

/** Kort slutsats på svenska utifrån resultaten. */
export function verdict(rows) {
  const ok = id => rows.find(r => r.id === id)?.state === 'ok';
  const relays = rows.filter(r => r.id.startsWith('b'));
  const relayOk = relays.filter(r => r.state === 'ok').length;
  const direct = ok('peer') && (ok('stun') || ok('turn'));
  if (direct && relayOk) return { good: true, text: `Allt ser bra ut. Direktkoppling fungerar och ${relayOk} av ${relays.length} reläer svarar som reserv.` };
  if (relayOk) return { good: true, text: `Spelet fungerar via reläet (${relayOk} av ${relays.length} svarar).${!ok('peer') ? ' Signalservern för direktkoppling svarar inte just nu – det är den som brukar strula.' : ' Direktkoppling kan strula på det här nätet.'}` };
  if (direct) return { good: true, text: 'Direktkoppling fungerar, men inga reläer svarar. Det bör gå att spela, men utan reserv.' };
  return { good: false, text: 'Inget svarar. Kontrollera internet, stäng av VPN/annonsblockerare eller prova att byta mellan wifi och mobildata.' };
}
