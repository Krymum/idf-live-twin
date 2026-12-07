// Petits outils géographiques, sans dépendance.

const RAD = Math.PI / 180;

/** Distance approximative en mètres (équirectangulaire, largement suffisant à l'échelle IDF). */
export function dist(a, b) {
  const lat = ((a[1] + b[1]) / 2) * RAD;
  const dx = (b[0] - a[0]) * Math.cos(lat) * 111320;
  const dy = (b[1] - a[1]) * 110540;
  return Math.hypot(dx, dy);
}

export function polyLength(coords) {
  let d = 0;
  for (let i = 1; i < coords.length; i++) d += dist(coords[i - 1], coords[i]);
  return d;
}

/** Lambert 93 (EPSG:2154) -> WGS84 [lon, lat], algorithme IGN ALG0004. */
export function lambert93ToWgs84(x, y) {
  const n = 0.725607765, c = 11754255.426, xs = 700000, ys = 12655612.05;
  const e = 0.0818191910428158, lon0 = 3 * RAD;
  const dx = x - xs, dy = ys - y;
  const R = Math.hypot(dx, dy);
  const gamma = Math.atan(dx / dy);
  const lon = lon0 + gamma / n;
  const latIso = -Math.log(Math.abs(R / c)) / n;
  let phi = 2 * Math.atan(Math.exp(latIso)) - Math.PI / 2;
  for (let i = 0; i < 12; i++) {
    const es = e * Math.sin(phi);
    phi = 2 * Math.atan(Math.pow((1 + es) / (1 - es), e / 2) * Math.exp(latIso)) - Math.PI / 2;
  }
  return [lon / RAD, phi / RAD];
}

/** Cherche un point géographique dans un enregistrement Opendatasoft aux noms de champs incertains. */
export function findLonLat(rec) {
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const lon = +(v.lon ?? v.lng), lat = +v.lat;
      if (Number.isFinite(lon) && Number.isFinite(lat) && lat > 40 && lat < 52) return [lon, lat];
      if (v.type === 'Point' && Array.isArray(v.coordinates)) return v.coordinates.map(Number);
      if (v.geometry?.type === 'Point') return v.geometry.coordinates.map(Number);
    }
  }
  const x = +(rec.arrxepsg2154 ?? rec.zdaxepsg2154 ?? rec.x), y = +(rec.arryepsg2154 ?? rec.zdayepsg2154 ?? rec.y);
  if (x > 100000 && y > 6000000) return lambert93ToWgs84(x, y);
  return null;
}
