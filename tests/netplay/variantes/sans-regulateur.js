// Référence : désactive le régulateur de rythme (moteur ≥ p5), pour mesurer ce qu'il apporte.
//   node tests/netplay/run.mjs --only=telephone-sature,telephone-4g --patch=tests/netplay/variantes/sans-regulateur.js
//
// Banc du 2026-12-05, téléphone saturé (processeur ÷ 4, ~35 images/s ce jour-là) ↔ PC en 4G, deux passages chacun :
//                        sans régulateur        avec (cible 2 frames, au plus une frame sur deux retenue)
//   avance du PC         8,2 / 8,1 f            2,8 / 2,9 f
//   frames rejouées PC   42 / 41 par s (prof. 8,5)   15 / 15 par s (prof. 3,8)
//   PC figé              24,4 / 23,2 %          2,0 / 1,7 %
//   gels visibles PC     64 / 47 par min        11 / 13 par min (66 ms au plus)
//   creux du son PC      245 / 245              295 / 327 (le son manque de toute façon sous 60 images/s)
//   images/s             35,4 / 36,5            34,7 / 34,6 (c'est le téléphone qui impose le rythme)
//   calcul du téléphone  795 ms/s, saturé       800 ms/s, dont +20 ms/s : 0,7 frame rejouée/s et 4 sauvegardes/s
// Avec un téléphone à ~45 images/s (machine au repos), plafond à une frame sur trois : PC figé 12-13 % -> 1 %.
// Une cible de 0,75 frame équilibrait mieux mais faisait rejouer le téléphone 2 à 3 fois plus (45 au lieu de 53 img/s).
window.__cswGgpoEngine.paceEnabled = false;
