# E-commerce dengan Database Terdistribusi

Aplikasi toko online sederhana dengan database PostgreSQL yang dibagi ke 3 shard, dijalankan dengan Docker Compose.

## Fitur
- Sharding horizontal dengan `ID % jumlah_shard`, dan katalog produk yang direplikasi
- Query satu shard, scatter-gather, dan agregasi lintas shard
- Checkout lintas shard dengan Two-Phase Commit (2PC) beserta pemulihannya
- Skrip uji kegagalan node dan benchmark untuk 1, 2, 3 shard

## Teknologi
Node.js (Express), PostgreSQL 17, Docker Compose, autocannon

## Pembagian data
| Data | Penempatan |
|---|---|
| Pelanggan, pesanan, item pesanan | Di-shard menurut ID pelanggan |
| Stok | Di-shard menurut ID produk |
| Katalog produk | Disalin ke semua shard |

## Cara menjalankan
Butuh Docker dan Docker Compose. Node.js hanya diperlukan untuk benchmark.
```bash
chmod +x scripts/*.sh
./scripts/start.sh 3          # data lama dihapus dan diisi ulang
```
Buka <http://localhost:3000>.

```bash
./scripts/test-kegagalan.sh   # uji kegagalan node dan 2PC
```
```bash
# benchmark tiap shard, ubah angka setelah start.sh bergiliran (1,2,3)
./scripts/start.sh 1
npx autocannon -c 20 -d 15 http://localhost:3000/customers/7
npx autocannon -c 20 -d 15 http://localhost:3000/customers
npx autocannon -c 20 -d 15 http://localhost:3000/products
```

## API
| Endpoint | Fungsi |
|---|---|
| `GET /health` | Status tiap shard |
| `GET /customers/:id` | Profil dan pesanan (satu shard) |
| `GET /customers` | Daftar pelanggan (scatter-gather) |
| `GET /products`, `GET /products/:id` | Katalog dan stok |
| `PUT /products/:id/price` | Ubah harga di semua shard (2PC) |
| `POST /checkout` | Beli produk |
| `GET /reports/sales` | Laporan penjualan lintas shard |

## Dokumentasi
`PANDUAN.md`: instalasi dari nol (Windows, WSL, Docker)

## Catatan
Proyek untuk tugas kuliah, bukan untuk produksi: password database masih sederhana, belum ada autentikasi,
dan `failpoint` (simulasi kegagalan) sengaja diaktifkan.
