// Référentiels statiques IDFM (open data, sans clé) : arrêts, lignes, tracés.
// Téléchargés une fois puis mis en cache dans data/cache (rafraîchis chaque semaine).
import fs from 'node:fs/promises';
import path from 'node:path';
import { findLonLat } from './geo.js';
import { TrackGraph } from './graph.js';

const ODS = 'https://data.iledefrance-mobilites.fr/api/explore/v2.1/catalog/datasets';
export const SOURCES = {
  arrets: `${ODS}/arrets/exports/json`,
  lignes: `${ODS}/referentiel-des-lignes/exports/json`,
  traces: `${ODS}/traces-du-reseau-ferre-idf/exports/geojson`,
};
const WEEK = 7 * 24 * 3600 * 1000;

// Secours si le référentiel des lignes est indisponible.
const FALLBACK_LINES = [
  ['C01742', 'A', 'rer'], ['C01743', 'B', 'rer'], ['C01727', 'C', 'rer'], ['C01728', 'D', 'rer'], ['C01729', 'E', 'rer'],
  ['C01371', '1', 'metro'], ['C01372', '2', 'metro'], ['C01373', '3', 'metro'], ['C01386', '3bis', 'metro'],
  ['C01374', '4', 'metro'], ['C01375', '5', 'metro'], ['C01376', '6', 'metro'], ['C01377', '7', 'metro'],
  ['C01387', '7bis', 'metro'], ['C01378', '8', 'metro'], ['C01379', '9', 'metro'], ['C01380', '10', 'metro'],
  ['C01381', '11', 'metro'], ['C01382', '12', 'metro'], ['C01383', '13', 'metro'], ['C01384', '14', 'metro'],
  ['C01737', 'H', 'train'], ['C01739', 'J', 'train'], ['C01738', 'K', 'train'], ['C01740', 'L', 'train'],
  ['C01736', 'N', 'train'], ['C01730', 'P', 'train'], ['C01731', 'R', 'train'], ['C01741', 'U', 'train'],
];

// Couleurs officielles, prioritaires sur le référentiel (plus fiables pour l'affichage).
const COLORS = {
  'rer:A': '#E3051C', 'rer:B': '#5291CE', 'rer:C': '#FFCE00', 'rer:D': '#00814F', 'rer:E': '#C04191',
  'metro:1': '#FFCD00', 'metro:2': '#003CA6', 'metro:3': '#837902', 'metro:3BIS': '#6EC4E8', 'metro:4': '#CF009E',
  'metro:5': '#FF7E2E', 'metro:6': '#6ECA97', 'metro:7': '#FA9ABA', 'metro:7BIS': '#6ECA97', 'metro:8': '#E19BDF',
  'metro:9': '#B6BD00', 'metro:10': '#C9910D', 'metro:11': '#704B1C', 'metro:12': '#007852', 'metro:13': '#6EC4E8',
  'metro:14': '#62259D',
  'train:H': '#8D5E2A', 'train:J': '#CEC92B', 'train:K': '#9F9825', 'train:L': '#CEADD2', 'train:N': '#00A88F',
  'train:P': '#F28E42', 'train:R': '#F49FB3', 'train:U': '#B6134C', 'train:V': '#9F9825',
};
const MODE_LABEL = { rer: 'RER', train: 'Transilien', ter: '', metro: 'Métro', tram: 'Tram', other: '' };

export const norm = (s) => String(s ?? '').toUpperCase().normalize('NFD').replace(/[^A-Z0-9]/g, '');

async function cached(name, url, dir, log) {
  const file = path.join(dir, name + '.json');
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs < WEEK) return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {}
  try {
    log(`Téléchargement du référentiel « ${name} »…`);
    const r = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    const json = JSON.parse(text);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, text);
    log(`  ✓ ${name} (${(text.length / 1e6).toFixed(1)} Mo)`);
    return json;
  } catch (e) {
    try { log(`  ✗ ${name} : ${e.message} — on garde l'ancien cache`); return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { log(`  ✗ ${name} indisponible (${e.message})`); return null; }
  }
}

// Référentiel réel (déc. 2026) : transportmode = rail | metro | tram | bus | funicular | cableway,
// transportsubmode = local (RER) | suburbanRailway (Transilien) | regionalRail (TER) | railShuttle (CDGVAL, Orlyval).
function modeOf(r) {
  const tm = String(r.transportmode ?? r.mode ?? '').toLowerCase();
  const sub = String(r.transportsubmode ?? '').toLowerCase();
  const net = String(r.networkname ?? '').toUpperCase();
  const name = String(r.shortname_line ?? r.name_line ?? '');
  if (tm.includes('metro')) return 'metro';
  if (tm.includes('tram')) return 'tram';
  if (tm.includes('rail')) {
    if (sub === 'railshuttle') return 'metro'; // VAL automatiques : roulent comme un métro
    if (sub === 'regionalrail' || net === 'TER') return 'ter';
    return net.includes('RER') || /^[A-E]$/.test(name) ? 'rer' : 'train';
  }
  if (tm.includes('bus')) return 'bus';
  return 'other';
}

// Le référentiel écrit « 3B » / « 7B », l'usage (et nos couleurs) « 3bis » / « 7bis ».
const displayName = (name, mode) => (mode === 'metro' ? name.replace(/^(\d+)B$/i, '$1bis') : name);

function buildLines(raw) {
  const lines = new Map();
  for (const [id, name, mode] of FALLBACK_LINES) lines.set(id, { id, name, mode });
  for (const r of Array.isArray(raw) ? raw : []) {
    const id = String(r.id_line ?? r.idline ?? '').replace(/^.*?(C\d{5}).*$/, '$1');
    if (!/^C\d{5}$/.test(id)) continue;
    const mode = modeOf(r);
    if (mode === 'bus') continue;
    const name = displayName(String(r.shortname_line ?? r.name_line ?? id), mode);
    const hex = String(r.colourweb_hexa ?? '').replace('#', '');
    lines.set(id, { id, name, mode, refColor: /^[0-9a-f]{6}$/i.test(hex) ? '#' + hex : null });
  }
  for (const l of lines.values()) {
    l.color = COLORS[`${l.mode}:${norm(l.name)}`] ?? l.refColor ?? '#9aa7b8';
    l.label = `${MODE_LABEL[l.mode] ?? ''} ${l.name}`.trim();
    delete l.refColor;
  }
  return lines;
}

function candidateKeys(l) {
  const n = norm(l.name), bare = n.replace(/^T/, '');
  switch (l.mode) {
    case 'rer': return ['RER' + n];
    case 'metro': return ['METRO' + n, 'M' + n];
    case 'train': return ['TRAIN' + n, 'TRANSILIEN' + n];
    case 'tram': return ['TRAM' + n, 'TRAM' + bare, 'TRAMT' + bare, 'T' + bare];
    default: return [n];
  }
}

function traceKeys(p) {
  const keys = new Set();
  const add = (s) => s && keys.add(norm(s));
  add(p.res_com); add(p.ligne); add(p.nom_ligne);
  if (p.mode) add(`${p.mode}${p.indice_lig ?? ''}`);
  return keys;
}

// Les tracés portent l'identifiant de ligne (idrefligc = C0xxxx) : c'est la correspondance fiable.
// Le nom (res_com « RER A », « METRO 3bis »…) ne sert que de secours pour d'anciens exports.
function buildTraces(geo, lines) {
  const byId = new Map(), byKey = new Map();
  const push = (m, k, parts) => { if (!m.has(k)) m.set(k, []); m.get(k).push(...parts); };
  for (const f of geo?.features ?? []) {
    const g = f.geometry;
    if (!g) continue;
    const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const p = f.properties ?? {};
    const id = String(p.idrefligc ?? '').match(/C\d{5}/)?.[0];
    if (id) push(byId, id, parts);
    else for (const k of traceKeys(p)) push(byKey, k, parts);
  }
  const out = new Map();
  for (const l of lines.values()) {
    if (byId.has(l.id)) { out.set(l.id, byId.get(l.id)); continue; }
    for (const k of candidateKeys(l)) if (byKey.has(k)) { out.set(l.id, byKey.get(k)); break; }
  }
  return out;
}

/** Arrêts indexés par ArRId (quai, « Q ») et par zone d'arrêt (« zda:<id> », centre des quais de la zone),
 *  pour résoudre aussi bien STIF:StopPoint:Q:<arrid>: que STIF:StopArea:SP:<zdaid>:. */
function buildStops(raw) {
  const stops = new Map(), zones = new Map();
  for (const r of Array.isArray(raw) ? raw : []) {
    const id = String(r.arrid ?? r.ArRId ?? r.id ?? '');
    if (!id) continue;
    const ll = findLonLat(r);
    if (!ll) continue;
    const name = String(r.arrname ?? r.name ?? id);
    stops.set(id, { ll, name });
    const z = r.zdaid ?? r.zdcid;
    if (z == null || r.arrtype === 'bus') continue;
    const zk = 'zda:' + z;
    const acc = zones.get(zk) ?? { x: 0, y: 0, n: 0, name };
    acc.x += ll[0]; acc.y += ll[1]; acc.n++;
    zones.set(zk, acc);
  }
  for (const [k, a] of zones) if (!stops.has(k)) stops.set(k, { ll: [a.x / a.n, a.y / a.n], name: a.name });
  return stops;
}

/** dir : cache disque + téléchargement ; files : chemins locaux ; data : objets déjà chargés (tests). */
export async function loadReferentials({ dir, log = console.log, files, data } = {}) {
  const get = data
    ? async (name) => data[name]
    : files
    ? async (name) => JSON.parse(await fs.readFile(files[name], 'utf8'))
    : (name) => cached(name, SOURCES[name], dir, log);
  const [arrets, lignes, traces] = await Promise.all([get('arrets'), get('lignes'), get('traces')]);
  const lines = buildLines(lignes);
  const stops = buildStops(arrets);
  const traceMap = buildTraces(traces, lines);
  const graphs = new Map();
  for (const [id, ls] of traceMap) graphs.set(id, new TrackGraph(ls));
  log(`Référentiels : ${stops.size} arrêts, ${lines.size} lignes, ${traceMap.size} lignes avec tracé.`);
  return { lines, stops, traces: traceMap, graphs };
}
