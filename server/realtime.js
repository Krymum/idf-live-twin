// Temps réel : SIRI Lite « estimated-timetable » de PRIM -> trajets en mémoire -> état compact pour le front.
import { dist } from './geo.js';

export const PRIM_URL = 'https://prim.iledefrance-mobilites.fr/marketplace/estimated-timetable';

const val = (x) => (x == null ? null : Array.isArray(x) ? val(x[0]) : typeof x === 'object' && 'value' in x ? x.value : x);
const time = (x) => { const v = val(x); const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t / 1000 : null; };
export const lineIdOf = (ref) => String(val(ref) ?? '').match(/C\d{5}/)?.[0] ?? null;
// STIF:StopPoint:Q:<ArRId>:  -> '<ArRId>'      (quai, cas nominal)
// STIF:StopArea:SP:<ZdAId>:  -> 'zda:<ZdAId>'  (zone d'arrêt, centre des quais)
export const stopIdOf = (ref) => {
  const s = String(val(ref) ?? '');
  const q = s.match(/StopPoint:(?:Q|BP)?:?(\d+)/)?.[1];
  if (q) return q;
  const z = s.match(/StopArea:(?:SP|ZdA|SA)?:?(\d+)/i)?.[1];
  if (z) return 'zda:' + z;
  return s.match(/(\d{3,})/)?.[1] ?? s;
};

/** Extrait les trajets d'une réponse SIRI Lite (structure IDFM, valeurs souvent emballées dans {value}). */
export function parseEstimatedTimetable(json) {
  const out = [];
  const deliveries = [].concat(json?.Siri?.ServiceDelivery?.EstimatedTimetableDelivery ?? []);
  for (const d of deliveries) for (const frame of [].concat(d?.EstimatedJourneyVersionFrame ?? [])) {
    for (const vj of [].concat(frame?.EstimatedVehicleJourney ?? [])) {
      const lineId = lineIdOf(vj.LineRef);
      const id = val(vj.DatedVehicleJourneyRef) ?? val(vj.FramedVehicleJourneyRef?.DatedVehicleJourneyRef);
      if (!lineId || !id) continue;
      const calls = [];
      for (const c of [].concat(vj.RecordedCalls?.RecordedCall ?? [], vj.EstimatedCalls?.EstimatedCall ?? [])) {
        const aa = time(c.AimedArrivalTime), ea = time(c.ExpectedArrivalTime ?? c.ActualArrivalTime) ?? aa;
        const ad = time(c.AimedDepartureTime), ed = time(c.ExpectedDepartureTime ?? c.ActualDepartureTime) ?? ad;
        if (ea == null && ed == null) continue;
        calls.push({
          stop: stopIdOf(c.StopPointRef), name: val(c.StopPointName),
          platform: val(c.ArrivalPlatformName ?? c.DeparturePlatformName) ?? null,
          arr: ea, dep: ed, aimedArr: aa, aimedDep: ad,
          cancelled: /cancel/i.test(String(val(c.ArrivalStatus) ?? val(c.DepartureStatus) ?? '')),
        });
      }
      if (!calls.length) continue;
      out.push({
        id: String(id), lineId,
        dest: val(vj.DestinationName) ?? val(calls.at(-1)?.name) ?? val(vj.EstimatedCalls?.EstimatedCall?.at?.(-1)?.DestinationDisplay),
        mission: val(vj.JourneyNote) ?? val(vj.VehicleJourneyName) ?? null,
        // SNCF : VehicleFeatureRef = longTrain (unité double) / shortTrain (unité simple)
        length: /long/i.test(String(val(vj.VehicleFeatureRef) ?? '')) ? 'long' : /short/i.test(String(val(vj.VehicleFeatureRef) ?? '')) ? 'short' : null,
        calls,
      });
    }
  }
  return out;
}

const tOf = (c) => c.dep ?? c.arr;
const SNAP_STOP_M = 400;

/** Garde les trajets entre deux interrogations : PRIM ne renvoie souvent que les arrêts à venir,
 *  on conserve donc les arrêts déjà desservis pour savoir d'où vient chaque train. */
export class JourneyStore {
  constructor() { this.map = new Map(); }
  merge(journeys, now = Date.now() / 1000) {
    for (const j of journeys) {
      const old = this.map.get(j.id);
      if (old) {
        // Le nouvel appel fait foi pour tout ce qui est à venir : on ne reprend de l'ancien que les arrêts
        // antérieurs à son premier arrêt (déjà desservis), sinon on réinjecterait des arrêts abandonnés.
        const first = Math.min(...j.calls.map(tOf));
        const stops = new Set(j.calls.map((c) => c.stop));
        j.calls = [...old.calls.filter((c) => tOf(c) < first - 5 && !stops.has(c.stop)), ...j.calls];
      }
      j.calls.sort((a, b) => tOf(a) - tOf(b));
      j.seen = now;
      this.map.set(j.id, j);
    }
    for (const [id, j] of this.map) {
      const last = tOf(j.calls.at(-1));
      // Rames reconstruites (rebuild.js) : chaque appel en donne une photo complète. Une rame absente du
      // dernier appel a été réattribuée ; la garder créerait un fantôme (713 « métros » au lieu de ~200).
      if (j.rebuilt && j.seen !== now) this.map.delete(id);
      else if (last < now - 600 || now - j.seen > 3600) this.map.delete(id);
    }
  }
}

/** Construit l'état envoyé au navigateur : arrêts, segments de voie et trajets (temps relatifs à t0). */
export function buildState(store, ref, { modes, now = Date.now() / 1000, pastWindow = 1200, futureWindow = 2700 }) {
  const t0 = Math.floor(now);
  const stops = {}, segments = {}, journeys = [];
  const stats = { segTrack: 0, segStraight: 0, unknownStops: 0, knownStops: 0, unknownLines: 0, unknownSample: [], straightByLine: {} };
  const unknownLineIds = new Set(), unknownStopIds = new Set();
  for (const j of store.map.values()) {
    const line = ref.lines.get(j.lineId);
    if (!line) { unknownLineIds.add(j.lineId); continue; }
    if (!modes.has(line.mode)) continue;
    const calls = j.calls.filter((c) => !c.cancelled);
    if (calls.length < 2) continue;
    if (tOf(calls.at(-1)) < now - 120 || tOf(calls[0]) > now + futureWindow) continue;
    const resolved = [];
    const g = ref.graphs.get(j.lineId);
    for (const c of calls) {
      const s = ref.stops.get(c.stop);
      if (!s) { stats.unknownStops++; unknownStopIds.add(`${line.label}:${c.stop}`); continue; }
      stats.knownStops++;
      // RER/Transilien : SIRI donne la zone d'arrêt, dont le centre peut être à 300 m des voies
      // (Montparnasse + Vaugirard). On pose l'arrêt sur la voie de SA ligne : clé « arrêt@ligne ».
      let id = c.stop, ll = s.ll;
      if (g) {
        const n = g.nearest(s.ll, c.stop);
        if (n >= 0 && dist(g.nodes[n], s.ll) < SNAP_STOP_M) { id = `${c.stop}@${j.lineId}`; ll = g.nodes[n]; }
      }
      const prev = resolved.at(-1);
      if (prev && prev.stop === id) continue;
      resolved.push(id === c.stop ? c : { ...c, stop: id });
      if (!stops[id]) stops[id] = [+ll[0].toFixed(6), +ll[1].toFixed(6), s.name];
    }
    // On ne garde que la fenêtre utile autour de maintenant (en gardant l'arrêt précédent).
    let a = resolved.findIndex((c) => tOf(c) >= now - pastWindow);
    if (a < 0) continue;
    a = Math.max(0, a - 1);
    let b = resolved.findIndex((c) => tOf(c) > now + futureWindow);
    b = b < 0 ? resolved.length : b + 1;
    const win = resolved.slice(a, b);
    if (win.length < 2) continue;
    const segIds = [];
    for (let i = 1; i < win.length; i++) {
      const A = win[i - 1].stop, B = win[i].stop, key = `${j.lineId}|${A}|${B}`;
      if (!segments[key]) {
        const pa = stops[A], pb = stops[B];
        const g = ref.graphs.get(j.lineId);
        const p = g?.path([pa[0], pa[1]], [pb[0], pb[1]], A, B);
        if (p) stats.segTrack++;
        else { stats.segStraight++; stats.straightByLine[line.label] = (stats.straightByLine[line.label] ?? 0) + 1; }
        segments[key] = (p ?? [[pa[0], pa[1]], [pb[0], pb[1]]]).map((c) => [+c[0].toFixed(6), +c[1].toFixed(6)]);
      }
      segIds.push(key);
    }
    const rel = (t) => (t == null ? null : Math.round(t - t0));
    journeys.push({
      id: j.id, l: j.lineId, d: j.dest ?? '', m: j.mission, f: j.length ?? null,
      c: win.map((c) => [c.stop, rel(c.arr), rel(c.dep), Math.round(((c.dep ?? c.arr) - (c.aimedDep ?? c.aimedArr ?? c.dep ?? c.arr))), c.platform ?? null]),
      s: segIds,
    });
  }
  stats.unknownLines = unknownLineIds.size;
  stats.unknownSample = [...unknownStopIds].slice(0, 12);
  return { t0, stops, segments, journeys, stats };
}

/** Tracés à afficher (toutes les lignes ferrées connues), simplifiés pour alléger. */
export function buildNetwork(ref, modes) {
  const lines = [];
  for (const l of ref.lines.values()) {
    if (!modes.has(l.mode)) continue;
    const paths = (ref.traces.get(l.id) ?? []).map((ls) => simplify(ls, 8)).filter((p) => p.length > 1);
    lines.push({ id: l.id, name: l.name, label: l.label, mode: l.mode, color: l.color, paths });
  }
  return { lines };
}

function simplify(ls, tol) {
  const out = [ls[0]];
  for (let i = 1; i < ls.length - 1; i++) if (dist(out.at(-1), ls[i]) > tol) out.push(ls[i]);
  out.push(ls.at(-1));
  return out.map((c) => [+(+c[0]).toFixed(6), +(+c[1]).toFixed(6)]);
}
