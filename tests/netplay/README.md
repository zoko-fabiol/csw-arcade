# Banc de test netplay

Ce banc joue de vrais matchs en ligne sur le vrai cœur FBNeo, sans téléphone ni second PC. Il tourne en local,
avec Chromium sans écran :

- L'hôte et l'invité tournent dans deux onglets (deux processus séparés), avec le vrai `public/app/stages/emu-frame.html`.
- Un relais simule le réseau entre les deux : latence, gigue, pertes en rafales, coupures façon 4G. Il simule les deux
  chemins réels : le DataChannel direct (paquets perdus) et le WebSocket via le VPS (retransmissions qui bloquent la file).
- Des robots jouent des deux côtés : directions et boutons changent toutes les 50 à 300 ms, et START vers 9 s.
- Les mesures sont prises à chaque rafraîchissement d'écran :
  - images par seconde et saccades ;
  - coût d'une frame et d'un rollback ;
  - son : part de silence réelle (temps non couvert par le son planifié), part du match où le son est étiré, creux ;
  - temps de gel ;
  - sommes de contrôle hôte / invité.

Il y a aussi un **SyncTest** : sur un seul jeu, le moteur rembobine sans arrêt et vérifie qu'il retombe sur le même état.
Il garantit que le rollback est déterministe sur 2020bb et mslug.

## Lancer

```
npm run test:netplay:quick     # avant un push qui touche au netplay (≈ 5 min)
npm run test:netplay           # avant une version (≈ 15 min, tous les profils)
node tests/netplay/run.mjs --long                  # matchs de 5 minutes par profil (≈ 50 min)
node tests/netplay/run.mjs --only=4g,vps-douala --dur=60
node tests/netplay/run.mjs --quick --compare       # compare au banc précédent (results/latest.json)
node tests/netplay/run.mjs --only=4g --patch=variante.js   # essaie une variante injectée dans le moteur
npm run test:netplay:son       # tests unitaires de l'étirement du son (quelques secondes, sans navigateur)
npm run test:netplay:relais    # tests unitaires des relais (liste, identifiants, ordre du plus proche)
```

Le banc ne simule pas la mise en relation WebRTC : le choix du relais (phase 5) se vérifie avec ses tests unitaires,
`node deploy/relay/check-relay.mjs <ip>` sur un vrai relais, et les rapports de fin de match (`--by=relay`).

Ce qu'il faut sur la machine :

- **Les ROM** `public/roms/2020bb.zip` et `public/roms/mslug.zip`. Elles ne sont pas dans le dépôt.
- **playwright-core et son Chromium**, installés une seule fois avec `npx -y playwright-core install chromium` (environ 150 Mo).
  Ce n'est pas une dépendance du projet, pour que le déploiement n'ait rien à télécharger de plus.
  Le banc trouve tout seul une version déjà installée.

Le code de sortie est `1` si un contrôle de justesse échoue. Les résultats sont enregistrés dans `tests/netplay/results/`
(ce dossier n'est pas versionné).

## Ce qui est contrôlé

**Justesse** : un seul ✘ veut dire « ne pas publier ».

| Contrôle | Signification |
|---|---|
| aucune désync | Les sommes de contrôle hôte et invité sont identiques, sans demande de resync. |
| détection de désync active | L'invité a vraiment comparé des sommes de contrôle, à peu près une par seconde. Si c'est 0, la détection est en panne et « aucune désync » ne prouve rien. |
| aucun rollback coupé | Aucune resimulation interrompue. Un rollback coupé, c'est une désync assurée. |
| match jamais bloqué | Chaque joueur avance au moins à 25 % de 60 images/s. En dessous, le match est arrêté, ce n'est pas une simple lenteur. |
| aucune erreur | Aucune exception JavaScript et aucun message d'alarme du moteur. |
| onglet masqué | Avec l'onglet de l'invité masqué, le match continue, puis la boucle revient en VSync. |

**Performance** : ⚠ = à surveiller. Ces mesures dépendent de la machine, et le rendu WebGL est logiciel.

- images/s ;
- frames rejouées par seconde ;
- part des rafraîchissements sans saccade.

Les seuils sont réglés par profil dans `profiles.mjs`.

**Mesurer sur une machine au repos.** Un jeu, une vidéo ou une compilation lancés en même temps faussent tous les chiffres de
performance : un Fortnite ouvert faisait tomber le profil 4G de 59 à 31 images/s. Avant chaque profil, le banc mesure
l'occupation du processeur et prévient au-delà de 25 %. La justesse, elle, reste valable sur une machine occupée.

## Profils

Ils sont décrits dans `profiles.mjs`. « vps-douala » correspond à deux joueurs à Douala qui passent par le VPS en Europe (environ 320 ms de ping).
« telephone-4g » ralentit le processeur de l'invité d'un facteur 3, comme un téléphone de milieu de gamme. « telephone-sature »
le ralentit d'un facteur 4 (35 à 45 images/s selon la machine) : c'est le profil qui vérifie le régulateur de rythme. La ligne
de résumé de chaque joueur affiche « gels visibles » (au moins 50 ms sans image nouvelle), « avance », « retenues » (frames
retenues par seconde par le régulateur) et « boucle » : le temps de calcul du moteur par seconde, dont les sauvegardes d'état et
les rollbacks. Un joueur à ~800 ms/s est saturé.

Le « son » de la ligne de résumé donne la part de silence réelle, la part du match où le son a été étiré et le taux d'étirement
en fin de match. Le moteur étire le son sans changer sa hauteur dès que le match tourne durablement sous ~54 images/s
(production de son mesurée hors gels réseau : une coupure ne déclenche rien). Au repos et entre appareils rapides, l'étirement
doit rester à 0 % : sinon il ajoute de la latence au son pour rien.

## Quand le moteur change

1. Changer `CSW_NETPLAY_ENGINE_VERSION` dans `public/app/stages/emu-frame.html`. Cette version est remontée dans les rapports de fin
   de match, ce qui permet de comparer les vrais matchs avant et après (`npm run netplay:report`).
2. Lancer `npm run test:netplay:quick -- --compare` : la justesse doit être ✔ partout. Comparer les chiffres au banc précédent.
3. Après la mise en ligne, faire les tests sur vrais appareils ([PROTOCOLE-TERRAIN.md](PROTOCOLE-TERRAIN.md)), puis lire les rapports
   avec `npm run netplay:report`.

## Fichiers

- `run.mjs` : le lanceur (profils, contrôles, comparaison, enregistrement).
- `profiles.mjs` : les profils réseau et leurs seuils.
- `lib/duo.mjs` : un match à deux joueurs (sonde, robots, mesures).
- `lib/synctest.mjs` : le SyncTest.
- `lib/server.mjs` : le serveur statique (`public/` et le harnais).
- `lib/chromium.mjs` : trouve et lance Chromium.
- `harness/duo.html` : la page d'un joueur. Elle joue le rôle de la fenêtre parente (synchro Frame 0, MessagePort vers le relais).
- `harness/relay-worker.js` : le réseau simulé.
- `variantes/` : des variantes du moteur à essayer avec `--patch`, avec leurs résultats. Par exemple,
  `sans-regulateur.js` coupe le régulateur de rythme pour mesurer ce qu'il apporte, `sans-etirement.js` l'étirement du son.
- `etirement-son.test.mjs` : tests unitaires de l'étirement (identique à ×1, durée juste et sans claquement à ×1,3 à ×2,2,
  raccord sans trou à la fin, coût de calcul).
- `relais.test.mjs` : tests unitaires des relais TURN (liste du serveur, identifiants partagés, relais reconnus côté
  client, rangés du plus proche au plus lointain). Ajouter un relais : [deploy/relay/README.md](../../deploy/relay/README.md).

## Pièges connus

- En solo, le système de crédits écrit dans la RAM du jeu en dehors de la boucle : un solo paraît non déterministe.
  Le SyncTest coupe ce système lui-même.
- Les octets FBNeo des 4 premiers Ko et des 16 derniers Ko (puce son) varient toujours. Le SyncTest les ignore.
- Le dessin ne représente qu'environ 4 % du coût d'une frame FBNeo, l'émulation domine (2,3 à 3 ms par frame sur un PC).
- Le ralentissement processeur de Chrome est pessimiste avec le rendu logiciel. Un vrai téléphone fait souvent mieux que `cpuGuest: 3`.
- **Point ouvert (2026-12-05).** Fortnite tournait sur la même machine (95 % de processeur). Le SyncTest a alors trouvé
  environ 19 rollbacks sur 99 qui différaient de quelques octets, aux mêmes positions de l'état sur 2020bb et mslug
  (≈ 263120 et 263460). C'est probablement un compteur de minuterie de la puce son.
  - Au même moment, les matchs du banc sont restés à 0 désync.
  - Ce n'est pas reproduit au repos, ni avec 16 cœurs occupés, ni avec l'horloge Windows à 1 ms, ni avec des coupures du son.
  - Si le SyncTest échoue sur une machine occupée, le banc le relance et affiche ⚠ si le 2e essai passe.

  À creuser si une vraie désync apparaît dans les rapports de fin de match.
