import fs from 'node:fs';
const rer = [['1001','La Défense',2.2382,48.8918],['1002','Charles de Gaulle–Étoile',2.2950,48.8738],['1003','Auber',2.3290,48.8722],['1004','Châtelet–Les Halles',2.3470,48.8610],['1005','Gare de Lyon',2.3730,48.8443],['1006','Nation',2.3958,48.8483]];
const m1 = [['2001','Concorde',2.3212,48.8656],['2002','Palais Royal',2.3364,48.8625],['2003','Châtelet',2.3470,48.8590],['2004','Hôtel de Ville',2.3522,48.8573],['2005','Bastille',2.3690,48.8532]];
const arrets = [...rer, ...m1].map(([arrid,arrname,lon,lat]) => ({ arrid, arrname, arrtype: 'rail', arrgeopoint: { lon, lat } }));
fs.writeFileSync('arrets.json', JSON.stringify(arrets));
fs.writeFileSync('lignes.json', JSON.stringify([
  { id_line: 'C01742', name_line: 'A', shortname_line: 'A', transportmode: 'rail', networkname: 'RER', colourweb_hexa: 'E3051C' },
  { id_line: 'C01371', name_line: '1', shortname_line: '1', transportmode: 'metro', colourweb_hexa: 'FFCD00' },
  { id_line: 'C09999', name_line: '42', shortname_line: '42', transportmode: 'bus' },
]));
// Tracé RER A découpé entre gares, avec une courbe entre chaque gare (vrai suivi de voie)
const features = [];
for (let i = 1; i < rer.length; i++) {
  const a = rer[i-1], b = rer[i], coords = [];
  for (let k = 0; k <= 10; k++) { const f = k/10; coords.push([a[2]+(b[2]-a[2])*f, a[3]+(b[3]-a[3])*f + Math.sin(f*Math.PI)*0.004]); }
  features.push({ type: 'Feature', properties: { res_com: 'RER A', mode: 'RER', indice_lig: 'A' }, geometry: { type: 'LineString', coordinates: coords } });
}
fs.writeFileSync('traces.geojson', JSON.stringify({ type: 'FeatureCollection', features }));
fs.writeFileSync('stations.json', JSON.stringify({ rer, m1 }));
