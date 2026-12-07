// Maillage 3D d'une rame, en unités normalisées : longueur 1 (x de -0.5 à 0.5, vers l'est),
// largeur 1 (y de -0.5 à 0.5), hauteur 1 (z de 0 à 1). L'échelle réelle est donnée par instance.
// Les couleurs par sommet sont MULTIPLIÉES par la couleur de la ligne : 1 = couleur pleine,
// proche de 0 = sombre (vitrages, châssis). Aucune texture, tout tient dans la géométrie.

// Demi-profil (côté y > 0), du bas vers le toit : [y, z, teinte du pan qui part de ce point].
// WIN marque le bandeau vitré : il va dans un maillage à part, éclairé de l'intérieur (la nuit,
// c'est par ses fenêtres qu'on voit un train), au lieu d'être une teinte sombre de la caisse.
const WIN = -1;
const HALF = [
  [0.40, 0.00, 0.10], // châssis / bogies
  [0.40, 0.10, 0.10], // retour sous caisse
  [0.50, 0.13, 1.00], // bas de caisse
  [0.50, 0.40, WIN],  // bandeau vitré
  [0.50, 0.70, 0.92], // haut de caisse
  [0.50, 0.80, 0.70], // chanfrein du toit
  [0.33, 1.00, 0.62], // toit
];
// Profil fermé : côté droit montant, toit, côté gauche descendant.
const OUTLINE = [...HALF.map(([y, z, c]) => [y, z, c]), ...HALF.slice().reverse().map(([y, z], i, arr) => [-y, z, arr[i + 1]?.[2] ?? 0.10])];

/** Section du nez : le haut se resserre et s'abaisse pour dessiner un pare-brise incliné. */
const noseSection = ([y, z, c]) => [y * 0.78, z <= 0.4 ? z : 0.4 + (z - 0.4) * 0.5, c];

function push(out, p, n, c) {
  out.pos.push(...p); out.nor.push(...n); out.col.push(c, c, c);
}
function normal(a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const l = Math.hypot(...n) || 1;
  return n.map((x) => x / l);
}
function quad(out, a, b, c, d, col) { // a b c d dans l'ordre du contour ; sens choisi pour une normale sortante
  const n = normal(a, c, b);
  for (const p of [a, c, b, a, d, c]) push(out, p, n, col);
}

/** Relie deux sections (même nombre de points) entre x0 et x1. cab : cabine (le vitrage y est un pare-brise sombre). */
function extrude(out, x0, s0, x1, s1, cab = false) {
  for (let i = 0; i < s0.length; i++) {
    const j = (i + 1) % s0.length;
    const col = s0[i][2];
    const a = [x0, s0[j][0], s0[j][1]], b = [x0, s0[i][0], s0[i][1]], c = [x1, s1[i][0], s1[i][1]], d = [x1, s1[j][0], s1[j][1]];
    if (col !== WIN) quad(out, a, b, c, d, col);
    else if (cab) quad(out, a, b, c, d, 0.12);
    else quad(out.win, a, b, c, d, 1);
  }
}
const buf = () => ({ pos: [], nor: [], col: [] });
const toMesh = (o) => ({
  positions: { value: new Float32Array(o.pos), size: 3 },
  normals: { value: new Float32Array(o.nor), size: 3 },
  colors: { value: new Float32Array(o.col), size: 3 },
  texCoords: { value: new Float32Array((o.pos.length / 3) * 2), size: 2 },
});
/** Ferme une extrémité par un éventail autour du centre du profil. */
function cap(out, x, s, dir, col) {
  const c = [x, 0, 0.5], n = [dir, 0, 0];
  for (let i = 0; i < s.length; i++) {
    const a = [x, s[i][0], s[i][1]], b = [x, s[(i + 1) % s.length][0], s[(i + 1) % s.length][1]];
    for (const p of dir > 0 ? [c, a, b] : [c, b, a]) push(out, p, n, col);
  }
}

/**
 * cars : nombre de voitures ; gap : interstice entre voitures (fraction de la longueur) ;
 * nose : longueur de chaque cabine profilée (fraction).
 * Renvoie { body, windows } : la caisse (teintée par la couleur de la ligne) et le bandeau vitré.
 */
export function trainMesh({ cars = 5, gap = 0.006, nose = 0.035 } = {}) {
  const out = buf();
  out.win = buf();
  const body = 1 - 2 * nose - (cars - 1) * gap;
  const len = body / cars;
  const tip = OUTLINE.map(noseSection);
  let x = -0.5 + nose;
  // cabine arrière
  extrude(out, -0.5, tip, x, OUTLINE, true);
  cap(out, -0.5, tip, -1, 0.9);
  for (let k = 0; k < cars; k++) {
    const x1 = x + len;
    extrude(out, x, OUTLINE, x1, OUTLINE);
    if (k > 0) cap(out, x, OUTLINE, -1, 0.35);
    if (k < cars - 1) cap(out, x1, OUTLINE, 1, 0.35);
    x = x1 + (k < cars - 1 ? gap : 0);
  }
  // cabine avant (vers +x, l'est : le sens de marche après rotation)
  extrude(out, x, OUTLINE, 0.5, tip, true);
  cap(out, 0.5, tip, 1, 0.9);
  return { body: toMesh(out), windows: toMesh(out.win) };
}

// Dimensions réelles (m) par type de matériel. Les longueurs viennent des rames les plus courantes :
// MI09/MI2N (RER, 112 m l'unité), Francilien/Regio2N (Transilien), MP89/MF19 (métro), Citadis (tram).
export const STOCK = {
  'rer:short': { cars: 5, L: 112, W: 2.9, H: 4.3 },
  'rer:long': { cars: 10, L: 224, W: 2.9, H: 4.3 },
  'train:short': { cars: 6, L: 112, W: 2.9, H: 4.2 },
  'train:long': { cars: 12, L: 224, W: 2.9, H: 4.2 },
  metro: { cars: 5, L: 90, W: 2.45, H: 3.5 },
  tram: { cars: 5, L: 44, W: 2.4, H: 3.4, gap: 0.004, nose: 0.05 },
};
export const stockOf = (mode, length) =>
  mode === 'rer' || mode === 'train' ? STOCK[`${mode}:${length === 'short' ? 'short' : 'long'}`] : STOCK[mode] ?? STOCK.tram;

/**
 * Échelle à l'écran : vraie taille quand on est près ; au loin, largeur minimale en pixels
 * pour rester visible, et longueur minimale pour garder une silhouette de train (pas un point).
 */
export function displayScale(stock, zoom, lat = 48.85) {
  const mpp = (40075016 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom); // mètres par pixel
  const W = Math.max(stock.W * 1.6, 5.5 * mpp);
  const L = Math.max(stock.L, 34 * mpp * Math.min(1, stock.L / 112));
  return [L, W, Math.max(stock.H, W * (stock.H / stock.W) * 0.75)];
}
