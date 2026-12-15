#!/usr/bin/env bash
# Uji kegagalan node + 2PC pada konfigurasi 3 shard. Hasil: hasil/kegagalan.txt
set -uo pipefail
cd "$(dirname "$0")/.."
mkdir -p hasil
exec > >(tee hasil/kegagalan.txt) 2>&1
B=http://localhost:3000

req() { # req METHOD path [body]
  echo "\$ $1 $2 ${3:-}"
  curl -s -m 20 -w '\n  -> HTTP %{http_code} (%{time_total}s)\n' -X "$1" -H 'Content-Type: application/json' ${3:+-d "$3"} "$B$2" | cut -c1-300
}
# Saldo pelanggan dan stok produk, untuk bukti atomisitas
state() { echo "  saldo pelanggan 7 : $(curl -s $B/customers/7 | grep -o '"balance":"[0-9]*"')"
          echo "  stok produk 5     : $(curl -s $B/products/5 | grep -o '"stock":[0-9]*')"; }
prepared() { for s in shard1 shard2 shard3; do
  echo "  in-doubt di $s: $(docker compose exec -T $s psql -U app -d shop -tAc 'SELECT count(*) FROM pg_prepared_xacts')"; done; }
# Docker baru menerapkan restart policy setelah container menyala >10 detik, karena itu ada jeda
wait_app() { for i in $(seq 1 30); do curl -fs $B/health >/dev/null && break; sleep 1; done; sleep 11; }
BUY='{"customer_id":7,"product_id":5,"qty":1}'   # pelanggan di shard2, stok di shard3

./scripts/start.sh 3 >/dev/null 2>&1; wait_app

echo; echo "### 1. Checkout normal (2PC shard2 + shard3)"; state; req POST /checkout "$BUY"; state

echo; echo "### 2. Peserta memilih ABORT: saldo dan stok tidak boleh berubah"
req POST '/checkout?failpoint=vote_no' "$BUY"; state

echo; echo "### 3. Koordinator mati SETELAH prepare, SEBELUM keputusan -> harus ROLLBACK"
req POST '/checkout?failpoint=crash_after_prepare' "$BUY"; sleep 3; wait_app; state; prepared

echo; echo "### 4. Koordinator mati SETELAH keputusan commit -> harus COMMIT saat pulih"
req POST '/checkout?failpoint=crash_after_decision' "$BUY"; sleep 3; wait_app; state; prepared

echo; echo "### 5. Node shard3 mati"
docker compose stop shard3
req GET /health
req GET /customers/7          # shard2: tetap jalan
req GET /customers/8          # shard3: gagal
req GET /products             # replika: tetap jalan
req GET /customers            # scatter strict: gagal
req GET '/customers?partial=true&limit=5'
req GET /reports/sales
req GET '/reports/sales?partial=true'
req POST /checkout "$BUY"                                          # butuh shard3: gagal
req POST /checkout '{"customer_id":7,"product_id":4,"qty":1}'      # shard2 + shard2: jalan
req PUT /products/5/price '{"price":7000}'                         # write-all: gagal
state

echo; echo "### 6. shard3 hidup kembali"
docker compose start shard3; sleep 8
req POST /checkout "$BUY"; req GET /reports/sales; prepared
