# Tester le netplay sur de vrais appareils

À faire après chaque mise en ligne qui touche au netplay, une fois que le banc automatique ([README.md](README.md)) est au vert.
Le banc vérifie la justesse. Ce test-ci vérifie ce que le banc ne peut pas mesurer : les vrais réseaux mobiles, les vrais
téléphones et le ressenti des joueurs.

## Avant de commencer (les deux joueurs)

1. **Recharger la page** sur les deux appareils. Sur téléphone, fermer l'onglet puis le rouvrir.
2. Lancer un match et ouvrir le panneau **Diag**. La fin de la ligne doit afficher **moteur 2026.12.05-p6** (ou plus récent).
   Une autre version veut dire que l'ancienne page est encore en cache : recharger encore.
3. **Les deux joueurs jouent vraiment**, sans rester immobiles : se déplacer, attaquer, sauter. Les rollbacks ne viennent que des
   changements de touches de l'autre. Un joueur qui ne touche à rien fausse tous les chiffres.

## Les trois cas

| Cas | Joueur A | Joueur B | Ce que le cas teste |
|---|---|---|---|
| 1. Même ville, Wi-Fi ↔ 4G | Wi-Fi (PC ou téléphone) | téléphone en 4G (Wi-Fi coupé) | gigue et pertes de la 4G, téléphone lent |
| 2. Douala ↔ Europe | Douala | France, Belgique ou autre pays d'Europe | grande distance (≈ 200 à 300 ms) |
| 3. Wi-Fi ↔ Wi-Fi | Wi-Fi | Wi-Fi (même ville) | le cas « idéal » : il doit être parfait |

Pour chaque cas :

1. **Jouer 5 minutes**, ou deux manches complètes.
2. **Vers la 2e minute, couper le réseau d'un joueur 3 secondes** (mode avion, puis le retirer). On attend ceci :
   - le jeu se fige proprement chez les deux ;
   - il repart tout seul quand le réseau revient ;
   - aucune désync.
3. **Vers la 3e minute, sur téléphone, passer 5 secondes dans une autre application**, puis revenir. Même attente qu'à l'étape 2.
4. **Juste avant la fin, faire une capture d'écran du panneau Diag des deux côtés.**
5. Remplir la fiche ci-dessous.

## Lire le panneau Diag

| Indication | Bon | Problème |
|---|---|---|
| **désync** | 0 | toute valeur > 0 : le match a divergé (envoyer les captures) |
| **rb coupés** | 0 | toute valeur > 0 : un rollback a été interrompu, désync probable |
| **vérif** (côté invité) | monte d'environ 1 par seconde | reste à 0 : la détection de désync ne tourne pas |
| **horizon** (temps figé en attente du pair, en ms) | moins de 3 % du temps de jeu (≈ 9 000 ms en 5 min) | beaucoup plus : réseau trop instable pour le délai choisi |
| **attente sync** | quelques dizaines de frames | des milliers : un appareil n'arrive pas à suivre |
| **avance moy.** | entre −3 et +3 (environ +2 sur l'appareil le plus rapide face à un téléphone lent, c'est voulu) | au-delà de ±4 : un joueur est toujours en retard, l'autre fait tous les rollbacks |
| **rythme** (part de frames retenues par l'appareil rapide pour suivre le plus lent) | 0 % entre appareils égaux ; 5 à 40 % sur le PC face à un téléphone lent (25 % = téléphone à 45 images/s, 40 % = 36 images/s) | 50 % (le plafond) : le téléphone tourne sous 30 images/s, le PC reprend de l'avance et se fige |
| **son** ×taux (étiré %) : le son est étiré sans changer de hauteur quand le match tourne durablement sous 54 images/s | ×1 et 0 % entre appareils rapides ; ×1,3 à ×2 face à un téléphone lent (×1,7 = match à 35 images/s) | ×2,2 (le plafond) en permanence : le match tourne sous 27 images/s, le son recommence à couper |
| **liaison** directe ou relais (distance aux relais) | « directe » ; en relais, celui dont la distance est la plus petite (« relais eu » tant qu'il n'y a que le VPS) | « relais » avec une distance de plus de 200 ms : un relais plus proche raccourcirait le match ([deploy/relay/README.md](../../deploy/relay/README.md)) |
| **Délai** | 1 à 2 f en ville, 3 à 5 f vers l'Europe | — |
| **CPU** (temps d'une frame) | moins de 8 ms | plus de 12 ms sur téléphone : le téléphone peine |

## Fiche à renvoyer (une par cas)

```
Cas : 1 / 2 / 3                         Date et heure :
Joueur A : appareil + réseau (ex. PC Wi-Fi, Douala)
Joueur B : appareil + réseau (ex. Samsung A15 4G MTN, Douala)
Jeu :
Fluidité (1 = saccadé, 5 = parfait) :         A :     B :
Réactivité (1 = mou, 5 = instantané) :        A :     B :
Téléportations visibles (jamais / parfois / souvent) :
Son (propre / ralenti mais continu / craquements / coupures) :
Coupure de 3 s : reprise OK ? désync ?
Passage dans une autre appli : reprise OK ?
Téléphone chaud après 5 min (oui / non) :
Liaison (directe / relais …) :
Captures du panneau Diag : jointes
```

## Test des relais (une fois par opérateur)

Pour savoir où un relais plus proche raccourcirait les matchs : ouvrir **https://csw-arcade.tech/test-relais.html** sur un
téléphone en 4G (Wi-Fi coupé), appuyer sur « Lancer le test » (≈ 30 s), puis « Copier le résultat » et l'envoyer. À refaire
avec une puce de chaque opérateur (MTN, Orange…) et en Wi-Fi.

## Après les tests

Les rapports de fin de match arrivent tout seuls, sans nom ni adresse IP. Pour les voir :

```
npm run netplay:report -- --last=6        # les derniers matchs, un rapport par joueur
npm run netplay:report                    # moyennes par version du moteur : comparer avant / après
npm run netplay:report -- --by=pair       # par paire de pays (CM-CM, CM-FR, ...)
npm run netplay:report -- --by=relay      # lien direct ou relais, et distance des joueurs à chaque relais
```

Un rapport n'est envoyé qu'après au moins 20 secondes de jeu, à la fin du match ou à la fermeture de l'onglet.
