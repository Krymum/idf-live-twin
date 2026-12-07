// IDF Live Twin — serveur. Zéro dépendance : Node 20+.
// La clé PRIM reste ici, côté serveur ; le navigateur ne la voit jamais.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnv } from './env.js';
import { loadReferentials } from './referentials.js';
import { PRIM_URL, parseEstimatedTimetable, JourneyStore, buildState, buildNetwork } from './realtime.js';
import { rebuildRatpJourneys } from './rebuild.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(path.join(ROOT, '.env'));

const CACHE = path.join(ROOT, 'data/cache');
const LAST_RAW = path.join(CACHE, 'prim-last.json.gz');
const PORT = +(process.env.PORT ?? 5177);
const KEY = (process.env.PRIM_API_KEY ?? '').trim();
const REFRESH = Math.max(60, +(process.env.REFRESH_SECONDS ?? 60)); // 1 440 appels/jour par défaut (quota PRIM : 1 500)
const MODES = new Set((process.env.MODES ?? 'rer,train,metro,tram').split(',').map((s) => s.trim()));
const FIXTURES = process.env.DATA_SOURCE === 'fixtures' || process.argv.includes('--demo');

const log = (...a) => console.log(new Date().toLocaleTimeString('fr-FR'), ...a);
const feed = { ok: false, lastPoll: null, lastSuccess: null, error: null, journeys: 0, bytes: 0, polls: 0 };
const store = new JourneyStore();
const rebuildMemory = {}; // identifiants stables des rames RATP reconstruites, d'un appel à l'autre
let ref = null, network = null, stateCache = null;

async function poll() {
  feed.lastPoll = Date.now();
  feed.polls++;
  try {
    let json;
    if (FIXTURES) {
      const { makeSiri } = await import(pathToFileURL(path.join(ROOT, 'test/fixtures/siri.js')).href); // file:// requis sous Windows
      json = makeSiri(Date.now() / 1000);
    } else {
      if (!KEY) throw new Error('Clé PRIM absente : ajoute PRIM_API_KEY dans le fichier .env');
      const r = await fetch(`${PRIM_URL}?LineRef=ALL`, {
        headers: { apikey: KEY, Accept: 'application/json' },
        signal: AbortSignal.timeout(90_000),
      });
      if (r.status === 401 || r.status === 403) throw new Error(`Clé refusée par PRIM (HTTP ${r.status}). Vérifie la clé et l'abonnement à l'API « Prochains passages – requête globale ».`);
      if (r.status === 429) throw new Error('Quota PRIM atteint (HTTP 429). Augmente REFRESH_SECONDS.');
      if (!r.ok) throw new Error(`PRIM a répondu HTTP ${r.status}`);
      const text = await r.text();
      feed.bytes = text.length;
      json = JSON.parse(text);
      // Dernière réponse brute gardée pour le diagnostic (npm run sample) sans consommer de quota.
      zlib.gzip(text, (err, gz) => { if (!err) fs.mkdir(CACHE, { recursive: true }, () => fs.writeFile(LAST_RAW, gz, () => {})); });
    }
    // Les courses RATP du flux global mélangent plusieurs rames : on les reconstruit (voir rebuild.js).
    const journeys = rebuildRatpJourneys(parseEstimatedTimetable(json), ref, rebuildMemory);
    store.merge(journeys);
    feed.ok = true; feed.error = null; feed.lastSuccess = Date.now(); feed.journeys = store.map.size;
    stateCache = null;
    const st = ref && buildState(store, ref, { modes: MODES });
    log(`Flux temps réel : ${journeys.length} trajets reçus (dont ${rebuildMemory.rebuilt} rames RATP reconstruites, ` +
      `${rebuildMemory.stable} reconnues), ${store.map.size} en mémoire` +
      (st ? ` · affichés ${st.journeys.length} · arrêts inconnus ${st.stats.unknownStops}/${st.stats.unknownStops + st.stats.knownStops}` +
        ` · interstations sur voie ${st.stats.segTrack}, en ligne droite ${st.stats.segStraight}` : ''));
  } catch (e) {
    feed.ok = false; feed.error = e.message;
    log('⚠', e.message);
  }
  stateCache = null; // nouvel ETag : le navigateur récupère trajets et statut du flux
}

// L'état n'est recalculé qu'après un appel PRIM (ou au bout de 2 min si le flux est en panne, pour faire
// glisser la fenêtre). Entre deux, le navigateur reçoit un 304 grâce à l'ETag : quelques Mo économisés
// à chaque rafraîchissement, et aucune reconstruction côté client.
function getState() {
  if (!ref) return null;
  const now = Date.now() / 1000;
  if (!stateCache || now - stateCache.at > 120) {
    const s = buildState(store, ref, { modes: MODES, now });
    const body = JSON.stringify({ ...s, serverTime: now, feed: publicFeed() });
    stateCache = { at: now, body, etag: `"${feed.polls}-${Math.floor(now)}"`, gz: zlib.gzipSync(body) };
  }
  return stateCache;
}

const publicFeed = () => ({ ...feed, refresh: REFRESH, source: FIXTURES ? 'fixtures' : 'prim' });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const STATIC = {
  '/vendor/maplibre-gl.js': 'node_modules/maplibre-gl/dist/maplibre-gl.js',
  '/vendor/maplibre-gl.css': 'node_modules/maplibre-gl/dist/maplibre-gl.css',
  '/vendor/deck.min.js': 'node_modules/deck.gl/dist.min.js',
};

function send(req, res, status, body, type = 'application/json') {
  const gz = typeof body === 'string' && body.length > 2048 && /gzip/.test(req.headers['accept-encoding'] ?? '');
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(gz ? zlib.gzipSync(body) : body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/api/state') {
    const s = getState();
    if (!s) return send(req, res, 503, JSON.stringify({ loading: true, feed: publicFeed() }));
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', ETag: s.etag };
    if (req.headers['if-none-match'] === s.etag) { res.writeHead(304, headers); return res.end(); }
    const gz = /gzip/.test(req.headers['accept-encoding'] ?? '');
    res.writeHead(200, gz ? { ...headers, 'Content-Encoding': 'gzip' } : headers);
    return res.end(gz ? s.gz : s.body);
  }
  if (p === '/api/network') {
    if (!network) return send(req, res, 503, JSON.stringify({ loading: true }));
    return send(req, res, 200, network);
  }
  if (p === '/api/health') return send(req, res, 200, JSON.stringify({ feed: publicFeed(), referentials: !!ref }));
  let file = STATIC[p] ? path.join(ROOT, STATIC[p]) : path.join(ROOT, 'public', p === '/' ? 'index.html' : p);
  if (!file.startsWith(ROOT)) return send(req, res, 403, 'interdit', 'text/plain');
  fs.readFile(file, (err, buf) => {
    if (err) return send(req, res, 404, 'introuvable', 'text/plain');
    const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
    if (type.startsWith('text/') && buf.length > 2048 && /gzip/.test(req.headers['accept-encoding'] ?? '')) {
      res.writeHead(200, { 'Content-Type': type, 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache' });
      return res.end(zlib.gzipSync(buf));
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

server.listen(PORT, async () => {
  log(`IDF Live Twin → http://localhost:${PORT}`);
  if (!KEY && !FIXTURES) log('⚠ Pas de clé PRIM : copie .env.example en .env et colle ta clé.');
  const fx = path.join(ROOT, 'test/fixtures');
  ref = await loadReferentials(FIXTURES
    ? { log, files: { arrets: `${fx}/arrets.json`, lignes: `${fx}/lignes.json`, traces: `${fx}/traces.geojson` } }
    : { dir: CACHE, log });
  network = JSON.stringify(buildNetwork(ref, MODES));
  await poll();
  setInterval(poll, REFRESH * 1000);
});
