#!/usr/bin/env bash
# CSW-Arcade — installe un relais TURN supplémentaire (phase 5) sur un serveur Ubuntu 22.04/24.04 ou Debian 12 neuf.
# Réglé comme le coturn du VPS principal : mêmes ports, même secret partagé (identifiants éphémères HMAC),
# adresses privées interdites. Pas de TLS : le jeu n'utilise que TURN UDP et TCP sur le port 3478.
#
# Le secret arrive sur l'entrée standard et n'est jamais affiché. Depuis votre PC :
#   scp deploy/relay/install-relay.sh root@NOUVELLE_IP:/root/
#   ssh root@2.24.63.111 cat /etc/coturn.secret | ssh root@NOUVELLE_IP bash /root/install-relay.sh
# Ensuite : ajouter le relais dans /etc/csw-arcade/relays.json sur le VPS principal (voir deploy/relay/README.md).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "À lancer en root." >&2
  exit 1
fi

if [ -t 0 ]; then
  echo "Le secret TURN doit arriver sur l'entrée standard (voir l'en-tête du script)." >&2
  exit 1
fi
IFS= read -r TURN_SECRET || true
TURN_SECRET="$(printf '%s' "$TURN_SECRET" | tr -d '\r\n ')"
if [ "${#TURN_SECRET}" -lt 16 ]; then
  echo "Secret TURN absent ou trop court." >&2
  exit 1
fi

echo "[1/5] Adresse publique…"
PUBLIC_IP="$(curl -4 -fsS --max-time 10 https://api.ipify.org || curl -4 -fsS --max-time 10 https://ifconfig.me || true)"
if ! printf '%s' "$PUBLIC_IP" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "Adresse IPv4 publique introuvable." >&2
  exit 1
fi
PRIVATE_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}' | head -1)"
EXTERNAL="$PUBLIC_IP"
# Derrière un NAT 1:1 (certains clouds), coturn doit connaître les deux adresses
if [ -n "$PRIVATE_IP" ] && [ "$PRIVATE_IP" != "$PUBLIC_IP" ]; then EXTERNAL="$PUBLIC_IP/$PRIVATE_IP"; fi
echo "      $PUBLIC_IP${PRIVATE_IP:+ (interne $PRIVATE_IP)}"

echo "[2/5] Installation de coturn…"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq coturn curl >/dev/null

echo "[3/5] Configuration /etc/turnserver.conf…"
[ -f /etc/turnserver.conf ] && cp /etc/turnserver.conf "/etc/turnserver.conf.bak.$(date +%s)"
umask 077
cat >/etc/turnserver.conf <<EOF
# CSW-Arcade — relais TURN supplémentaire (installé par deploy/relay/install-relay.sh)
listening-port=3478
alt-listening-port=3479
min-port=49152
max-port=65535
realm=csw-arcade.tech
external-ip=${EXTERNAL}
fingerprint
use-auth-secret
static-auth-secret=${TURN_SECRET}
stale-nonce=600
total-quota=300
no-tls
no-dtls
no-cli
no-multicast-peers
no-software-attribute
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=224.0.0.0-255.255.255.255
syslog
simple-log
EOF
chown turnserver:turnserver /etc/turnserver.conf 2>/dev/null || true
chmod 600 /etc/turnserver.conf
unset TURN_SECRET
[ -f /etc/default/coturn ] && sed -i 's/^#*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn

echo "[4/5] Pare-feu (UDP/TCP 3478-3479, UDP 49152-65535)…"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow 3478:3479/udp >/dev/null
  ufw allow 3478:3479/tcp >/dev/null
  ufw allow 49152:65535/udp >/dev/null
  echo "      règles ufw ajoutées"
else
  echo "      ufw inactif : vérifiez aussi le pare-feu du fournisseur (panneau web) pour ces ports"
fi

echo "[5/5] Démarrage…"
systemctl enable coturn >/dev/null 2>&1 || true
systemctl restart coturn
sleep 1
if systemctl is-active --quiet coturn; then
  echo "Relais actif sur ${PUBLIC_IP}:3478."
  echo "Vérification depuis votre PC : node deploy/relay/check-relay.mjs ${PUBLIC_IP}"
  echo "Puis ajoutez-le dans /etc/csw-arcade/relays.json sur le VPS principal (deploy/relay/README.md)."
else
  echo "coturn ne démarre pas : journalctl -u coturn -n 50" >&2
  exit 1
fi
