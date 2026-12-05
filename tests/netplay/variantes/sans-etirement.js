// Référence : désactive l'étirement du son (moteur ≥ p6), pour mesurer ce qu'il apporte.
//   node tests/netplay/run.mjs --only=telephone-sature,telephone-4g --patch=tests/netplay/variantes/sans-etirement.js
//
// Banc du 2026-12-05, téléphone 4G (processeur ÷ 3) ↔ PC, paires alternées avec / sans, machine chargée (un jeu ouvert) :
//                              avec étirement                 sans
//   images/s                   36,1 / 31,8                    39,2 / 24,9 (la charge de la machine domine l'écart)
//   silence réel téléphone     4,1 % / 10,6 % (×1,58 / ×2,11)  35,6 % / 60,6 %
//   silence réel PC            6,8 % / 12,2 % (×1,42 / ×2,2)   35,9 % / 59,3 %
// Sous ~27 images/s, le taux plafonne à ×2,2 et il reste un peu de silence. Le PC est étiré aussi : c'est le téléphone qui
// impose le rythme du match. Coût sur le téléphone, au profileur : ≈ 3 % de son fil principal (20 s à 40 images/s).
// Entre appareils rapides (lan, wifi, 4g, cameroun…), l'étirement doit rester à 0 %.
window.__cswGgpoEngine.audioStretchEnabled = false;
