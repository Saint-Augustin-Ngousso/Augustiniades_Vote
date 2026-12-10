#!/bin/sh
# Sauvegarde de la base (toutes les heures via cron) – conserve 7 jours
set -e
cd /
D=/var/www/augustiniades-vote/backups; mkdir -p $D
sqlite3 /var/www/augustiniades-vote/data/data.db ".backup '$D/data-$(date +%Y%m%d-%H%M).db'"
find $D -name 'data-*.db' -mtime +7 -delete
