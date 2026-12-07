// Diagnostic sur le vrai flux PRIM + capture d'un échantillon pour les tests de non-régression.
//
//   npm run sample              réutilise data/cache/prim-last.json.gz (écrit par le serveur à chaque appel)
//                               s'il a moins d'une heure, sinon fait UN appel PRIM
//   npm run sample -- --fetch   force un appel PRIM (compte dans le quota de 1 000/jour)
//
// Écrit test/fixtures/real-sample.json : quelques trajets SIRI bruts par ligne (tels que PRIM les envoie)
// + le sous-ensemble des référentiels IDFM nécessaire pour les rejouer (arrêts, lignes, tracés).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../server/env.js';
import { loadReferentials } from '../server/referentials.js';
import { PRIM_URL, parseEstimatedTimetable, JourneyStore, buildState, lineIdOf, stopIdOf } from '../server/realtime.js';
import { buildTrack, positionAt } from '../public/js/motion.js';
import { rebuildRatpJourneys, zigzag } from '../server/rebuild.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(path.join(ROOT, '.env'));
const CACHE = path.join(ROOT, 'data/cache');
const RAW = path.join(CACHE, 'prim-last.json.gz');
const OUT = path.join(ROOT, 'test/fixtures/real-sample.json');
const MODES = new Set(['rer', 'train', 'metro', 'tram']);
// Lignes gardées dans l'échantillon : RER RATP/SNCF, Transilien, métro à fourche, tram, plus 2 lignes SNCF.
const SAMPLE_LINES = ['C01742', 'C01743', 'C01727', 'C01740', 'C01737', 'C01383', 'C01391', 'C01371'];
const PER_LINE = 8;

const fmt = (n) => n.toLocaleString('fr-FR');
const ms = (t) => `${(performance.now() - t).toFixed(1)} ms`;

async function getRaw() {
  const force = process.argv.includes('--fetch');
  if (!force && fs.existsSync(RAW) && Date.now() - fs.statSync(RAW).mtimeMs < 3600_000) {
    console.log(`Réponse PRIM en cache : ${RAW} (${Math.round((Date.now() - fs.statSync(RAW).mtimeMs) / 60000)} min)`);
    return { text: zlib.gunzipSync(fs.readFileSync(RAW)).toString('utf8'), at: fs.statSync(RAW).mtimeMs / 1000 };
  }
  const key = (process.env.PRIM_API_KEY ?? '').trim();
  if (!key) throw new Error('PRIM_API_KEY absente du .env, et pas de réponse en cache (lance `npm start` une fois).');
  console.log('Appel PRIM (1 appel sur le quota quotidien)…');
  const t = performance.now();
  const r = await fetch(`${PRIM_URL}?LineRef=ALL`, { headers: { apikey: key, Accept: 'application/json' }, signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`PRIM HTTP ${r.status} : ${(await r.text()).slice(0, 300)}`);
  const text = await r.text();
  console.log(`  ${fmt(text.length)} octets en ${ms(t)}`);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(RAW, zlib.gzipSync(text));
  return { text, at: Date.now() / 1000 };
}

const shape = (s) => String(s).replace(/\d+/g, '#');
const rawVjs = (json) => {
  const out = [];
  for (const d of [].concat(json?.Siri?.ServiceDelivery?.EstimatedTimetableDelivery ?? []))
    for (const f of [].concat(d?.EstimatedJourneyVersionFrame ?? [])) out.push(...[].concat(f?.EstimatedVehicleJourney ?? []));
  return out;
};
const callsOf = (vj) => [].concat(vj.RecordedCalls?.RecordedCall ?? [], vj.EstimatedCalls?.EstimatedCall ?? []);
const v = (x) => (x == null ? null : Array.isArray(x) ? v(x[0]) : typeof x === 'object' && 'value' in x ? x.value : x);

const { text, at } = await getRaw();
const json = JSON.parse(text);
const ref = await loadReferentials({ dir: CACHE, log: () => {} });

// ---------- Structure brute ----------
const vjs = rawVjs(json);
console.log(`\n== Structure SIRI ==\n${fmt(vjs.length)} EstimatedVehicleJourney`);
if (vjs[0]) {
  console.log('Clés d\'un trajet :', Object.keys(vjs[0]).join(', '));
  const c0 = callsOf(vjs[0])[0];
  if (c0) console.log('Clés d\'un arrêt :', Object.keys(c0).join(', '));
}
const lineShapes = new Map(), stopShapes = new Map(), perMode = new Map(), unknownLines = new Map();
for (const vj of vjs) {
  const lr = v(vj.LineRef);
  lineShapes.set(shape(lr), (lineShapes.get(shape(lr)) ?? 0) + 1);
  const lid = lineIdOf(vj.LineRef), line = ref.lines.get(lid);
  if (!line) unknownLines.set(lr, (unknownLines.get(lr) ?? 0) + 1);
  const mode = line?.mode ?? '?';
  perMode.set(mode, (perMode.get(mode) ?? 0) + 1);
  if (!line || !MODES.has(line.mode)) continue;
  for (const c of callsOf(vj)) {
    const k = `${line.mode} ${shape(v(c.StopPointRef))}`;
    stopShapes.set(k, (stopShapes.get(k) ?? 0) + 1);
  }
}
const top = (m, n = 10) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => `  ${String(c).padStart(7)}  ${k}`).join('\n');
console.log('Formes de LineRef :\n' + top(lineShapes, 5));
console.log('Trajets par mode :\n' + top(perMode));
console.log('Formes de StopPointRef (modes ferrés) :\n' + top(stopShapes));
if (unknownLines.size) console.log('LineRef absentes du référentiel (hors bus attendus) :\n' + top(unknownLines, 8));

// ---------- Chaîne complète ----------
let t = performance.now();
const rawJourneys = parseEstimatedTimetable(json);
const zigBefore = rawJourneys.filter((j) => /^RATP/.test(j.id) && zigzag(j.calls, ref) > 2.2).length;
const mem = {};
const journeys = rebuildRatpJourneys(rawJourneys, ref, mem);
console.log(`RATP : ${zigBefore} courses incohérentes dans le flux brut → ${mem.rebuilt} rames reconstruites, ` +
  `${journeys.filter((j) => j.rebuilt && zigzag(j.calls, ref) > 2.2).length} incohérentes après`);
console.log(`\n== Chaîne complète ==\nparse : ${fmt(journeys.length)} trajets en ${ms(t)}`);
const store = new JourneyStore();
store.merge(journeys, at);
t = performance.now();
const st = buildState(store, ref, { modes: MODES, now: at });
console.log(`buildState : ${fmt(st.journeys.length)} trajets affichés en ${ms(t)} (graphes à froid)`);
t = performance.now();
buildState(store, ref, { modes: MODES, now: at });
console.log(`buildState : ${ms(t)} (caches de chemins chauds)`);
const s = st.stats, tot = s.knownStops + s.unknownStops, seg = s.segTrack + s.segStraight;
console.log(`arrêts inconnus : ${fmt(s.unknownStops)} / ${fmt(tot)} (${(100 * s.unknownStops / Math.max(1, tot)).toFixed(2)} %)`);
console.log(`interstations : ${fmt(s.segTrack)} sur voie, ${fmt(s.segStraight)} en ligne droite (${(100 * s.segTrack / Math.max(1, seg)).toFixed(1)} % sur voie)`);
if (s.unknownSample.length) console.log('exemples d\'arrêts inconnus :', s.unknownSample.join(', '));
if (Object.keys(s.straightByLine).length) console.log('lignes droites par ligne :', JSON.stringify(s.straightByLine));
const body = JSON.stringify(st);
console.log(`/api/state : ${fmt(body.length)} octets, ${fmt(zlib.gzipSync(body).length)} gzip, ${fmt(Object.keys(st.segments).length)} interstations`);

// ---------- Coût côté navigateur (CPU) ----------
t = performance.now();
const tracks = st.journeys.map((j) => buildTrack(j, st.stops, st.segments));
const tBuild = performance.now() - t;
const pts = tracks.reduce((a, tr) => a + tr.ts.length, 0);
t = performance.now();
let running = 0;
for (let f = 0; f < 120; f++) { running = 0; for (const tr of tracks) if (positionAt(tr, f / 60)) running++; }
console.log(`\n== Navigateur (CPU, hors GPU) ==\nbuildTrack ×${fmt(tracks.length)} : ${tBuild.toFixed(1)} ms, ${fmt(pts)} points de traînée`);
console.log(`positionAt : ${((performance.now() - t) / 120).toFixed(2)} ms par image, ${fmt(running)} trains en circulation`);

// ---------- Échantillon de non-régression ----------
const keep = [];
for (const lid of SAMPLE_LINES) {
  const mine = vjs.filter((vj) => lineIdOf(vj.LineRef) === lid).sort((a, b) => callsOf(b).length - callsOf(a).length);
  // Lignes RATP : toutes les courses, sinon la reconstruction des rames n'a pas assez de passages.
  keep.push(...(mine.some((vj) => /^RATP/.test(v(vj.DatedVehicleJourneyRef))) ? mine : mine.slice(0, PER_LINE)));
}
const stopIds = new Set(keep.flatMap((vj) => callsOf(vj).map((c) => stopIdOf(c.StopPointRef))));
const lineIds = new Set(keep.map((vj) => lineIdOf(vj.LineRef)));
const arrets = JSON.parse(fs.readFileSync(path.join(CACHE, 'arrets.json'), 'utf8'))
  .filter((r) => stopIds.has(String(r.arrid)) || stopIds.has('zda:' + r.zdaid));
const lignes = JSON.parse(fs.readFileSync(path.join(CACHE, 'lignes.json'), 'utf8')).filter((r) => lineIds.has(r.id_line));
const traces = JSON.parse(fs.readFileSync(path.join(CACHE, 'traces.json'), 'utf8'));
traces.features = traces.features.filter((f) => lineIds.has(f.properties?.idrefligc))
  .map((f) => ({ type: 'Feature', properties: { idrefligc: f.properties.idrefligc, res_com: f.properties.res_com }, geometry: f.geometry }));
const sample = {
  capturedAt: at,
  note: 'Extrait réel PRIM estimated-timetable + référentiels IDFM. Régénérer avec `npm run sample`.',
  siri: { Siri: { ServiceDelivery: { EstimatedTimetableDelivery: [{ EstimatedJourneyVersionFrame: [{ EstimatedVehicleJourney: keep }] }] } } },
  referentials: { arrets, lignes, traces },
};
fs.writeFileSync(OUT, JSON.stringify(sample));
console.log(`\nÉchantillon : ${keep.length} trajets sur ${lineIds.size} lignes, ${arrets.length} arrêts, ${traces.features.length} tronçons → ${path.relative(ROOT, OUT)} (${fmt(fs.statSync(OUT).size)} octets)`);
