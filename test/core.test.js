import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lambert93ToWgs84, dist } from '../server/geo.js';
import { TrackGraph } from '../server/graph.js';
import { loadReferentials } from '../server/referentials.js';
import { parseEstimatedTimetable, JourneyStore, buildState, buildNetwork, stopIdOf, lineIdOf } from '../server/realtime.js';
import { buildTrack, positionAt, easeInv } from '../public/js/motion.js';
import { makeSiri } from './fixtures/siri.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const MODES = new Set(['rer', 'train', 'metro', 'tram']);
const loadRef = () => loadReferentials({ log: () => {}, files: { arrets: `${fx}/arrets.json`, lignes: `${fx}/lignes.json`, traces: `${fx}/traces.geojson` } });

test('Lambert 93 -> WGS84', () => {
  const [lon0, lat0] = lambert93ToWgs84(700000, 6600000); // origine de la projection
  assert.ok(Math.abs(lon0 - 3) < 1e-6 && Math.abs(lat0 - 46.5) < 1e-6);
  const [lon, lat] = lambert93ToWgs84(652469, 6861681); // centre de Paris
  assert.ok(Math.abs(lon - 2.35) < 0.005 && Math.abs(lat - 48.853) < 0.003, `${lon},${lat}`);
});

test('identifiants SIRI', () => {
  assert.equal(stopIdOf({ value: 'STIF:StopPoint:Q:473921:' }), '473921');
  assert.equal(lineIdOf({ value: 'STIF:Line::C01742:' }), 'C01742');
  assert.equal(stopIdOf({ value: 'STIF:StopArea:SP:58759:' }), 'zda:58759');
  assert.equal(stopIdOf('STIF:StopPoint:Q:9118:'), '9118');
});

test('référentiels : formes réelles IDFM (déc. 2026)', async () => {
  const ref = await loadReferentials({ log: () => {}, data: {
    arrets: [
      { arrid: '473922', arrname: 'Charles de Gaulle - Étoile', arrtype: 'rail', zdaid: '58759', arrgeopoint: { lon: 2.2950, lat: 48.8738 } },
      { arrid: '412807', arrname: 'Charles de Gaulle - Étoile', arrtype: 'rail', zdaid: '58759', arrgeopoint: { lon: 2.2960, lat: 48.8740 } },
      { arrid: '1', arrname: 'Bus', arrtype: 'bus', zdaid: '7', arrxepsg2154: 652469, arryepsg2154: 6861681 },
    ],
    lignes: [
      { id_line: 'C01386', shortname_line: '3B', transportmode: 'metro', colourweb_hexa: '6ec4e8' },
      { id_line: 'C01748', shortname_line: 'TER', transportmode: 'rail', transportsubmode: 'regionalRail', networkname: 'TER' },
      { id_line: 'C01388', shortname_line: 'ORLYVAL', transportmode: 'rail', transportsubmode: 'railShuttle' },
      { id_line: 'C01740', shortname_line: 'L', transportmode: 'rail', transportsubmode: 'suburbanRailway', networkname: 'Île-de-France Mobilités' },
    ],
    traces: { type: 'FeatureCollection', features: [
      // le nom ne correspond à rien de connu : seule l'association par identifiant peut marcher
      { type: 'Feature', properties: { idrefligc: 'C01386', res_com: 'METRO 3bis', mode: 'METRO' }, geometry: { type: 'LineString', coordinates: [[2.40, 48.87], [2.41, 48.87]] } },
    ] },
  } });
  const m3b = ref.lines.get('C01386');
  assert.equal(m3b.label, 'Métro 3bis');
  assert.equal(m3b.color, '#6EC4E8');
  assert.ok(ref.traces.has('C01386'), 'tracé associé par idrefligc');
  assert.equal(ref.lines.get('C01748').mode, 'ter');
  assert.equal(ref.lines.get('C01388').mode, 'metro');
  assert.equal(ref.lines.get('C01740').mode, 'train');
  const z = ref.stops.get('zda:58759');
  assert.ok(z && Math.abs(z.ll[0] - 2.2955) < 1e-9, 'zone = centre de ses quais');
  assert.ok(!ref.stops.has('zda:7'), 'pas de zones de bus');
  assert.ok(ref.stops.has('1'), 'arrêt en Lambert 93 seulement');
});

test('graphe : raccorde une branche qui s\'arrête à 30 m de la voie', () => {
  // branche sud qui s'arrête ~30 m avant le tronc (cas réel de la fourche du métro 13)
  const g = new TrackGraph([[[2.30, 48.90], [2.31, 48.90], [2.32, 48.90]], [[2.31, 48.89], [2.31, 48.89973]]]);
  const p = g.path([2.30, 48.90], [2.31, 48.89], 'a', 'b');
  assert.ok(p, 'chemin trouvé d\'une branche à l\'autre');
});

test('graphe : recolle les tronçons et suit la voie', () => {
  const g = new TrackGraph([[[2.30, 48.85], [2.31, 48.86]], [[2.31, 48.86000005], [2.32, 48.85]]]);
  const p = g.path([2.30, 48.85], [2.32, 48.85], 'a', 'b');
  assert.ok(p && p.length === 3, 'passe par le sommet');
  assert.ok(dist(p[1], [2.31, 48.86]) < 5);
});

test('courbe en S inverse', () => {
  for (const f of [0, 0.1, 0.5, 0.9, 1]) {
    const u = easeInv(f), s = u * u * (3 - 2 * u);
    assert.ok(Math.abs(s - f) < 1e-9);
  }
});

test('chaîne complète : SIRI -> état -> positions', async () => {
  const ref = await loadRef();
  assert.equal(ref.lines.get('C01742').label, 'RER A');
  assert.ok(!ref.lines.has('C09999'), 'bus exclus');
  assert.ok(ref.graphs.has('C01742') && !ref.graphs.has('C01371'));
  const now = 1_800_000_000;
  const store = new JourneyStore();
  store.merge(parseEstimatedTimetable(makeSiri(now - 120)), now - 120);
  store.merge(parseEstimatedTimetable(makeSiri(now)), now);
  const st = buildState(store, ref, { modes: MODES, now });
  assert.ok(st.journeys.length > 10, 'des trajets');
  assert.ok(st.stats.segTrack > 0 && st.stats.segStraight > 0, 'voies RER + segments droits métro');
  assert.equal(st.stats.unknownStops, 0);
  const rerSeg = Object.entries(st.segments).find(([k]) => k.startsWith('C01742'))[1];
  assert.ok(rerSeg.length > 5, 'le RER suit le tracé courbe');
  let moving = 0, total = 0;
  for (const j of st.journeys) {
    const tr = buildTrack(j, st.stops, st.segments);
    for (let i = 1; i < tr.ts.length; i++) assert.ok(tr.ts[i] >= tr.ts[i - 1]);
    const p = positionAt(tr, 0);
    if (p) { total++; if (p.moving) moving++; assert.ok(p.pos[1] > 48.8 && p.pos[1] < 48.95); }
  }
  assert.ok(total > 5 && moving > 2, `${total} trains, ${moving} en mouvement`);
  const net = buildNetwork(ref, MODES);
  assert.ok(net.lines.find((l) => l.id === 'C01742').paths.length === 5);
});

test('le store garde les arrêts passés entre deux appels', () => {
  const s = new JourneyStore();
  const mk = (stops) => [{ id: 'x', lineId: 'C01742', calls: stops.map(([stop, t]) => ({ stop, arr: t, dep: t + 30 })) }];
  s.merge(mk([['1', 100], ['2', 300], ['3', 500]]), 50);
  s.merge(mk([['3', 520]]), 400);
  const c = s.map.get('x').calls;
  assert.deepEqual(c.map((x) => x.stop), ['1', '2', '3']);
  assert.equal(c[2].arr, 520);
  // un arrêt à venir que le nouvel appel n'annonce plus (supprimé, ou rame réattribuée) disparaît
  s.merge(mk([['3', 530], ['5', 700]]), 450);
  assert.deepEqual(s.map.get('x').calls.map((x) => x.stop), ['1', '2', '3', '5']);
  s.merge(mk([['4', 650]]), 600);
  assert.deepEqual(s.map.get('x').calls.map((x) => x.stop), ['1', '2', '3', '4'], "l'ancien arrêt 5 n'est pas réinjecté");
});

test('le store remplace les rames reconstruites au lieu de les accumuler', () => {
  const s = new JourneyStore();
  const r = (id, t) => ({ id, lineId: 'C01371', rebuilt: true, calls: [{ stop: '1', arr: t, dep: t + 20 }, { stop: '2', arr: t + 120, dep: t + 140 }] });
  s.merge([r('a', 1000), r('b', 1200)], 900);
  s.merge([r('a', 1010), r('c', 1210)], 960); // « b » réattribuée sous l'identifiant « c »
  assert.deepEqual([...s.map.keys()].sort(), ['a', 'c'], 'pas de fantôme « b »');
});
