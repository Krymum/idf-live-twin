// Reconstruction des rames RATP (métro, tram) à partir des passages prévus gare par gare.
//
// Constat sur le flux réel (déc. 2026) : dans l'estimated-timetable global, les « courses » RATP-SIV ne
// suivent pas une rame. Chaque horaire est juste pour SA gare, mais une même course mélange des rames
// différentes (M1 438 : Bastille 23:20, Nation 23:21, Châtelet 23:21, Reuilly 23:22…). 57 % des trajets
// de métro zigzaguaient sur la carte. Les trajets SNCF (RER, Transilien) sont cohérents et ne passent pas ici.
//
// Méthode (graphique de circulation) : pour une ligne et une destination, on ordonne les gares le long des
// voies (distance au terminus dans le graphe), puis on enchaîne chaque passage au premier passage compatible
// à la gare suivante. Les rames ne se doublent pas : l'appariement dans l'ordre des temps est fiable.
import { dist } from './geo.js';

const V_MAX = 25;        // m/s : temps de parcours minimal plausible entre deux gares (~90 km/h)
const V_MIN = 4;         // m/s : au-delà, ce n'est plus la même rame
const SLACK = 150;       // s de battement ajoutés à la borne haute (arrêts prolongés, régulation)

const isRatp = (j) => /^RATP/i.test(j.id);
const tOf = (c) => c.dep ?? c.arr;

/**
 * journeys : sortie de parseEstimatedTimetable ; ref : référentiels ; memory : objet gardé entre deux appels
 * (identifiants stables). Renvoie la liste où les trajets RATP métro/tram sont remplacés par des rames reconstruites.
 */
export function rebuildRatpJourneys(journeys, ref, memory = {}) {
  const keep = [], groups = new Map();
  for (const j of journeys) {
    const line = ref.lines.get(j.lineId);
    const g = ref.graphs.get(j.lineId);
    if (!isRatp(j) || !line || (line.mode !== 'metro' && line.mode !== 'tram') || !g) { keep.push(j); continue; }
    const k = j.lineId + '|' + (j.dest ?? '');
    if (!groups.has(k)) groups.set(k, { lineId: j.lineId, dest: j.dest, g, journeys: [] });
    groups.get(k).journeys.push(j);
  }
  const prev = memory.chains ?? new Map(); // id -> Map(stop -> temps)
  const next = new Map();
  let rebuilt = 0;
  for (const grp of groups.values()) {
    const chains = buildChains(grp, ref);
    if (!chains) { keep.push(...grp.journeys); continue; } // ordre des gares introuvable : on garde le flux tel quel
    for (const calls of chains) {
      const id = stableId(grp, calls, prev, next);
      next.set(id, new Map(calls.map((c) => [c.stop, tOf(c)])));
      keep.push({ id, lineId: grp.lineId, dest: grp.dest, mission: null, length: null, calls, rebuilt: true });
      rebuilt++;
    }
  }
  memory.stable = [...next.keys()].filter((id) => prev.has(id)).length; // rames reconnues d'un appel à l'autre
  memory.chains = next;
  memory.rebuilt = rebuilt;
  return keep;
}

function buildChains(grp, ref) {
  const { g } = grp;
  // Passages par gare (un même passage peut figurer dans plusieurs courses : on dédoublonne à 20 s près)
  const byStop = new Map();
  const lastCount = new Map();
  for (const j of grp.journeys) {
    const last = j.calls.at(-1)?.stop;
    if (last) lastCount.set(last, (lastCount.get(last) ?? 0) + 1);
    for (const c of j.calls) {
      if (c.cancelled || tOf(c) == null || !ref.stops.has(c.stop)) continue;
      const arr = byStop.get(c.stop) ?? byStop.set(c.stop, []).get(c.stop);
      if (!arr.some((x) => Math.abs(tOf(x) - tOf(c)) < 20)) arr.push(c);
    }
  }
  if (byStop.size < 2) return null;
  // Terminus : la gare qui termine le plus de courses
  const terminus = [...lastCount].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!terminus || !byStop.has(terminus)) return null;
  const node = (s) => g.nearest(ref.stops.get(s).ll, s);
  const tn = node(terminus);
  if (tn < 0) return null;
  const dT = g.distancesFrom(tn);
  const stops = [...byStop.keys()].map((s) => ({ s, n: node(s) })).filter((x) => x.n >= 0 && Number.isFinite(dT[x.n]));
  for (const x of stops) x.d = dT[x.n];
  stops.sort((a, b) => b.d - a.d); // du plus loin au terminus
  // Gare suivante : la plus proche en aval qui soit SUR le chemin vers le terminus (gère les fourches)
  const nextOf = new Map();
  for (const a of stops) {
    if (a.d < 30) continue;
    const dA = g.distancesFrom(a.n);
    let best = null;
    for (const b of stops) {
      if (b.d >= a.d - 30) continue;
      if (Math.abs(dA[b.n] - (a.d - b.d)) > 150) continue; // pas sur le chemin a -> terminus
      if (!best || b.d > best.d) best = b;
    }
    if (best) nextOf.set(a.s, { s: best.s, m: a.d - best.d });
  }
  // Appariement : pour chaque gare aval, les passages amont qui y mènent, triés par heure d'arrivée au plus tôt
  const succ = new Map(), hasPred = new Set();
  const incoming = new Map();
  for (const [s, nx] of nextOf) for (const c of byStop.get(s)) {
    (incoming.get(nx.s) ?? incoming.set(nx.s, []).get(nx.s)).push({ c, early: tOf(c) + nx.m / V_MAX, late: tOf(c) + nx.m / V_MIN + SLACK });
  }
  for (const [s, ins] of incoming) {
    const cand = byStop.get(s).slice().sort((a, b) => (a.arr ?? a.dep) - (b.arr ?? b.dep));
    const used = new Set();
    ins.sort((a, b) => a.early - b.early);
    for (const x of ins) {
      const hit = cand.find((c) => !used.has(c) && (c.arr ?? c.dep) >= x.early && (c.arr ?? c.dep) <= x.late);
      if (hit) { used.add(hit); succ.set(x.c, hit); hasPred.add(hit); }
    }
  }
  // Chaînes : on part de chaque passage sans prédécesseur
  const chains = [];
  for (const arr of byStop.values()) for (const c of arr) {
    if (hasPred.has(c)) continue;
    const chain = [c];
    for (let x = succ.get(c); x; x = succ.get(x)) chain.push(x);
    if (chain.length >= 2) chains.push(chain.map((x) => ({ ...x })));
  }
  return chains;
}

/** Réutilise l'identifiant de la rame de l'appel précédent qui passait aux mêmes gares aux mêmes heures. */
function stableId(grp, calls, prev, taken) {
  let best = null, bestScore = 0;
  for (const [id, times] of prev) {
    if (taken.has(id) || !id.startsWith(grp.lineId + ':' + (grp.dest ?? '') + ':')) continue;
    let score = 0;
    for (const c of calls) { const t = times.get(c.stop); if (t != null && Math.abs(t - tOf(c)) < 150) score++; }
    if (score > bestScore) { bestScore = score; best = id; }
  }
  if (best && bestScore >= Math.min(2, calls.length)) return best;
  const c0 = calls[0];
  return `${grp.lineId}:${grp.dest ?? ''}:${c0.stop}:${Math.round(tOf(c0))}`;
}

/** Indicateur de cohérence : longueur parcourue de gare en gare / distance directe (≈ 1 à 1,5 si cohérent). */
export function zigzag(calls, ref) {
  const pts = calls.map((c) => ref.stops.get(c.stop)?.ll).filter(Boolean);
  if (pts.length < 4) return 1;
  let p = 0;
  for (let i = 1; i < pts.length; i++) p += dist(pts[i - 1], pts[i]);
  return p / Math.max(300, dist(pts[0], pts.at(-1)));
}
