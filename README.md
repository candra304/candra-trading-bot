# candra-trading-bot — Bot Telegram Sinyal (tanpa APK)

Bot Telegram yang mengirim sinyal trading otomatis: **RSI14 M5 + EMA50 H1**
untuk **XAUUSD, US100 (USTEC), USDCHF**, data dari **biquote.io** (gratis,
tanpa API key). Jalan sebagai **Cloudflare Worker**, cron tiap **1 menit**,
state di KV, notifikasi ke Telegram.

**Repo ini HANYA bot.** Tidak ada APK, tidak ada chart, tidak ada proxy.
Repo lama (`project-trading-view`, berisi APK + chart + Worker lama)
dibiarkan apa adanya — jangan jalankan Worker lama dan Worker baru ini
bersamaan dengan bot Telegram yang sama, nanti sinyal dobel.

## Yang dipantau

| Label tampil | Kode biquote | Desimal |
|---|---|---|
| XAUUSD | `XAUUSD` | 2 |
| US100 (USTEC) | `USTEC` | 2 |
| USDCHF | `USDCHF` | 5 |

> US100 / NAS100 **tidak ada** di biquote (`"No tick data available for 'US100'"`,
> dicek 2026-11-30). Gantinya **USTEC** (US Tech 100 Index) — label tetap
> "US100 (USTEC)", kode API pakai USTEC.

## Aturan sinyal v1 (jangan ubah tanpa perintah)

- RSI14 M5 cross bawah 30 = BUY, cross atas 70 = SELL — hanya saat candle close
- BUY hanya jika harga di atas EMA50 H1, SELL hanya jika di bawah EMA50 H1
- Entry = open bar M5 berikutnya (= close candle sinyal)
- SL 1x ATR14 M5, TP RR 1.5, exit saat RSI cross 50, max hold 48 bar M5
- Sesi hanya 15:00–03:00 WIB, 1 sinyal per candle close per pair, 1 posisi per pair
- Sinyal datang ~1–2 menit setelah candle close (cron 1 menit)
- Tiap pesan Telegram menyebut nama pair di baris pertama

⚠️ **Logika ini tervalidasi hanya untuk XAUUSD.** US100 (USTEC) & USDCHF
v1 **belum tervalidasi** — forward-test terpisah sebelum dipakai live.
Jangan klaim sudah terbukti.

## Pesan sinyal — Range ATR + lot + batas masuk (bukan harga SL/TP)

Sinyal **tidak menampilkan harga SL/TP** — yang tampil:

- **Range ATR** (jarak SL/TP), **Lot**, **Risk/Reward $** sesuai akun yang diinput
- **Batas masuk**: harga sinyal ± 1x ATR. Kalau harga live sudah bergerak
  **>1x ATR** dari harga sinyal saat pesan dikirim, pesan bilang
  **SKIP — jangan entry, jangan kejar harga**, tunggu sinyal berikutnya.
  Kalau masih dalam batas, pesan bilang masih dalam batas masuk + berapa
  jauh harga sudah bergerak.

Contoh: `Range ATR: $4.26 (SL 1x ATR | TP $6.39 = 1.5x ATR)` +
`Lot: 0.02` + `Risk: $8.52 (0.85%) | Reward: $12.78 | RR 1:1.5` +
`Batas masuk: 3647.68 (1x ATR 4.26 dari harga sinyal 3643.42)`.

Harga SL/TP tetap disimpan di state (untuk cek exit TP/SL), hanya tidak
ditampilkan di pesan. Pesan TP/SL kena & exit RSI ikut menampilkan hasil
dalam $ sesuai lot sinyal.

## Perintah bot (kirim ke bot di Telegram)

Hanya chat id terdaftar yang dijawab. **v6 — bot memakai webhook:**
Telegram mendorong perintah/tombol ke `POST /telegram` (balasan dalam
hitungan detik), bukan lagi diambil lewat polling `getUpdates` tiap
cron run (balasan bisa telat sampai 1 menit). Webhook didaftarkan
otomatis sekali lewat `setWebhook` (URL + `secret_token` acak yang
disimpan di state, dicek di header tiap POST masuk); kalau gagal,
dicoba lagi run berikutnya. Selama webhook belum aktif, polling tetap
jalan sebagai fallback. Sinyal tidak berubah: tetap cron 1 menit,
jadi sinyal tetap datang ~1–2 menit setelah candle close — yang jadi
detik hanya balasan perintah.

| Perintah | Fungsi |
|---|---|
| `/akun` | **Tap tombol** $1000 / $2500 / $5000, atau ketik nominal lain (`/akun 7500`) |
| `/risk` | **Tap tombol** 0.5% / 1% / 2%, atau ketik persen (`/risk 1`) |
| `/lot` | Lihat setting akun + contoh lot tiap pair dari ATR terakhir |
| `/status` | Harga + RSI M5 + EMA50 H1 + posisi terbuka + akun |
| `/cek` | Hasil cek market barusan |
| `/dashboard` | Dasbor lengkap: status, semua pair, posisi, sesi, akun, sinyal hari ini |
| `/help` | Daftar perintah |

Tombol menu (☰) di Telegram menampilkan semua perintah di atas —
didaftarkan otomatis oleh Worker lewat `setMyCommands` (sekali setelah
deploy; kalau gagal, dicoba lagi run berikutnya). Aturan tetap: setiap
bot Telegram yang dibuat harus mendaftarkan perintahnya.

Default akun: **$1000**, risk **1%**/trade (max 10%).

**Lot standar MT5/cTrader:** XAUUSD 1 lot = 100 oz, US100 1 lot =
$1/poin, USDCHF 1 lot = 100.000 unit base. Dibulatkan **ke bawah**
ke 0.01 (tidak pernah ke atas). Kalau hitungan < 0.01, dipakai 0.01 +
peringatan (risk aktual melebihi setting — akun terlalu kecil untuk ATR itu).

## Anti-hilang (pesan tidak boleh hilang diam-diam)

- `sendTelegram` retry 3x dalam satu run.
- Yang tetap gagal masuk antrean `pendingMessages` di KV, di-retry tiap
  run berikutnya (kedaluwarsa 6 jam, max 20 pesan).
- Bug v1 yang diperbaiki: sinyal BUY XAUUSD 19:10 WIB 2026-11-30 tidak
  sampai karena kirim gagal 1x lalu posisi tetap tercatat.

## Batas gratis (kenapa ini muat di free tier)

- **Workers free: 100.000 request/hari.** Worker ini: 1.440 cron run/hari
  (tiap 1 menit) + sesekali buka `/` / `/test`. Sangat muat.
- **KV free: 100.000 reads/hari, 1.000 writes/hari, 1 GB.** Worker ini:
  1.440 reads/hari + write **HANYA** saat ada perubahan penting (posisi
  buka/tutup, antrean pending, setting akun, offset perintah) ATAU paling
  cepat 1x per candle M5 baru — total **~288 writes/hari**. KV **tidak
  pernah** ditulis tiap run.
- Tiap run cuma ~7 fetch (6 OHLC + 1 tick batch + Telegram kalau ada sinyal).

## File

| File | Isi |
|---|---|
| `wrangler.toml` | Nama Worker `candra-trading-bot`, cron `* * * * *`, binding KV `WATCHER_STATE` |
| `src/worker.js` | `scheduled()` (cron) + `fetch()` (`/` status, `/test` cek manual, `/telegram` webhook) + logika sinyal + perintah/tombol Telegram |
| `src/config.js` | **Satu tempat**: pair + indikator aktif + aturan strategi |
| `src/indicators.js` | Fungsi murni RSI, EMA, SMA, ATR, Z-Score + template custom |
| `test-worker-logic.js` | Test logika + integrasi mock KV/fetch (tanpa internet/token) |
| `package.json` | `npm test` / `npm run deploy` / `npm run dev`, `"type": "module"` |

## Deploy — cara 1: hubungkan repo ke Cloudflare (otomatis tiap push)

1. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Connect to Git** →
   pilih repo **`candra304/candra-trading-bot`** (beri akses GitHub App kalau diminta).
2. Saat diminta, buat **KV namespace** `WATCHER_STATE` (Dashboard → Workers & Pages →
   KV → Create) lalu bind ke Worker ini (Settings → Variables → KV Namespace Bindings).
3. Isi **secrets** (Dashboard → Worker → Settings → Variables → Add Secret):
   `TELEGRAM_BOT_TOKEN` (token dari @BotFather) dan `TELEGRAM_CHAT_ID` (dari @userinfobot).
   Token/chat id **tidak pernah** ditulis di file/GitHub.
4. Deploy pertama selesai → Worker hidup di
   `https://candra-trading-bot.<nama-kamu>.workers.dev`, cron 1 menit langsung aktif.
5. Setiap push ke `main` otomatis deploy ulang. **Jangan jalankan Worker lama
   (`trading-view-project`) bersamaan dengan yang baru** — matikan/hapus yang
   lama dulu supaya sinyal tidak dobel.

## Deploy — cara 2: pakai Wrangler (dari PC/Termius)

Butuh: akun Cloudflare, Node 20+, Wrangler (`npm install -g wrangler` sekali saja).

```bash
git clone https://github.com/candra304/candra-trading-bot.git
cd candra-trading-bot
npm install -g wrangler
npx wrangler login                  # buka link yang muncul, Allow
```

Buat KV namespace (untuk simpan state):

```bash
npx wrangler kv namespace create WATCHER_STATE
npx wrangler kv namespace create WATCHER_STATE --preview
```

Masing-masing mengeluarkan satu `id`. Buka `wrangler.toml`, ganti:
- `id = "REPLACE_WITH_YOUR_KV_NAMESPACE_ID"` → id yang pertama
- `preview_id = "REPLACE_WITH_YOUR_KV_PREVIEW_ID"` → id yang kedua (`--preview`)

Jangan deploy sebelum ini diganti — deploy akan gagal kalau id masih placeholder.

Isi secrets Telegram (token TIDAK pernah di file/GitHub):

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
# tempel token bot, Enter
npx wrangler secret put TELEGRAM_CHAT_ID
# ketik chat id, Enter
```

Test logika dulu (tanpa deploy, tanpa internet):

```bash
node test-worker-logic.js
```

Harus keluar sekian puluh lulus, **0 gagal**. Kalau ada yang gagal,
jangan deploy.

Deploy:

```bash
npx wrangler deploy
```

Kalau berhasil, keluar URL seperti:
`https://candra-trading-bot.<nama-kamu>.workers.dev`
Cron langsung aktif — tidak perlu menekan apa-apa lagi.

## Test kirim Telegram

Buka di browser HP:

```
https://candra-trading-bot.<nama-kamu>.workers.dev/test
```

Halaman itu menjalankan 1 putaran cek + mengirim **pesan boot** ke
Telegram (harga, RSI, EMA50 H1 ketiga pair + setting akun). Kalau pesan
itu masuk, berarti token benar, KV benar, dan Worker hidup. Halaman `/test`
menampilkan juga JSON hasil run-nya (`messagesSent`, `errors`).

Buka URL tanpa `/test` kapan saja untuk cek status + state terakhir
dari KV (tanpa kirim Telegram).

## Cek & rawat

```bash
npx wrangler tail                    # lihat log live (sinyal, error)
npx wrangler kv key get --namespace-id=<ID-KV> "state:v1"
                                     # lihat state tersimpan (posisi terbuka dll)
```

- **Ganti token bot:** `npx wrangler secret put TELEGRAM_BOT_TOKEN` lagi,
  lalu `npx wrangler deploy` ulang.
- **Reset state (mulai dari nol):**
  `npx wrangler kv key delete --namespace-id=<ID-KV> "state:v1"` —
  run berikutnya dianggap "pertama kali" dan kirim pesan boot lagi.
- **Berhenti total:** Cloudflare Dashboard → Workers & Pages →
  `candra-trading-bot` → Settings → Delete, atau hapus cron di
  `wrangler.toml` lalu deploy ulang.
- **Ubah strategi / tambah indikator:** edit `src/config.js` /
  `src/indicators.js`, test lokal, lalu deploy ulang.

## Kalau biquote mati

Worker tidak pernah membuat candle palsu. Kalau API gagal, run itu
dicatat di `errors` (kelihatan di `/test` dan `wrangler tail`), state
lama dipakai, dan percobaan diulang otomatis di cron berikutnya
(1 menit lagi). Sinyal yang terlewat saat mati tidak dikirim susulan —
hanya candle terbaru yang dievaluasi.
