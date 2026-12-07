# IDF Live Twin

[![Tests](https://github.com/Krymum/idf-live-twin/actions/workflows/test.yml/badge.svg)](https://github.com/Krymum/idf-live-twin/actions/workflows/test.yml)

Jumeau numérique 3D du réseau ferré d'Île-de-France, en temps réel. RER, Transilien, métro et tram
roulent sur une carte 3D de la région, à leur position estimée, avec leurs retards.

![Vue d'ensemble : 312 trains en circulation sur Paris un soir de semaine](docs/vue-ensemble.jpg)

Le flux temps réel d'Île-de-France Mobilités donne des **heures de passage en gare**, pas des
positions GPS. Tout le reste est reconstruit : quels quais, quelles voies, quel train est lequel, et où
il se trouve entre deux gares, soixante fois par seconde.

## Ce qu'on y voit

![Une rame de RER A suivie dans Paris, avec ses prochains arrêts, voies et retards](docs/rame.jpg)

- **Les trains à l'échelle** : rames de 112 ou 224 m selon le flux SNCF, fenêtres éclairées, phares blancs à
  l'avant et feux rouges à l'arrière. Une traînée lumineuse montre les 5 dernières minutes de trajet.
- **Le détail d'un train** : destination, mission, vitesse, retard, prochains arrêts avec leur voie. On
  peut le suivre caméra embarquée, ou laisser la vue ciné passer de train en train.
- **Les compteurs du réseau** : trains en circulation, trains en retard, retard moyen.
- **Le voyage dans le temps** : de −15 à +40 minutes, en accéléré ×10 ou ×60.

![Recherche « Châtelet » : les prochains passages, par heure, toutes lignes confondues](docs/recherche-gare.jpg)

- **La recherche** (touche `/`) comprend « RER B », « M14 », « T3a », un nom de gare ou une destination.
  Une gare donne ses prochains passages toutes lignes confondues, comme un tableau des départs.
- **Les filtres** par mode, par ligne et par état (en retard, en marche, à quai), avec la liste des trains
  concernés. Un clic vole jusqu'au train.

## Comment ça marche

```
PRIM SIRI Lite, requête globale (toutes les minutes)
   │  ~10 000 trajets, 3,4 Mo compressés ; la clé API reste côté serveur
   ▼
server/realtime.js    lit les trajets ; garde les arrêts déjà desservis d'un appel à l'autre
server/rebuild.js     reconstruit les rames RATP (voir plus bas)
   ▼
server/graph.js       un graphe de voies par ligne, recollé à partir des tracés IDFM ;
   │                  Dijkstra entre deux gares : les trains suivent les vraies voies
   ▼
/api/state            état compact (arrêts, interstations, trajets), servi avec un ETag
   ▼
public/js/motion.js   chaque trajet devient une polyligne horodatée : arrêt à quai,
   │                  puis accélération et freinage en courbe en S
   ▼
public/app.js         60 images/s avec MapLibre + deck.gl : rames 3D orientées,
                      traînées calculées sur le GPU, bâtiments 3D
```

Le serveur Node n'a **aucune dépendance npm**. Le navigateur ne charge que MapLibre et deck.gl.

### Ce que le vrai flux a appris au projet

Le code a d'abord été écrit sur des données simulées, puis confronté au flux réel. Quatre surprises :

- **Les courses RATP du flux global mélangent plusieurs rames.** Chaque horaire est juste pour sa gare,
  mais une même course saute d'une rame à l'autre : la course M1 « 438 » passait à Bastille à 23:20,
  Nation à 23:21, Châtelet à 23:21, Reuilly à 23:22… 57 % des métros zigzaguaient sur la carte.
  `rebuild.js` refait les rames comme on lit un graphique de circulation : il ordonne les gares le long des
  voies (distance au terminus dans le graphe, fourches comprises), puis apparie chaque passage au premier
  passage compatible à la gare suivante. Résultat : plus aucun zigzag, en 60 ms par appel.
- **RER et Transilien ne désignent pas des quais mais des zones d'arrêt** (`StopArea:SP`). Le centre d'une
  zone peut être à 300 m des voies (Montparnasse englobe Vaugirard) : chaque gare est recalée sur la voie
  de sa ligne.
- **Les tracés publiés ont des trous** : la fourche du métro 13 s'arrêtait à 32 m du tronc. Le graphe relie
  les extrémités isolées jusqu'à 80 m.
- **Le volume** : 3 Mo compressés à chaque rafraîchissement du navigateur, c'était trop. L'état n'est
  recalculé qu'à chaque appel PRIM et le navigateur reçoit un `304` le reste du temps. Côté client, seuls les
  trajets modifiés sont reconstruits.

Sur le flux réel : 0 arrêt inconnu sur environ 6 000, et 99,9 % des interstations suivent les voies.

## Lancer le projet

Il faut Node 20 ou plus récent, et une clé [PRIM](https://prim.iledefrance-mobilites.fr) abonnée à l'API
**« Prochains passages (plateforme IDFM) – requête globale »**.

```bash
npm install                 # MapLibre + deck.gl, servis en local
cp .env.example .env        # puis colle ta clé dans PRIM_API_KEY
npm start                   # → http://localhost:5177
```

Au premier lancement, le serveur télécharge les référentiels open data d'IDFM (arrêts, lignes, tracés,
environ 25 Mo) et les garde une semaine dans `data/cache`.

Sans clé : `npm run demo` fait rouler un RER A et un métro 1 simulés. Ajoute `?offline=1` à l'URL s'il n'y a
pas de réseau pour le fond de carte.

### Réglages (`.env`)

| Variable | Défaut | Rôle |
|---|---|---|
| `PRIM_API_KEY` | | Ta clé PRIM. Elle ne quitte jamais le serveur. |
| `REFRESH_SECONDS` | 60 | Intervalle entre deux appels PRIM : 60 s font 1 440 appels par jour (quota de 1 500), 120 s en font 720 (quota de 1 000). Minimum 60. |
| `MODES` | `rer,train,metro,tram` | Modes affichés (`ter` en plus pour les trains régionaux). |
| `PORT` | 5177 | |

## Diagnostic et tests

- `GET /api/health` : état du flux (dernier appel, erreur PRIM éventuelle).
- `GET /api/state` : le champ `stats` indique les arrêts inconnus (`unknownStops`) et les interstations
  tracées en ligne droite faute de voie (`segStraight`).
- `npm run sample` : diagnostic complet sur la dernière réponse PRIM, sans consommer de quota. Il affiche
  les formes d'identifiants, la résolution des arrêts, le poids de l'état et le coût CPU côté navigateur, et
  régénère l'extrait réel des tests.
- `npm test` : tests unitaires, chaîne complète sur données simulées, et non-régression sur un extrait réel
  du flux (`test/fixtures/real-sample.json`). Ils tournent sur Node 20, 22 et 24 à chaque push.

## Limites connues

- Les positions sont **estimées** à partir des horaires de passage, et non mesurées : un train arrêté entre
  deux gares continue d'avancer à l'écran jusqu'au prochain rafraîchissement.
- Environ 20 % des rames RATP reconstruites changent d'identifiant d'un appel à l'autre. Le train suivi est
  repris automatiquement s'il est au même endroit.
- Le métro est dessiné en surface, au-dessus des bâtiments.
- Quelques tronçons manquent dans les tracés publiés (Transilien J entre Houilles et Saint-Lazare) : le train y
  roule en ligne droite.

## Licences

Code sous licence MIT. Données © Île-de-France Mobilités (PRIM et open data IDFM), Licence Mobilités / ODbL.
Fond de carte © CARTO, © contributeurs OpenStreetMap. Bâtiments © OpenFreeMap, OpenMapTiles.
