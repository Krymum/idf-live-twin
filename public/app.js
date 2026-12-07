// IDF Live Twin — rendu 3D (MapLibre + deck.gl).
import { buildTrack, positionAt } from '/js/motion.js';
import { trainMesh, STOCK, stockOf, displayScale } from '/js/train-mesh.js';

{
const { MapboxOverlay, PathLayer, ScatterplotLayer, SimpleMeshLayer, TripsLayer, TextLayer } = deck;
const $ = (id) => document.getElementById(id);
const qs = new URLSearchParams(location.search);

// ---------- Carte de fond ----------
const DARK = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const BLANK = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#070b14' } }] };
const map = new maplibregl.Map({
  container: 'map', style: qs.has('offline') ? BLANK : DARK,
  center: [2.3488, 48.8566], zoom: 11.3, pitch: 58, bearing: -18, maxPitch: 78,
  attributionControl: { compact: true, customAttribution: 'Données temps réel © Île-de-France Mobilités (PRIM) · Licence Mobilités' },
});
let styleOk = qs.has('offline');
map.on('style.load', () => { styleOk = true; addBuildings(); });
setTimeout(() => { if (!styleOk) { console.warn('Fond de carte indisponible, mode nuit simple'); map.setStyle(BLANK); } }, 9000);

function addBuildings() {
  if (map.getSource('ofm') || qs.has('offline')) return;
  try {
    map.addSource('ofm', { type: 'vector', url: 'https://tiles.openfreemap.org/planet' });
    const firstLabel = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    const h = ['coalesce', ['get', 'render_height'], 12];
    map.addLayer({
      id: 'b3d', type: 'fill-extrusion', source: 'ofm', 'source-layer': 'building', minzoom: 12.5,
      paint: {
        'fill-extrusion-color': ['interpolate', ['linear'], h, 0, '#121a29', 40, '#1a253a', 150, '#26385a'],
        'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 12.5, 0, 13.5, h],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.82,
      },
    }, firstLabel);
  } catch (e) { console.warn('Bâtiments 3D indisponibles', e); }
}

// ---------- Matériel roulant ----------
// Une couche par type de rame (RER court/long, Transilien court/long, métro, tram) : chacune son maillage.
const MESHES = Object.fromEntries(Object.entries(STOCK).map(([k, s]) => [k, trainMesh(s)]));
const STOCK_KEY = new Map(Object.entries(STOCK).map(([k, s]) => [s, k]));
const MODE_NAMES = { rer: 'RER', train: 'Transilien', metro: 'Métro', tram: 'Tram' };
const MODE_ORDER = ['rer', 'train', 'metro', 'tram', 'other'];
const HEADLIGHT = [255, 240, 205], TAILLIGHT = [255, 38, 54], WINDOW_LIGHT = [255, 232, 186];

// ---------- État ----------
const S = {
  network: null, lines: new Map(), state: null, tracks: [], offset: 0, epoch: null, etag: null,
  modes: new Set(['rer', 'train', 'metro', 'tram']), focus: new Set(),
  query: { raw: '', lines: new Set(), words: [] }, status: 'all', matches: null, stationHits: [],
  selected: null, follow: false, cine: false, cineUntil: 0,
  speed: 1, shift: 0, anchorReal: performance.now() / 1000, anchorT: null,
  trains: [], listTick: 0, visibleSig: '',
};
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const fmtTime = (abs) => new Date(abs * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const liveNow = () => Date.now() / 1000 + S.offset;
function simNow() {
  const real = performance.now() / 1000;
  if (S.anchorT == null) S.anchorT = liveNow();
  return S.anchorT + (real - S.anchorReal) * S.speed;
}
function setClock(t) { S.anchorT = t; S.anchorReal = performance.now() / 1000; }
const visibleLine = (line) => line && S.modes.has(line.mode) && (!S.focus.size || S.focus.has(line.id));
const inkOn = (rgb) => ((rgb[0] * 0.3 + rgb[1] * 0.59 + rgb[2] * 0.11) > 150 ? '#111' : '#fff');
const filtering = () => S.query.lines.size > 0 || S.query.words.length > 0 || S.status !== 'all';

// ---------- Données ----------
async function loadNetwork() {
  for (;;) {
    try {
      const r = await fetch('/api/network');
      if (r.ok) { S.network = await r.json(); break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 2000));
  }
  for (const l of S.network.lines) {
    l.rgb = hexToRgb(l.color);
    l.body = l.rgb.map((c) => Math.round(c + (255 - c) * 0.25)); // caisse éclaircie : lisible même pour M14 ou RER B la nuit
    l.key = normTxt(l.name).replace(/\s/g, '');
    S.lines.set(l.id, l);
  }
  S.netPaths = S.network.lines.flatMap((l) => l.paths.map((p) => ({ path: p, line: l })));
  buildChips();
}

// Les tracks sont horodatés par rapport à une époque fixe (S.epoch, le t0 du premier état reçu) et gardés
// d'un état à l'autre : seuls les trajets dont les horaires ont changé sont reconstruits. Avec ~1 500 trajets,
// tout reconstruire coûte ~50 ms (une saccade) et force deck.gl à réenvoyer ~350 000 points au GPU.
const trackCache = new Map(); // id -> { sig, item }

async function loadState() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store', headers: S.etag ? { 'If-None-Match': S.etag } : {} });
    if (r.status === 304) return; // rien de neuf depuis le dernier appel PRIM
    const st = await r.json();
    renderStatus(st.feed);
    if (!r.ok) return;
    S.etag = r.headers.get('ETag');
    S.offset = st.serverTime - Date.now() / 1000;
    if (S.speed === 1 && S.shift === 0) setClock(liveNow());
    S.epoch ??= st.t0;
    const shift = st.t0 - S.epoch;
    const sh = (t) => (t == null ? null : t + shift);
    S.state = st;
    let changed = trackCache.size !== st.journeys.length;
    const seen = new Set(), tracks = [];
    for (const j of st.journeys) {
      const line = S.lines.get(j.l);
      if (!line) continue;
      seen.add(j.id);
      const c = j.c.map(([stop, arr, dep, delay, platform]) => [stop, sh(arr), sh(dep), delay, platform]);
      const sig = c.join(';') + '|' + j.s.join(';');
      const jj = { ...j, c };
      let hit = trackCache.get(j.id);
      if (!hit || hit.sig !== sig || hit.item.line !== line) {
        let tr;
        try { tr = buildTrack(jj, st.stops, st.segments); } catch { continue; }
        hit = { sig, item: { j: jj, line, tr, stock: stockOf(line.mode, j.f) } };
        trackCache.set(j.id, hit);
        changed = true;
      } else { hit.item.j = jj; hit.item.stock = stockOf(line.mode, j.f); } // destination, longueur… sans toucher au tracé
      hit.item.destW = words(j.d);
      tracks.push(hit.item);
    }
    for (const id of trackCache.keys()) if (!seen.has(id)) { trackCache.delete(id); changed = true; }
    S.tracks = tracks;
    if (changed || !S.segData) {
      // Interstations réellement parcourues : dessinées aussi, utile quand une ligne n'a pas de tracé publié.
      S.segData = Object.entries(st.segments).map(([k, path]) => ({ path, line: S.lines.get(k.split('|')[0]) })).filter((d) => d.line);
      S.stations = Object.entries(st.stops).map(([id, s]) => ({ id, pos: [s[0], s[1]], name: s[2] }));
      S.layersDirty = true;
    }
    refreshMatches();
    $('loading').classList.add('gone');
  } catch (e) { renderStatus({ ok: false, error: 'Serveur injoignable' }); }
}

function renderStatus(feed = {}) {
  const el = $('status');
  el.className = 'status ' + (feed.source === 'fixtures' ? 'demo' : feed.ok ? 'ok' : feed.error ? 'err' : '');
  let txt = 'Connexion…';
  if (feed.source === 'fixtures') txt = 'Données de démonstration';
  else if (feed.ok) txt = `Flux PRIM, mis à jour à ${new Date(feed.lastSuccess).toLocaleTimeString('fr-FR')}`;
  else if (feed.error) txt = feed.error;
  el.lastElementChild.textContent = txt;
  if (feed.error && !S.state) $('loading-text').textContent = feed.error;
}

// ---------- Recherche ----------
// « RER B », « M14 », « métro 7bis », « T3a », « B » seul → lignes ; le reste → gares et destinations
// (chaque mot doit commencer un mot du nom : « chat hal » trouve « Châtelet - Les Halles »).
function normTxt(s) { return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
function words(s) { const n = normTxt(s); return n ? n.split(' ') : []; }
const MODE_WORDS = { rer: 'rer', metro: 'metro', m: 'metro', tram: 'tram', t: 'tram', train: 'train', transilien: 'train', ligne: null };
const stopWords = new Map();
const stopW = (id) => { let w = stopWords.get(id); if (!w) { w = words(S.state?.stops[id]?.[2]); stopWords.set(id, w); } return w; };
const allIn = (ws, hay) => ws.every((w) => hay.some((h) => h.startsWith(w)));

function parseQuery(raw) {
  const lines = new Set();
  let rest = normTxt(raw).replace(/\b(rer|metro|m|tram|t|train|transilien|ligne)\s?([a-z]|\d{1,2}(?:\s?bis|[ab])?)\b/g, (all, w, name) => {
    const mode = MODE_WORDS[w], nm = name.replace(/\s/g, '');
    let hit = false;
    for (const l of S.lines.values()) {
      const key = l.mode === 'tram' ? l.key.replace(/^t/, '') : l.key;
      if ((!mode || l.mode === mode) && (key === nm || l.key === nm)) { lines.add(l.id); hit = true; }
    }
    return hit ? ' ' : all;
  });
  let ws = rest.split(' ').filter(Boolean);
  if (!lines.size && ws.length === 1) { // « B », « 14 », « t3a » seuls
    for (const l of S.lines.values()) if (l.key === ws[0] && S.modes.has(l.mode)) lines.add(l.id);
    if (lines.size) ws = [];
  }
  return { raw, lines, words: ws.filter((w) => w.length > 1 || /\d/.test(w)) };
}

/** Le train correspond-il ? Renvoie { at } (prochain passage à la gare cherchée) ou null. */
function matchItem(item, tRel) {
  const q = S.query;
  if (q.lines.size && !q.lines.has(item.line.id)) return null;
  if (!q.words.length) return { at: null };
  if (allIn(q.words, item.destW)) return { at: null };
  for (const c of item.tr.calls) if (c.dep >= tRel && allIn(q.words, stopW(c.stop))) return { at: c };
  return null;
}

function refreshMatches() {
  const tRel = simNow() - (S.epoch ?? 0);
  if (!S.query.lines.size && !S.query.words.length) S.matches = null;
  else {
    S.matches = new Map();
    for (const item of S.tracks) { const m = matchItem(item, tRel); if (m) S.matches.set(item.j.id, m); }
  }
  S.stationHits = S.query.words.length && S.query.words.join('').length >= 3 && S.stations
    ? S.stations.filter((s) => allIn(S.query.words, stopW(s.id))).slice(0, 40) : [];
}
/** Après une action de l'utilisateur : correspondances, couches et liste mises à jour tout de suite. */
function applyFilters() { refreshMatches(); S.layersDirty = true; S.listTick = 0; syncClear(); }

$('q').addEventListener('input', (e) => { S.query = parseQuery(e.target.value); applyFilters(); });
$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.target.value = ''; S.query = parseQuery(''); applyFilters(); e.target.blur(); }
  if (e.key === 'Enter') { const first = $('r-list').querySelector('[data-id]'); if (first) openTrain(first.dataset.id); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); $('q').focus(); $('q').select(); }
});

// ---------- Filtres ----------
function buildChips() {
  const counts = {};
  for (const l of S.lines.values()) counts[l.mode] = (counts[l.mode] ?? 0) + 1;
  $('modes').innerHTML = MODE_ORDER.filter((m) => MODE_NAMES[m] && counts[m]).map((m) =>
    `<button type="button" class="chip" data-mode="${m}" aria-pressed="${S.modes.has(m)}">${MODE_NAMES[m]} <b class="num" data-count="${m}">0</b></button>`).join('');
  const lines = [...S.lines.values()].filter((l) => MODE_NAMES[l.mode] && (l.paths.length || l.mode === 'rer' || l.mode === 'metro'))
    .sort((a, b) => MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode) || a.name.localeCompare(b.name, 'fr', { numeric: true }));
  $('lines').replaceChildren(...lines.map((l) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ln' + (l.mode === 'metro' ? ' round' : ''); b.dataset.line = l.id;
    b.textContent = l.name; b.title = l.label; b.setAttribute('aria-pressed', 'false');
    b.style.background = l.color; b.style.color = inkOn(l.rgb);
    return b;
  }));
}
$('modes').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mode]'); if (!b) return;
  const m = b.dataset.mode;
  S.modes.has(m) ? S.modes.delete(m) : S.modes.add(m);
  b.setAttribute('aria-pressed', S.modes.has(m));
  S.layersDirty = true; S.listTick = 0; syncClear();
});
$('lines').addEventListener('click', (e) => {
  const b = e.target.closest('[data-line]'); if (!b) return;
  const id = b.dataset.line;
  S.focus.has(id) ? S.focus.delete(id) : S.focus.add(id);
  b.setAttribute('aria-pressed', S.focus.has(id));
  $('lines').classList.toggle('focus', S.focus.size > 0);
  S.layersDirty = true; S.listTick = 0; syncClear();
});
$('status-filter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-status]'); if (!b) return;
  S.status = b.dataset.status;
  for (const x of $('status-filter').children) x.setAttribute('aria-pressed', x === b);
  applyFilters();
});
function syncClear() {
  $('r-clear').hidden = !(filtering() || S.focus.size || S.modes.size < 4);
}
$('r-clear').addEventListener('click', () => {
  $('q').value = ''; S.query = parseQuery('');
  S.status = 'all'; for (const x of $('status-filter').children) x.setAttribute('aria-pressed', x.dataset.status === 'all');
  S.focus.clear(); for (const b of $('lines').children) b.setAttribute('aria-pressed', 'false');
  $('lines').classList.remove('focus');
  S.modes = new Set(['rer', 'train', 'metro', 'tram']);
  for (const b of $('modes').children) b.setAttribute('aria-pressed', 'true');
  applyFilters();
});

const statusOk = (t) => S.status === 'all' || (S.status === 'late' ? t.delay > 120 : S.status === 'moving' ? t.moving : !t.moving);

// ---------- Liste des trains ----------
const STATUS_LABEL = { all: '', late: 'en retard', moving: 'en marche', stopped: 'à quai' };
function nameOf(stop) { return S.state.stops[stop]?.[2] ?? stop; }
const inMin = (dt) => (dt < 45 ? 'maintenant' : `dans ${Math.round(dt / 60)} min`);

function renderList(tRel) {
  const rows = S.trains.filter((t) => statusOk(t));
  const atStation = S.query.words.length && rows.some((t) => S.matches?.get(t.item.j.id)?.at);
  // Tri déterministe (l'identifiant départage) : la liste ne doit pas bouger sous le pointeur sans raison.
  const byId = (a, b) => (a.item.j.id < b.item.j.id ? -1 : 1);
  const lateMin = (t) => Math.round(t.delay / 60); // à la minute près, comme affiché
  rows.sort(atStation
    ? (a, b) => (S.matches.get(a.item.j.id)?.at?.arr ?? 1e12) - (S.matches.get(b.item.j.id)?.at?.arr ?? 1e12) || byId(a, b)
    : (a, b) => lateMin(b) - lateMin(a) || MODE_ORDER.indexOf(a.item.line.mode) - MODE_ORDER.indexOf(b.item.line.mode) || byId(a, b));
  const n = rows.length;
  const what = `${n} train${n > 1 ? 's' : ''}${STATUS_LABEL[S.status] ? ' ' + STATUS_LABEL[S.status] : ''}`;
  $('r-count').textContent = n ? `${what}, ${atStation ? 'par heure de passage' : 'les plus en retard d’abord'}` : '';
  const list = $('r-list');
  if (!n) {
    rowEls.clear();
    list.replaceChildren(note('empty', S.state ? 'Aucun train ne correspond. Essaie un nom de gare, une destination ou « RER B ».' : 'Chargement des trains…'));
    return;
  }
  // Rendu par clé : chaque train garde SON élément d'une seconde à l'autre (sinon un clic commencé
  // sur une ligne se termine sur un élément remplacé et se perd). On ne touche qu'au texte qui change.
  const MAX = 60, keep = new Set(), order = [];
  for (const t of rows.slice(0, MAX)) {
    const { j, line, tr } = t.item, m = S.matches?.get(j.id);
    const next = tr.calls.find((c) => c.arr > tRel) ?? tr.calls.at(-1);
    const here = tr.calls.find((c) => c.arr <= tRel && c.dep >= tRel);
    let sub;
    if (m?.at) sub = `à ${nameOf(m.at.stop)} ${inMin(m.at.arr - tRel)}${m.at.platform ? `, voie ${m.at.platform}` : ''}`;
    else if (here) sub = `à quai à ${nameOf(here.stop)}`;
    else sub = `vers ${nameOf(next.stop)}, ${inMin(next.arr - tRel)}`;
    let r = rowEls.get(j.id);
    if (!r || r.line !== line) { r = makeRow(j.id, line); rowEls.set(j.id, r); }
    setText(r.dest, j.d || line.label);
    setText(r.sub, sub);
    setText(r.late, t.delay > 60 ? `+${Math.round(t.delay / 60)} min` : '');
    if (r.btn.hasAttribute('aria-current') !== (j.id === S.selected)) r.btn.toggleAttribute('aria-current', j.id === S.selected);
    keep.add(j.id); order.push(r.li);
  }
  for (const id of rowEls.keys()) if (!keep.has(id)) rowEls.delete(id);
  if (n > MAX) order.push(note('more', `et ${n - MAX} autres : précise la recherche pour les voir`));
  // Ne réordonne que si l'ordre a changé (déplacer un nœud ne casse pas un clic en cours, le remplacer si).
  const cur = list.children;
  if (cur.length !== order.length || order.some((el, i) => cur[i] !== el)) list.replaceChildren(...order);
}
const rowEls = new Map(); // id -> { li, btn, dest, sub, late, line }
const setText = (el, s) => { if (el.textContent !== s) el.textContent = s; };
function note(cls, text) { const li = document.createElement('li'); li.className = cls; li.textContent = text; return li; }
function makeRow(id, line) {
  const li = document.createElement('li');
  li.innerHTML = `<button type="button" class="row"><span class="ln${line.mode === 'metro' ? ' round' : ''}"></span>
    <span class="row-main"><strong></strong><small></small></span><span class="late"></span></button>`;
  const btn = li.firstElementChild, badge = btn.firstElementChild;
  btn.dataset.id = id;
  badge.textContent = line.name; badge.style.background = line.color; badge.style.color = inkOn(line.rgb);
  return { li, btn, line, dest: btn.querySelector('strong'), sub: btn.querySelector('small'), late: btn.querySelector('.late') };
}
$('r-list').addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) openTrain(b.dataset.id); });

function openTrain(id) {
  const t = S.trains.find((x) => x.item.j.id === id);
  if (!t) return;
  if (S.cine) $('btn-cine').click();
  select(id);
  S.follow = true; $('d-follow').setAttribute('aria-pressed', true);
  map.flyTo({ center: t.pos, zoom: Math.max(map.getZoom(), 14.8), pitch: 62, duration: 1400, essential: true });
  S.flyingUntil = performance.now() + 1500;
  S.listTick = 0;
}

// ---------- Temps ----------
function setShift(min) {
  S.shift = min; $('t-range').value = min;
  setClock(liveNow() + min * 60);
  $('t-label').textContent = min === 0 ? 'maintenant' : `${min > 0 ? '+' : ''}${min} min`;
  $('t-live').classList.toggle('on', min === 0 && S.speed === 1);
}
$('t-range').addEventListener('input', (e) => setShift(+e.target.value));
$('t-live').addEventListener('click', () => { setSpeed(1); setShift(0); });
document.querySelector('.speed').addEventListener('click', (e) => {
  const b = e.target.closest('[data-speed]'); if (b) setSpeed(+b.dataset.speed);
});
function setSpeed(v) {
  setClock(simNow()); S.speed = v;
  for (const b of document.querySelectorAll('.speed button')) b.classList.toggle('on', +b.dataset.speed === v);
  $('t-live').classList.toggle('on', v === 1 && S.shift === 0);
}

// ---------- Caméra ----------
$('btn-3d').addEventListener('click', (e) => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
  e.currentTarget.setAttribute('aria-pressed', on);
  map.easeTo({ pitch: on ? 58 : 0, duration: 900 });
});
$('btn-cine').addEventListener('click', (e) => {
  S.cine = !S.cine; S.cineUntil = 0;
  e.currentTarget.setAttribute('aria-pressed', S.cine);
  if (!S.cine) { S.follow = false; map.easeTo({ zoom: 11.3, pitch: 58, duration: 1500 }); }
});
map.on('dragstart', () => { if (S.cine) $('btn-cine').click(); S.follow = false; $('d-follow').setAttribute('aria-pressed', false); });

// ---------- Détail d'un train ----------
function select(id) {
  S.selected = id;
  if (!id) S.selInfo = null;
  $('detail').hidden = !id;
  if (!id) { S.follow = false; $('d-follow').setAttribute('aria-pressed', false); }
  S.listTick = 0;
}
$('d-close').addEventListener('click', () => select(null));
$('d-follow').addEventListener('click', (e) => {
  S.follow = !S.follow; e.currentTarget.setAttribute('aria-pressed', S.follow);
  if (S.follow) map.easeTo({ zoom: 14.6, pitch: 64, duration: 1200 });
});

function renderDetail(t, tRel) {
  const { j, line, tr, stock } = t.item, t0 = S.epoch;
  const badge = $('d-badge');
  badge.textContent = line.name; badge.style.background = line.color; badge.style.color = inkOn(line.rgb);
  $('d-dest').textContent = j.d ? `Vers ${j.d}` : line.label;
  const rame = (line.mode === 'rer' || line.mode === 'train') && j.f ? `, rame ${j.f === 'long' ? 'longue' : 'courte'} (${stock.L} m)` : '';
  $('d-sub').textContent = `${line.label}${rame}${j.m ? `, mission ${j.m}` : ''}`;
  $('detail').style.setProperty('--c', line.color);
  const next = tr.calls.find((c) => c.arr > tRel) ?? tr.calls.at(-1);
  const atStop = tr.calls.find((c) => c.arr <= tRel && c.dep >= tRel);
  const delay = (atStop ?? next).delay;
  const st = $('d-state');
  st.replaceChildren();
  const lead = document.createElement('span');
  // La courbe en S culmine à 1,5 × la vitesse moyenne : on plafonne à la vitesse commerciale maximale du mode.
  const vmax = { rer: 120, train: 140, metro: 80, tram: 60 }[line.mode] ?? 100;
  lead.textContent = atStop ? `À quai à ${nameOf(atStop.stop)}` : t.moving ? `${Math.round(Math.min(vmax, t.speed))} km/h vers ${nameOf(next.stop)}` : `Vers ${nameOf(next.stop)}`;
  const tag = document.createElement('span');
  tag.className = delay > 60 ? 'late' : 'ontime';
  tag.textContent = delay > 60 ? `+${Math.round(delay / 60)} min` : 'à l’heure';
  st.append(lead, tag);
  const from = Math.max(0, tr.calls.indexOf(next) - 2); // deux arrêts passés pour le contexte, puis la suite
  $('d-stops').replaceChildren(...tr.calls.slice(from, from + 14).map((c) => {
    const li = document.createElement('li');
    if (c.dep < tRel) li.className = 'past';
    const n = document.createElement('span'); n.textContent = nameOf(c.stop);
    if (c.platform) { const v = document.createElement('small'); v.textContent = `voie ${c.platform}`; n.append(v); }
    const tm = document.createElement('time'); tm.textContent = fmtTime(t0 + c.arr);
    if (c.delay > 60) { const em = document.createElement('em'); em.textContent = `+${Math.round(c.delay / 60)}`; tm.append(em); }
    li.append(n, tm); return li;
  }));
}

// ---------- Rendu ----------
const overlay = new MapboxOverlay({ interleaved: false, layers: [], getCursor: ({ isHovering }) => (isHovering ? 'pointer' : 'grab') });
map.addControl(overlay);

/** Point à `m` mètres de `p` dans la direction `bearing` (degrés depuis le nord). */
function offset(p, bearing, m, z = 0) {
  const b = (bearing * Math.PI) / 180;
  return [p[0] + (Math.sin(b) * m) / (111320 * Math.cos((p[1] * Math.PI) / 180)), p[1] + (Math.cos(b) * m) / 110540, z];
}

function frame() {
  requestAnimationFrame(frame);
  const tAbs = simNow();
  $('clock').textContent = new Date(tAbs * 1000).toLocaleTimeString('fr-FR');
  if (!S.state || !S.network) return;
  const tRel = tAbs - S.epoch; // temps des tracks : relatifs à l'époque fixe, pas au t0 de chaque état
  const z = map.getZoom();
  const scales = new Map([...STOCK_KEY.keys()].map((s) => [s, displayScale(s, z)]));
  const trains = [], counts = {}, byStock = {}, lights = [];
  let late = 0, delaySum = 0, sel = null;
  for (const item of S.tracks) {
    const p = positionAt(item.tr, tRel);
    if (!p) continue;
    counts[item.line.mode] = (counts[item.line.mode] ?? 0) + 1;
    if (!visibleLine(item.line)) continue;
    if (S.matches && !S.matches.has(item.j.id)) continue;
    const next = item.tr.calls.find((c) => c.dep >= tRel);
    const d = next?.delay ?? 0;
    const o = { item, ...p, delay: d };
    if (!statusOk(o)) continue;
    if (d > 120) late++;
    delaySum += Math.max(0, d);
    trains.push(o);
    if (item.j.id === S.selected) sel = o;
    const sc = scales.get(item.stock), key = STOCK_KEY.get(item.stock);
    o.scale = sc;
    (byStock[key] ??= []).push(o);
    // Feux : blancs à l'avant, rouges à l'arrière (comme la nuit sur le réseau)
    const half = sc[0] * 0.5, hz = sc[2] * 0.32;
    lights.push({ p: offset(p.pos, p.bearing, half, hz), c: HEADLIGHT, front: true }, { p: offset(p.pos, p.bearing, -half, hz), c: TAILLIGHT, front: false });
  }
  S.trains = trains;
  // Statistiques (4 fois par seconde suffit)
  if (!S.statTick || tAbs - S.statTick > 0.25 || tAbs < S.statTick) {
    S.statTick = tAbs;
    $('s-total').textContent = trains.length;
    $('s-late').textContent = late;
    $('s-avg').textContent = trains.length ? `${(delaySum / trains.length / 60).toFixed(1).replace('.', ',')}′` : '–';
    for (const el of document.querySelectorAll('[data-count]')) el.textContent = counts[el.dataset.count] ?? 0;
    if (sel) renderDetail(sel, tRel);
  }
  // Liste et correspondances (1 fois par seconde)
  const now = performance.now();
  if (now - S.listTick > 1000) {
    S.listTick = now;
    if (S.query.words.length) refreshMatches(); // « prochain passage à la gare » glisse avec le temps
    renderList(tRel);
    // Traînées : seulement celles des trains affichés quand un filtre est actif ; on ne renvoie les
    // données au GPU que si l'ensemble des trains affichés a changé.
    const sig = filtering() ? trains.map((t) => t.item.j.id).join() : '';
    if (sig !== S.visibleSig) { S.visibleSig = sig; S.layersDirty = true; }
  }
  // Caméra
  if (S.cine && (!sel || tAbs > S.cineUntil || !sel.moving && tAbs > S.cineUntil - 5)) {
    const pool = trains.filter((t) => t.moving && (t.item.line.mode === 'rer' || t.item.line.mode === 'train'));
    const pick = (pool.length ? pool : trains)[Math.floor(Math.random() * Math.max(1, (pool.length ? pool : trains).length))];
    if (pick) {
      select(pick.item.j.id); S.follow = true; S.cineUntil = tAbs + 18 * S.speed;
      map.flyTo({ center: pick.pos, zoom: 15.2, pitch: 68, bearing: pick.bearing - 30, duration: 2600, essential: true });
      S.flyingUntil = performance.now() + 2700;
      return;
    }
  }
  if (sel && S.follow && !(S.flyingUntil > performance.now())) {
    map.jumpTo({ center: sel.pos, bearing: S.cine ? map.getBearing() + 0.04 : map.getBearing() });
  }
  // Rames RATP reconstruites : ~20 % changent d'identifiant à chaque appel PRIM. Si le train suivi disparaît,
  // on reprend la rame de même ligne et même destination qui est au même endroit.
  if (S.selected && !sel && S.selInfo) {
    const { l, d, pos } = S.selInfo;
    let best = null, bd = 400;
    for (const t of trains) {
      if (t.item.line.id !== l || t.item.j.d !== d) continue;
      const m = Math.hypot((t.pos[0] - pos[0]) * 73000, (t.pos[1] - pos[1]) * 111000);
      if (m < bd) { bd = m; best = t; }
    }
    if (best) { S.selected = best.item.j.id; sel = best; S.listTick = 0; }
  }
  if (sel) S.selInfo = { l: sel.item.line.id, d: sel.item.j.d, pos: sel.pos };
  if (S.selected && !sel && !S.cine) select(null);

  const dim = S.focus.size > 0 || S.query.lines.size > 0;
  const lit = (id) => S.focus.has(id) || S.query.lines.has(id);
  if (S.layersDirty) {
    S.layersDirty = false;
    const shown = new Set(trains.map((t) => t.item.j.id));
    S.trailData = S.tracks.filter((t) => visibleLine(t.line) && (!filtering() || shown.has(t.j.id)));
    S.netData = S.netPaths.filter((p) => S.modes.has(p.line.mode));
    S.segVis = S.segData.filter((p) => !p.line.paths.length && visibleLine(p.line));
    S.litKey = [...S.focus, ...S.query.lines].join();
  }
  const near = z > 13;
  overlay.setProps({
    layers: [
      new PathLayer({
        id: 'tracks-glow', data: S.netData, getPath: (d) => d.path, widthUnits: 'pixels', getWidth: 7,
        getColor: (d) => [...d.line.rgb, dim && !lit(d.line.id) ? 6 : 38],
        updateTriggers: { getColor: S.litKey }, parameters: { depthTest: false },
      }),
      new PathLayer({
        id: 'tracks', data: S.netData, getPath: (d) => d.path, widthUnits: 'pixels', getWidth: 1.6,
        getColor: (d) => [...d.line.rgb, dim && !lit(d.line.id) ? 40 : 170],
        updateTriggers: { getColor: S.litKey }, parameters: { depthTest: false },
      }),
      new PathLayer({
        id: 'segments', data: S.segVis, getPath: (d) => d.path, widthUnits: 'pixels', getWidth: 1.6,
        getColor: (d) => [...d.line.rgb, 150], parameters: { depthTest: false },
      }),
      new ScatterplotLayer({
        id: 'stations', data: S.stations, getPosition: (d) => d.pos, radiusUnits: 'pixels', getRadius: near ? 3.5 : 2,
        getFillColor: [7, 11, 20, 255], getLineColor: [230, 237, 247, 200], stroked: true, lineWidthUnits: 'pixels', getLineWidth: 1.2,
        updateTriggers: { getRadius: near }, parameters: { depthTest: false },
      }),
      S.stationHits.length && new ScatterplotLayer({
        id: 'station-hits', data: S.stationHits, getPosition: (d) => d.pos, radiusUnits: 'pixels', getRadius: 11,
        filled: false, stroked: true, getLineColor: [255, 255, 255, 230], lineWidthUnits: 'pixels', getLineWidth: 2, parameters: { depthTest: false },
      }),
      (z > 13.6 || S.stationHits.length) && new TextLayer({
        id: 'station-names', data: z > 13.6 ? S.stations : S.stationHits, getPosition: (d) => d.pos, getText: (d) => d.name, characterSet: 'auto',
        getSize: 12, getColor: [200, 210, 225, 220], getPixelOffset: [0, -16], fontFamily: 'Barlow, sans-serif',
        outlineWidth: 2, outlineColor: [7, 11, 20, 255], fontSettings: { sdf: true }, parameters: { depthTest: false },
      }),
      new TripsLayer({
        id: 'trails', data: S.trailData, getPath: (d) => d.tr.path, getTimestamps: (d) => d.tr.ts,
        getColor: (d) => d.line.rgb, widthUnits: 'pixels', getWidth: near ? 3 : 4, opacity: 0.8, capRounded: true, jointRounded: true,
        trailLength: 300, currentTime: tRel, fadeTrail: true, parameters: { depthTest: false },
      }),
      !near && new ScatterplotLayer({ // halo : repère les trains quand ils sont petits à l'écran
        id: 'halo', data: trains, getPosition: (d) => d.pos, radiusUnits: 'pixels', getRadius: 8,
        getFillColor: (d) => [...d.item.line.rgb, 45], parameters: { depthTest: false },
      }),
      sel && new ScatterplotLayer({ // sélection : anneau au sol à l'échelle de la rame, qui ne la masque pas
        id: 'selected', data: [sel], getPosition: (d) => d.pos, radiusUnits: 'meters', getRadius: (d) => d.scale[0] * 0.62,
        radiusMinPixels: 16, filled: true, getFillColor: [...sel.item.line.rgb, 28], stroked: true,
        lineWidthUnits: 'pixels', getLineWidth: 1.5, getLineColor: [255, 255, 255, 190],
      }),
      ...Object.entries(byStock).flatMap(([key, data]) => {
        const common = {
          data, getPosition: (d) => d.pos, getOrientation: (d) => [0, 90 - d.bearing, 0], getScale: (d) => d.scale,
        };
        return [
          new SimpleMeshLayer({ // caisse : couleur de la ligne, éclaircie pour ressortir sur la carte de nuit
            ...common, id: 'trains-' + key, mesh: MESHES[key].body, _useMeshColors: true, pickable: true,
            getColor: (d) => d.item.line.body,
            material: { ambient: 0.62, diffuse: 0.6, shininess: 48, specularColor: [200, 210, 230] },
            onClick: ({ object }) => { if (object) { select(object.item.j.id); if (S.cine) $('btn-cine').click(); } },
          }),
          new SimpleMeshLayer({ // bandeau vitré éclairé de l'intérieur
            ...common, id: 'windows-' + key, mesh: MESHES[key].windows, getColor: WINDOW_LIGHT,
            material: { ambient: 0.95, diffuse: 0.15, shininess: 0, specularColor: [0, 0, 0] },
          }),
        ];
      }),
      new ScatterplotLayer({ // lueur des phares
        id: 'light-glow', data: lights, getPosition: (d) => d.p, radiusUnits: 'pixels',
        getRadius: (d) => (d.front ? (near ? 9 : 5) : (near ? 5 : 3)), getFillColor: (d) => [...d.c, d.front ? 55 : 45],
        updateTriggers: { getRadius: near }, parameters: { depthTest: false },
      }),
      new ScatterplotLayer({
        id: 'lights', data: lights, getPosition: (d) => d.p, radiusUnits: 'pixels',
        getRadius: (d) => (d.front ? (near ? 2.6 : 1.6) : (near ? 2 : 1.2)), getFillColor: (d) => [...d.c, 255],
        updateTriggers: { getRadius: near }, parameters: { depthTest: false },
      }),
    ].filter(Boolean),
  });
}

if (qs.has('debug')) window.idf = { map, S }; // inspection et captures automatisées

// ---------- Démarrage ----------
let started = false;
map.on('style.load', async () => {
  if (started) return;
  started = true;
  await loadNetwork();
  await loadState();
  setInterval(loadState, 20_000);
  requestAnimationFrame(frame);
});
map.on('click', (e) => {
  const picked = overlay.pickObject({ x: e.point.x, y: e.point.y, radius: 6 });
  if (!picked) select(null);
});
}
