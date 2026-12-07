// Graphe des voies d'une ligne : les tracés IDFM sont découpés entre gares et aux fourches,
// on recolle les morceaux (tolérance de quelques mètres) puis on cherche le plus court chemin
// entre deux gares pour que les trains suivent les vraies voies et pas une ligne droite.
import { dist } from './geo.js';

const SNAP_M = 15;
const BRIDGE_M = 80;
const CELL = 0.0003; // ~25-30 m

export class TrackGraph {
  constructor(lineStrings) {
    this.nodes = [];
    this.adj = [];
    this.grid = new Map();
    for (const ls of lineStrings) {
      let prev = -1;
      for (const c of ls) {
        const id = this.#node(c);
        if (prev >= 0 && prev !== id) this.#edge(prev, id);
        prev = id;
      }
    }
    this.#bridgeGaps();
    this.nearestCache = new Map();
    this.pathCache = new Map();
  }

  #cellKey(cx, cy) { return cx + ':' + cy; }

  #node(c) {
    const cx = Math.floor(c[0] / CELL), cy = Math.floor(c[1] / CELL);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const bucket = this.grid.get(this.#cellKey(cx + i, cy + j));
      if (!bucket) continue;
      for (const id of bucket) if (dist(this.nodes[id], c) < SNAP_M) return id;
    }
    const id = this.nodes.length;
    this.nodes.push([+c[0], +c[1]]);
    this.adj.push([]);
    const k = this.#cellKey(cx, cy);
    if (!this.grid.has(k)) this.grid.set(k, []);
    this.grid.get(k).push(id);
    return id;
  }

  /** Certains tracés s'arrêtent à quelques dizaines de mètres de la voie voisine (ex. fourche du
   *  métro 13 : 32 m). On relie chaque extrémité pendante au nœud le plus proche d'une AUTRE
   *  composante, jusqu'à BRIDGE_M, sinon Dijkstra ne trouve aucun chemin d'une branche à l'autre. */
  #bridgeGaps() {
    const n = this.nodes.length, parent = Int32Array.from({ length: n }, (_, i) => i);
    const find = (x) => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
    for (let u = 0; u < n; u++) for (const [v] of this.adj[u]) parent[find(u)] = find(v);
    const R = Math.ceil(BRIDGE_M / 20); // CELL ≈ 22 m en longitude, 33 m en latitude
    for (let u = 0; u < n; u++) {
      if (this.adj[u].length !== 1) continue;
      const c = this.nodes[u], cx = Math.floor(c[0] / CELL), cy = Math.floor(c[1] / CELL);
      let best = -1, bd = BRIDGE_M;
      for (let i = -R; i <= R; i++) for (let j = -R; j <= R; j++) {
        for (const v of this.grid.get(this.#cellKey(cx + i, cy + j)) ?? []) {
          if (find(v) === find(u)) continue;
          const d = dist(c, this.nodes[v]);
          if (d < bd) { bd = d; best = v; }
        }
      }
      if (best >= 0) { this.#edge(u, best); parent[find(u)] = find(best); }
    }
  }

  #edge(a, b) {
    const w = dist(this.nodes[a], this.nodes[b]);
    this.adj[a].push([b, w]);
    this.adj[b].push([a, w]);
  }

  nearest(p, key) {
    if (key && this.nearestCache.has(key)) return this.nearestCache.get(key);
    let best = -1, bd = Infinity;
    for (let i = 0; i < this.nodes.length; i++) {
      const d = dist(this.nodes[i], p);
      if (d < bd) { bd = d; best = i; }
    }
    const res = bd < 600 ? best : -1; // gare trop loin du tracé : on ne s'y accroche pas
    if (key) this.nearestCache.set(key, res);
    return res;
  }

  /** Distances le long des voies depuis un nœud vers tous les autres (Infinity si inaccessible). */
  distancesFrom(s) {
    const d = new Float64Array(this.nodes.length).fill(Infinity);
    d[s] = 0;
    const heap = new MinHeap();
    heap.push(0, s);
    while (heap.size) {
      const [du, u] = heap.pop();
      if (du > d[u]) continue;
      for (const [v, w] of this.adj[u]) if (du + w < d[v]) { d[v] = du + w; heap.push(d[v], v); }
    }
    return d;
  }

  /** Chemin le long des voies entre deux points, ou null si rien de crédible. */
  path(a, b, keyA, keyB) {
    const ck = keyA && keyB ? keyA + '>' + keyB : null;
    if (ck && this.pathCache.has(ck)) return this.pathCache.get(ck);
    const res = this.#compute(a, b, keyA, keyB);
    if (ck) this.pathCache.set(ck, res);
    return res;
  }

  #compute(a, b, keyA, keyB) {
    const s = this.nearest(a, keyA), t = this.nearest(b, keyB);
    if (s < 0 || t < 0 || s === t) return null;
    const straight = dist(a, b);
    const limit = straight * 3 + 1500;
    const d = new Map([[s, 0]]), prev = new Map();
    const heap = new MinHeap();
    heap.push(0, s);
    while (heap.size) {
      const [du, u] = heap.pop();
      if (u === t) break;
      if (du > (d.get(u) ?? Infinity) || du > limit) continue;
      for (const [v, w] of this.adj[u]) {
        const nd = du + w;
        if (nd < (d.get(v) ?? Infinity)) { d.set(v, nd); prev.set(v, u); heap.push(nd, v); }
      }
    }
    if (!d.has(t) || d.get(t) > limit) return null;
    const out = [];
    for (let u = t; u !== undefined; u = prev.get(u)) out.push(this.nodes[u]);
    out.reverse();
    out[0] = a; out[out.length - 1] = b; // on part et arrive pile sur le quai
    return out;
  }
}

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(k, v) {
    const a = this.a; a.push([k, v]);
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
}
