# Panduan: Windows + WSL Ubuntu + Docker

Docker dipasang langsung di dalam Ubuntu (Docker Engine), **tanpa Docker Desktop**, supaya lebih ringan.
Syarat: Windows 11, atau Windows 10.

## 1. Pasang WSL + Ubuntu
Buka **PowerShell sebagai Administrator**:
```powershell
wsl --install -d Ubuntu
```
Restart laptop. Buka aplikasi **Ubuntu**, buat username dan password. Cek di PowerShell:
```powershell
wsl --list --verbose
```
Kolom VERSION harus **2**. Kalau 1: `wsl --set-version Ubuntu 2`.

### (Opsional) Batasi RAM WSL
Di PowerShell: `notepad $env:USERPROFILE\.wslconfig`, isi:
```ini
[wsl2]
memory=4GB
processors=4
```
Lalu `wsl --shutdown` dan buka Ubuntu lagi.

## 2. Pasang Docker (semua perintah berikut di terminal Ubuntu)
```bash
sudo apt update
sudo apt install -y ca-certificates curl unzip
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

sudo tee /etc/apt/sources.list.d/docker.sources <<EOF_DOCKER
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF_DOCKER

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker $USER
```
**Tutup terminal Ubuntu, buka lagi** (agar grup `docker` aktif), lalu:
```bash
docker run hello-world
docker compose version
```
Kalau muncul `Cannot connect to the Docker daemon`:
```bash
sudo systemctl enable --now docker
```
Kalau `systemctl` menolak (systemd belum aktif): jalankan `printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf`
(ini menimpa isi file lama), lalu `wsl --shutdown` di PowerShell dan buka Ubuntu lagi.

## 3. Pasang Node.js (hanya untuk autocannon)
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash
source ~/.bashrc
nvm install 22
node -v
```

## 4. Masuk ke direktori proyek
Masuk ke direktori proyek ecommerce-terdistribusi
```bash
cd ~
cd ecommerce-terdistribusi
```
jika folder belum ada lakukan `git clone`, baru masuk ke direktori proyek
```bash
cd ~
git clone https://github.com/aishtooru/ecommerce-terdistribusi.git
```

## 5. Jalankan
```bash
./scripts/start.sh 3
```
Setiap menjalankan `start.sh`, data lama dihapus.

Buka di browser Windows: <http://localhost:3000>

## 6. Coba fitur
```bash
curl localhost:3000/customers/7          # satu shard
curl localhost:3000/customers            # scatter-gather
curl localhost:3000/products             # tabel replikasi
curl localhost:3000/reports/sales        # agregasi lintas shard
curl -X POST localhost:3000/checkout -H 'Content-Type: application/json' \
     -d '{"customer_id":7,"product_id":5,"qty":1}'     # 2PC: shard2 + shard3
```
Melihat isi satu shard:
```bash
docker compose exec shard2 psql -U app -d shop -c 'SELECT * FROM customers LIMIT 5'
```

## 7. Uji kegagalan node
```bash
./scripts/test-kegagalan.sh
```
Hasil di `hasil/kegagalan.txt`. `HTTP 000` pada skenario 3 dan 4 memang disengaja (koordinator dimatikan).

## 8. Benchmark 1, 2, 3 shard
```bash
./scripts/start.sh 1     # ulangi dengan 2 dan 3
npx autocannon -c 20 -d 15 http://localhost:3000/customers/7
npx autocannon -c 20 -d 15 http://localhost:3000/customers
npx autocannon -c 20 -d 15 http://localhost:3000/products
```
Di output autocannon: *Req/Sec* kolom Avg, *Latency* kolom Avg dan 99%.

## 9. Selesai
```bash
docker compose stop      # berhenti, data tetap
docker compose down -v   # opsional, ini menghapus semua termasuk data
```
