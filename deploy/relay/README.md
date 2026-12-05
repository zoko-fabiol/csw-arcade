# Ajouter un relais de jeu (phase 5)

Un match passe d'abord par un lien direct entre les deux appareils. Quand ce lien ne passe pas (deux opérateurs
mobiles qui bloquent, par exemple), il passe par un relais TURN. Aujourd'hui, le seul relais est le coturn du VPS
en Europe : pour deux joueurs à Douala, c'est environ 2 × 130 ms de trajet.

Le jeu accepte plusieurs relais. Au début de chaque match, chaque joueur mesure sa distance à chacun et passe d'abord
par le plus proche. Ajouter un relais plus près des joueurs se fait en quatre étapes, sans toucher au code.

## 1. Choisir l'emplacement avec des mesures

Ouvrez **https://csw-arcade.tech/test-relais.html** sur un téléphone en 4G, chez chaque opérateur (MTN, Orange…), puis
en Wi-Fi. La page mesure l'aller-retour vers une vingtaine de centres de données en Afrique et en Europe. Copiez les
résultats.

Le bon emplacement est celui qui est proche **pour tous les opérateurs**. Chaque opérateur a son propre routage :
depuis un même téléphone camerounais, on a mesuré MTN Ghana à 40 ms, AWS Le Cap à 90 ms, Lagos à 125 ms et un autre
opérateur de Douala à 250 ms (le trafic fait le tour par l'Europe).

Les rapports de fin de match disent aussi combien de matchs ont réellement besoin d'un relais :

```
npm run netplay:report -- --by=relay     # lien direct ou relais, et ping de chacun
npm run netplay:report -- --by=colo      # centre Cloudflare des joueurs (DLA, JNB, AMS…) = routage de l'opérateur
npm run netplay:report -- --last=20      # colonnes « liaison » et « distance relais »
```

Si presque tous les matchs sont en lien direct, un nouveau relais n'apportera presque rien.

## 2. Louer un serveur

- Ubuntu 22.04/24.04 ou Debian 12, une adresse IPv4 publique.
- 1 cœur et 512 Mo à 1 Go de mémoire suffisent : un match relayé ne fait que quelques dizaines de Ko/s.
- Ouvrez dans le pare-feu du fournisseur les ports UDP et TCP 3478-3479, et UDP 49152-65535.

## 3. Installer le relais

Depuis votre PC, à la racine du projet. Le secret est copié du VPS principal par un tube, sans jamais s'afficher :

```
scp deploy/relay/install-relay.sh root@NOUVELLE_IP:/root/
ssh root@2.24.63.111 cat /etc/coturn.secret | ssh root@NOUVELLE_IP bash /root/install-relay.sh
```

Puis vérifiez que le relais répond et accepte les identifiants du jeu :

```
ssh root@2.24.63.111 cat /etc/coturn.secret | node deploy/relay/check-relay.mjs NOUVELLE_IP
```

Les deux lignes doivent être ✔ (STUN, puis TURN).

## 4. Le déclarer sur le VPS principal

Sur le VPS (2.24.63.111), dans `/etc/csw-arcade/relays.json` (identifiant de 2 à 4 lettres minuscules, 6 relais au plus) :

```json
[
  { "id": "eu", "ip": "2.24.63.111", "name": "Europe" },
  { "id": "gh", "ip": "NOUVELLE_IP", "name": "Accra" }
]
```

Le serveur relit ce fichier au plus toutes les 60 s, sans redémarrage. Les joueurs reçoivent la nouvelle liste à
leur prochaine demande d'identifiants (au plus 10 h, durée du cache du navigateur).

Pour vérifier, regardez le panneau **Diag** pendant un match. Il affiche la liaison (« directe » ou « relais gh ») et
la distance de ce joueur à chaque relais (« distance eu 135ms · gh 45ms · cf 139ms ») ; « cf » est le Cloudflare le plus
proche, mesuré pour comparaison seulement.

Pour retirer un relais, enlevez sa ligne du fichier.
