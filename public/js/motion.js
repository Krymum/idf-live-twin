// Cinématique des trains, partagée par le navigateur et les tests.
// Chaque trajet devient une polyligne horodatée : arrêt en gare (arrivée -> départ), puis
// déplacement avec accélération/freinage (courbe en S) le long des voies.

const RAD = Math.PI / 180;
export const dist = (a, b) => {
  const lat = ((a[1] + b[1]) / 2) * RAD;
  return Math.hypot((b[0] - a[0]) * Math.cos(lat) * 111320, (b[1] - a[1]) * 110540);
};
export const bearing = (a, b) => {
  const lat = ((a[1] + b[1]) / 2) * RAD;
  return (Math.atan2((b[0] - a[0]) * Math.cos(lat), b[1] - a[1]) / RAD + 360) % 360;
};
/** Inverse de smoothstep : quelle fraction du temps pour une fraction de distance donnée. */
export const easeInv = (f) => 0.5 - Math.sin(Math.asin(Math.min(1, Math.max(-1, 1 - 2 * f))) / 3);

function densify(poly, step = 60) {
  const out = [poly[0]], cum = [0];
  for (let i = 1; i < poly.length; i++) {
    const a = poly[i - 1], b = poly[i], d = dist(a, b);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = 1; k <= n; k++) {
      const f = k / n;
      out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
      cum.push(cum.at(-1) + d / n);
    }
  }
  // Au moins 12 points par interstation pour que la courbe en S reste douce.
  if (out.length < 12 && cum.at(-1) > 0) return densify(poly, cum.at(-1) / 12 + 0.01);
  return { pts: out, cum };
}

/**
 * journey : { c: [[stopId, arr, dep, delay]...], s: [segId...] } (temps en s relatifs à t0)
 * Renvoie { path, ts, calls } ; ts relatifs à t0.
 */
export function buildTrack(journey, stops, segments) {
  const path = [], ts = [];
  const calls = journey.c.map(([stop, arr, dep, delay, platform], i, all) => {
    let a = arr ?? dep, d = dep ?? arr;
    if (i === 0) a = d - 90;                 // le train attend à quai avant son départ
    if (i === all.length - 1) d = a + 40;    // puis disparaît peu après le terminus
    if (d < a) d = a;
    return { stop, arr: a, dep: d, delay: delay ?? 0, platform: platform ?? null };
  });
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i], p = stops[c.stop];
    if (i > 0 && c.arr <= calls[i - 1].dep) c.arr = calls[i - 1].dep + 30; // données incohérentes
    if (c.dep < c.arr) c.dep = c.arr;
    const here = [p[0], p[1]];
    if (i === 0) { path.push(here); ts.push(c.arr); }
    else {
      const prev = calls[i - 1];
      const seg = segments[journey.s[i - 1]];
      const { pts, cum } = densify(seg);
      const L = cum.at(-1) || 1;
      for (let k = 1; k < pts.length; k++) {
        path.push(pts[k]);
        ts.push(prev.dep + easeInv(cum[k] / L) * (c.arr - prev.dep));
      }
    }
    if (c.dep > c.arr) { path.push(here); ts.push(c.dep); }
  }
  for (let i = 1; i < ts.length; i++) if (ts[i] < ts[i - 1]) ts[i] = ts[i - 1]; // monotone
  return { path, ts, calls };
}

/** Position, cap et état d'un train à l'instant t (relatif à t0), ou null s'il ne circule pas. */
export function positionAt(track, t) {
  const { path, ts } = track;
  if (t < ts[0] || t > ts.at(-1)) return null;
  let lo = 0, hi = ts.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t) lo = m; else hi = m; }
  const a = path[lo], b = path[hi];
  const span = ts[hi] - ts[lo];
  const f = span > 0 ? (t - ts[lo]) / span : 0;
  const pos = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  const moving = a[0] !== b[0] || a[1] !== b[1];
  let br = track.lastBearing ?? 0;
  if (moving) br = bearing(a, b);
  else {
    // à quai : on garde le cap de l'arrivée (ou du départ suivant)
    for (let k = lo; k > 0; k--) if (path[k][0] !== path[k - 1][0] || path[k][1] !== path[k - 1][1]) { br = bearing(path[k - 1], path[k]); break; }
  }
  track.lastBearing = br;
  const speed = moving && span > 0 ? (dist(a, b) / span) * 3.6 : 0;
  return { pos, bearing: br, moving, speed };
}
