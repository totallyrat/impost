// Impost – spelmotor.
// Hela spelet är en delad, append-only händelselogg. Varje enhet räknar fram
// exakt samma tillstånd ur loggen + aktuell tid. Därför fortsätter timers och
// fasbyten att fungera även när hosten (eller någon annan) är offline.

export const HOST = 'host';
export const INTRO_TIME = 8;   // s – "Runda I"-skärmen
export const RESULT_TIME = 34; // s – resultatkoreografi (~18 s) + nedräkning till nästa runda
export const GATHER_FALLBACK = 20; // s – därefter får vem som helst starta mötet (om värden är borta)
export const SETTLE_ALL_SEEN = 1500; // ms paus när alla låst sina kort
export const SETTLE_ALL_VOTED = 2500; // ms paus när alla röstat

export const DEFAULT_CONFIG = {
  impostors: 1,
  sheriffs: 0,
  customRoles: [],      // {id, name, desc, team, ability, count, color}
  roundTime: 300,       // mingel (s)
  discussTime: 120,     // diskussion på mötet (s)
  voteTime: 60,         // röstning (s)
  revealTime: 60,       // visa röstkort (s)
  killCooldown: 120,    // s mellan mord
  emergencyDelay: 120,  // nödmöte tidigast X s in i rundan
  emergencies: 1,       // nödmöten per spelare
  proximity: true,      // kräv GPS-närhet för att döda
  killRadius: 12,       // meter
  confirmEjects: true,  // visa om utröstad var impostor
  impostorsSeeEachOther: true,
};

export const TEAMS = {
  crew: { name: 'Besättningen', short: 'Besättning', color: '#2D4436' },
  impostor: { name: 'Impostors', short: 'Impostor', color: '#6E1F24' },
  neutral: { name: 'Neutral', short: 'Neutral', color: '#5E4560' },
};

export const ABILITIES = {
  none: 'Ingen (rollspel)',
  kill: 'Kan döda',
  sheriff: 'Sheriff-skott',
};

export const BASE_ROLES = {
  crew: {
    id: 'crew', name: 'Besättning', team: 'crew', ability: 'none', color: '#2D4436', icon: 'crew',
    desc: 'Håll dig vid liv. Lista ut vem som är impostor och rösta ut hen på mötena.',
  },
  impostor: {
    id: 'impostor', name: 'Impostor', team: 'impostor', ability: 'kill', color: '#6E1F24', icon: 'knife',
    desc: 'Döda besättningen en efter en utan att avslöjas. Smält in, ljug och överlev mötena.',
  },
  sheriff: {
    id: 'sheriff', name: 'Sheriff', team: 'crew', ability: 'sheriff', color: '#8C6D35', icon: 'star',
    desc: 'Du kan skjuta någon nära dig. Är hen impostor dör hen – annars dör du själv.',
  },
};

export function mergeConfig(c) {
  const out = { ...DEFAULT_CONFIG, ...(c || {}) };
  out.customRoles = Array.isArray(out.customRoles) ? out.customRoles : [];
  return out;
}

export function sortEvents(evs) {
  return evs.sort((a, b) => (a.t - b.t) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Bygg rolldefinitioner av config (bas + egna roller). */
export function buildRoleDefs(cfg) {
  const defs = { ...BASE_ROLES };
  for (const cr of cfg.customRoles) {
    const id = 'c_' + cr.id;
    defs[id] = {
      id, name: cr.name || 'Egen roll', desc: cr.desc || '', team: cr.team || 'crew',
      ability: cr.ability || 'none', color: cr.color || '#5E4560', icon: 'mask', custom: true,
    };
  }
  return defs;
}

/** Kontrollera att rollerna går ihop med antal spelare. Returnerar felmeddelande eller ''. */
export function validateSetup(nPlayers, cfg) {
  const defs = buildRoleDefs(cfg);
  let special = cfg.impostors + cfg.sheriffs;
  let impTeam = cfg.impostors;
  for (const cr of cfg.customRoles) {
    special += cr.count;
    if (defs['c_' + cr.id].team === 'impostor') impTeam += cr.count;
  }
  if (nPlayers < 3) return 'Minst 3 spelare behövs.';
  if (impTeam < 1) return 'Minst en impostor behövs.';
  if (special > nPlayers) return `För många roller (${special}) för ${nPlayers} spelare.`;
  if (impTeam >= nPlayers - impTeam) return 'För många impostors – de skulle vinna direkt.';
  return '';
}

function randInt(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}

export function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Hosten delar ut roller slumpmässigt. */
export function assignRoles(pids, cfg) {
  const roleDefs = buildRoleDefs(cfg);
  const slots = [];
  for (let i = 0; i < cfg.impostors; i++) slots.push('impostor');
  for (let i = 0; i < cfg.sheriffs; i++) slots.push('sheriff');
  for (const cr of cfg.customRoles) for (let i = 0; i < cr.count; i++) slots.push('c_' + cr.id);
  while (slots.length < pids.length) slots.push('crew');
  const order = shuffle([...pids]);
  const roles = {};
  order.forEach((p, i) => { roles[p] = slots[i]; });
  return { roles, roleDefs };
}

/**
 * Härled hela spelets tillstånd.
 * @param {Array} evs  sorterade händelser
 * @param {number} now synkad tid (ms)
 */
export function derive(evs, now) {
  const players = new Map();
  let config = mergeConfig();
  let start = null;
  let closed = false;
  const resets = new Set();

  for (const e of evs) {
    switch (e.type) {
      case 'join': {
        const prev = players.get(e.from);
        players.set(e.from, {
          pid: e.from, name: e.name, photo: e.photo,
          joinedAt: prev && !prev.left ? prev.joinedAt : e.t, left: false,
        });
        break;
      }
      case 'leave': {
        if (e.from !== HOST && e.from !== e.pid) break;
        const p = players.get(e.pid);
        if (p) { p.left = true; p.kicked = e.from === HOST && e.pid !== HOST; }
        break;
      }
      case 'config': if (e.from === HOST) config = mergeConfig(e.config); break;
      case 'start': if (e.from === HOST) start = e; break;
      case 'reset': if (e.from === HOST) resets.add(e.gid); break;
      case 'close': if (e.from === HOST) closed = true; break;
    }
  }

  const lobby = [...players.values()].filter(p => !p.left)
    .sort((a, b) => (a.pid === HOST ? -1 : b.pid === HOST ? 1 : a.joinedAt - b.joinedAt));

  const state = { players, lobby, config, closed, game: null, phase: 'lobby' };
  if (start && !resets.has(start.id)) {
    state.game = simulate(start, evs.filter(e => e.gid === start.id), now);
    state.phase = state.game.phase;
  }
  return state;
}

function simulate(S, evs, now) {
  const cfg = mergeConfig(S.config);
  const roles = S.roles;
  const roleDefs = S.roleDefs;
  const pids = S.pids;
  const g = {
    id: S.id, cfg, roles, roleDefs, pids, startedAt: S.t,
    alive: {}, deaths: [], seen: {},
    round: 0, phase: 'roles', phaseStart: S.t, phaseEnd: Infinity,
    roundStart: 0, lastKill: {}, emergUsed: {},
    meeting: null, votes: {}, pending: null, result: null, results: [],
    winner: null, winReason: '',
  };
  pids.forEach(p => { g.alive[p] = true; });

  const team = p => roleDefs[roles[p]]?.team;
  const ability = p => roleDefs[roles[p]]?.ability;
  const alivePids = () => pids.filter(p => g.alive[p]);
  const setPhase = (phase, t, dur) => {
    g.phase = phase; g.phaseStart = t; g.phaseEnd = dur == null ? Infinity : t + dur * 1000;
  };
  const die = (pid, t, how, by) => {
    if (!g.alive[pid]) return;
    g.alive[pid] = false;
    g.deaths.push({ pid, t, how, by, round: g.round });
  };
  const checkWin = () => {
    let imp = 0, other = 0;
    for (const p of pids) if (g.alive[p]) (team(p) === 'impostor' ? imp++ : other++);
    if (imp === 0) return ['crew', 'Alla impostors är borta.'];
    if (imp >= other) return ['impostor', 'Impostors är lika många som resten.'];
    return null;
  };
  const endGame = (t, w) => { g.winner = w[0]; g.winReason = w[1]; setPhase('ended', t, null); };
  const startRound = t => {
    setPhase('mingle', t, cfg.roundTime);
    g.roundStart = t; g.meeting = null; g.result = null; g.pending = null;
  };
  // Möte: först samlas alla (ingen timer) – värden startar diskussionen.
  const startMeeting = (t, m) => {
    g.meeting = { ...m, t, round: g.round };
    g.votes = {};
    setPhase('gather', t, null);
  };
  const finishVote = t => {
    const tally = {};
    let skip = 0;
    const noVote = [];
    for (const p of alivePids()) {
      const v = g.votes[p];
      if (!v) noVote.push(p);
      else if (v === 'skip') skip++;
      else tally[v] = (tally[v] || 0) + 1;
    }
    let top = null, max = 0, tie = false;
    for (const [p, n] of Object.entries(tally)) {
      if (n > max) { max = n; top = p; tie = false; } else if (n === max) tie = true;
    }
    let ejected = null;
    if (top && !tie && max > skip) ejected = top;
    g.pending = {
      round: g.round, votes: { ...g.votes }, tally, skip, noVote, ejected,
      tie: !!top && (tie || max === skip), meeting: g.meeting,
    };
    setPhase('votecards', t, cfg.revealTime);
  };
  const showResult = t => {
    const r = g.pending || { round: g.round, votes: {}, tally: {}, skip: 0, noVote: [], ejected: null };
    if (r.ejected) die(r.ejected, t, 'eject', null);
    r.ejectedRole = r.ejected ? roles[r.ejected] : null;
    r.impostorsLeft = pids.filter(p => g.alive[p] && team(p) === 'impostor').length;
    g.result = r;
    g.results.push(r);
    setPhase('result', t, RESULT_TIME);
  };
  const transition = t => {
    switch (g.phase) {
      case 'roles': setPhase('intro', t, INTRO_TIME); break;
      case 'intro': g.round = 1; startRound(t); break;
      case 'mingle': startMeeting(t, { kind: 'timer' }); break;
      case 'gather': setPhase('discuss', t, cfg.discussTime); break;
      case 'discuss': setPhase('vote', t, cfg.voteTime); break;
      case 'vote': finishVote(t); break;
      case 'votecards': showResult(t); break;
      case 'result': {
        const w = checkWin();
        if (w) endGame(t, w); else { g.round++; startRound(t); }
        break;
      }
    }
  };
  const advanceTo = t => {
    let guard = 0;
    while (g.phase !== 'ended' && g.phaseEnd <= t && guard++ < 1000) transition(g.phaseEnd);
  };

  const apply = e => {
    switch (e.type) {
      case 'seen':
        if (g.phase !== 'roles' || !pids.includes(e.from)) return;
        g.seen[e.from] = true;
        if (pids.every(p => g.seen[p])) g.phaseEnd = Math.min(g.phaseEnd, e.t + SETTLE_ALL_SEEN);
        return;
      case 'advance':
        if (e.from !== HOST || e.phase !== g.phase || e.round !== g.round) return;
        if (g.phase === 'ended') return;
        transition(e.t);
        return;
      case 'kill': {
        const k = e.from, v = e.target;
        if (g.phase !== 'mingle' || !g.alive[k] || !g.alive[v] || k === v) return;
        const ab = ability(k);
        if (ab !== 'kill' && ab !== 'sheriff') return;
        if (e.t < killReadyAt(g, k) - 1500) return;
        if (ab === 'kill' && team(k) === 'impostor' && team(v) === 'impostor') return;
        g.lastKill[k] = e.t;
        if (ab === 'sheriff' && team(v) !== 'impostor') die(k, e.t, 'misfire', v);
        else die(v, e.t, ab === 'sheriff' ? 'shot' : 'kill', k);
        const w = checkWin();
        if (w) endGame(e.t, w);
        return;
      }
      case 'emergency': {
        const p = e.from;
        if (g.phase !== 'mingle' || !g.alive[p]) return;
        if (e.t - g.roundStart < cfg.emergencyDelay * 1000 - 1500) return;
        if ((g.emergUsed[p] || 0) >= cfg.emergencies) return;
        g.emergUsed[p] = (g.emergUsed[p] || 0) + 1;
        startMeeting(e.t, { kind: 'emergency', by: p });
        return;
      }
      case 'meetstart': {
        if (g.phase !== 'gather' || e.round !== g.round) return;
        if (e.from !== HOST && !pids.includes(e.from)) return;
        if (e.from !== HOST && e.t - g.phaseStart < GATHER_FALLBACK * 1000 - 1500) return;
        setPhase('discuss', e.t, cfg.discussTime);
        return;
      }
      case 'vote': {
        const p = e.from;
        if (g.phase !== 'vote' || e.round !== g.round || !g.alive[p] || g.votes[p]) return;
        if (e.target !== 'skip' && !g.alive[e.target]) return;
        g.votes[p] = e.target;
        if (alivePids().every(q => g.votes[q])) g.phaseEnd = Math.min(g.phaseEnd, e.t + SETTLE_ALL_VOTED);
        return;
      }
    }
  };

  for (const e of evs) {
    advanceTo(e.t);
    apply(e);
  }
  advanceTo(now);
  return g;
}

/** Vem vinner om spelet avgörs nu? null om ingen. */
export function winnerOf(g) {
  let imp = 0, other = 0;
  for (const p of g.pids) if (g.alive[p]) (roleOf(g, p).team === 'impostor' ? imp++ : other++);
  if (imp === 0) return 'crew';
  if (imp >= other) return 'impostor';
  return null;
}

export function killReadyAt(g, pid) {
  return Math.max(g.roundStart, g.lastKill[pid] || 0) + g.cfg.killCooldown * 1000;
}

export function roleOf(g, pid) {
  return g.roleDefs[g.roles[pid]];
}

export function canKill(g, pid) {
  const a = roleOf(g, pid)?.ability;
  return a === 'kill' || a === 'sheriff';
}

/** Vem får killer sikta på? */
export function validTargets(g, killer) {
  const r = roleOf(g, killer);
  return g.pids.filter(p => {
    if (p === killer || !g.alive[p]) return false;
    if (r.ability === 'kill' && r.team === 'impostor' && roleOf(g, p).team === 'impostor') return false;
    return true;
  });
}

export function fmtTime(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** Avstånd i meter mellan två koordinater (haversine). */
export function distance(a, b) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
