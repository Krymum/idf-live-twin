// Non-régression sur un extrait RÉEL du flux PRIM et des référentiels IDFM (test/fixtures/real-sample.json,
// produit par `npm run sample`). Ignoré tant que l'échantillon n'a pas été capturé.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadReferentials } from '../server/referentials.js';
import { parseEstimatedTimetable, JourneyStore, buildState } from '../server/realtime.js';
import { buildTrack, positionAt } from '../public/js/motion.js';
import { rebuildRatpJourneys, zigzag } from '../server/rebuild.js';

const FILE = new URL('./fixtures/real-sample.json', import.meta.url);
const sample = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null;
const skip = sample ? false : 'échantillon réel absent : lance `npm run sample`';
const MODES = new Set(['rer', 'train', 'metro', 'tram']);

async function run() {
  const ref = await loadReferentials({ log: () => {}, data: sample.referentials });
  const journeys = parseEstimatedTimetable(sample.siri);
  const rebuilt = rebuildRatpJourneys(journeys, ref, {});
  const store = new JourneyStore();
  store.merge(rebuilt, sample.capturedAt);
  const st = buildState(store, ref, { modes: MODES, now: sample.capturedAt });
  return { ref, journeys, rebuilt, st };
}

test('réel : les rames RATP reconstruites suivent la ligne (plus de zigzag)', { skip }, async () => {
  const { ref, journeys, rebuilt } = await run();
  const ratp = journeys.filter((j) => /^RATP/.test(j.id) && ['metro', 'tram'].includes(ref.lines.get(j.lineId)?.mode));
  assert.ok(ratp.length > 20, `assez de courses RATP dans l'échantillon (${ratp.length})`);
  assert.ok(ratp.filter((j) => zigzag(j.calls, ref) > 2.2).length > 0, 'le flux brut contient bien des courses incohérentes');
  const out = rebuilt.filter((j) => j.rebuilt);
  assert.ok(out.length > 10, `${out.length} rames reconstruites`);
  const bad = out.filter((j) => zigzag(j.calls, ref) > 2.2);
  assert.equal(bad.length, 0, bad.map((j) => j.calls.map((c) => ref.stops.get(c.stop).name).join(' > ')).join('\n'));
  for (const j of out) for (let i = 1; i < j.calls.length; i++) {
    const a = j.calls[i - 1], b = j.calls[i];
    assert.ok((b.arr ?? b.dep) >= (a.dep ?? a.arr) - 30, `temps croissants dans une rame (${j.id})`);
  }
});

test('réel : chaque trajet SIRI est lu (ligne, identifiant, horaires)', { skip }, async () => {
  const { journeys } = await run();
  const raw = sample.siri.Siri.ServiceDelivery.EstimatedTimetableDelivery[0].EstimatedJourneyVersionFrame[0].EstimatedVehicleJourney;
  assert.equal(journeys.length, raw.length, 'aucun trajet perdu au parsing');
  for (const j of journeys) {
    assert.match(j.lineId, /^C\d{5}$/);
    assert.ok(j.calls.length > 0 && j.calls.every((c) => c.stop && (c.arr ?? c.dep) > 1.6e9), j.id);
  }
});

test('réel : arrêts et lignes résolus dans le référentiel', { skip }, async () => {
  const { st } = await run();
  const s = st.stats, tot = s.knownStops + s.unknownStops;
  assert.equal(s.unknownLines, 0, 'lignes inconnues');
  assert.ok(tot > 50, `assez d'arrêts testés (${tot})`);
  assert.ok(s.unknownStops / tot < 0.01, `arrêts inconnus : ${s.unknownStops}/${tot} ${s.unknownSample.join(' ')}`);
});

test('réel : les trains suivent les voies', { skip }, async () => {
  const { st } = await run();
  const { segTrack, segStraight, straightByLine } = st.stats;
  assert.ok(segTrack / (segTrack + segStraight) > 0.95, `${segTrack} sur voie, ${segStraight} droits ${JSON.stringify(straightByLine)}`);
});

test('réel : positions plausibles en Île-de-France', { skip }, async () => {
  const { st } = await run();
  assert.ok(st.journeys.length > 10, `${st.journeys.length} trajets affichés`);
  let running = 0;
  for (const j of st.journeys) {
    const tr = buildTrack(j, st.stops, st.segments);
    for (let i = 1; i < tr.ts.length; i++) assert.ok(tr.ts[i] >= tr.ts[i - 1], `temps monotones (${j.id})`);
    for (const [lon, lat] of tr.path) assert.ok(lon > 1.3 && lon < 3.6 && lat > 48.0 && lat < 49.3, `${j.id} hors IDF : ${lon},${lat}`);
    if (positionAt(tr, 0)) running++;
  }
  assert.ok(running > 5, `${running} trains en circulation à l'instant de la capture`);
});
