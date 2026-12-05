// Variante à l'essai (pas en production) : synchro du temps qui suit un pair durablement plus lent.
//   node tests/netplay/run.mjs --only=telephone-4g,4g,cameroun-mobile --patch=tests/netplay/variantes/timesync-avance-persistante.js
//
// Problème vu au banc (2026-12-05) et dans les vrais matchs : face à un téléphone qui ne tient que ~50 images/s,
// la synchro GGPO (au plus 9 frames d'attente par décision, une décision toutes les 60 frames) ralentit le PC
// d'au plus ~8 frames/s. Le PC prend environ 5 frames d'avance, fait tous les rollbacks (≈ 31 frames rejouées/s)
// et se fige 6 à 9 % du temps contre la limite des 10 frames de rollback.
//
// Cette variante garde la logique GGPO et ajoute une régulation continue (1 frame retenue sur 3 au plus) tant que
// l'avance moyenne reste ≥ 1,5 frame depuis 60 frames d'affilée ; arrêt sous 0,75 frame.
// Résultats (machine au repos, 45 s) :
//   telephone-4g    avance PC 4,9 -> 2,4 f · rejouées/s 31 -> 20 · gel PC 6-9 % -> 3,3 % · mais son du PC plus haché
//   cameroun-mobile inchangé (58 img/s, gel 2-2,7 %) · lan inchangé
//   4g              59,5 -> 56,7 img/s, son haché : déclenchements à tort probables (à confirmer, machine
//                   peut-être déjà chargée pendant cette mesure)
// À reprendre avec plusieurs passages par profil avant toute mise en production.
(() => {
  const e = window.__cswGgpoEngine;
  const ggpo = e.recommendFrameWait.bind(e);
  e.TS_RECOMMENDATION_INTERVAL = 1;
  let persist = 0;
  let pacing = false;
  let lastGgpoWait = -1e9;
  const S = (window.__benchPatchStats = { on: 0, holds: 0, ggpo: 0 });
  e.recommendFrameWait = function () {
    if (this.tsSamples < this.TS_WINDOW) return 0;
    const { local, remote } = this.timeSyncAverages();
    const rift = (local - remote) / 2;
    persist = rift >= 1.5 ? persist + 1 : 0;
    if (pacing) {
      if (rift < 0.75) pacing = false;
    } else if (persist >= 60) {
      pacing = true;
      S.on += 1;
    }
    if (pacing) {
      S.holds += 1;
      return 1;
    }
    if (this.currentFrame - lastGgpoWait >= 60) {
      const w = ggpo();
      if (w > 0) {
        lastGgpoWait = this.currentFrame;
        S.ggpo += w;
      }
      return w;
    }
    return 0;
  };
})();
