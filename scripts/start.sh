#!/usr/bin/env bash
# ./scripts/start.sh [jumlah_shard 1|2|3]
set -euo pipefail
cd "$(dirname "$0")/.."
export SHARD_COUNT="${1:-3}"
docker compose down -v --remove-orphans
docker compose up -d --build
for i in $(seq 1 60); do
  curl -fs localhost:3000/health >/dev/null && break
  [ "$i" = 60 ] && { echo "Aplikasi tidak menyala. Cek: docker compose logs app"; exit 1; }
  sleep 1
done
docker compose exec -T app node src/seed.js
curl -s localhost:3000/health; echo
