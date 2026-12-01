/**
 * Worker — Multi-Pair Watcher, versi Cloudflare Workers
 * ======================================================
 * Alternatif (fallback) dari watcher/server.js di Altare VPS. Logika
 * sinyal SAMA PERSIS dengan watcher VPS — hanya cara jalan & cara
 * simpan state yang beda, karena Workers itu stateless dan tidak
 * punya loop `setInterval`.
 *
 * Pair: XAUUSD, US100 (kode biquote: USTEC — "US100"/"NAS100" TIDAK ADA
 * di biquote, dicek 2026-11-30), dan USDCHF. Label tampil
 * "US100 (USTEC)", kode API pakai USTEC.
 *
 * Sumber data TUNGGAL (sama persis dengan chart & watcher VPS):
 *   biquote.io — gratis, tanpa API key, tanpa daftar
 *   OHLC per pair: GET https://biquote.io/api/<SYMBOL>/ohlc?interval=5m&limit=300
 *                   GET https://biquote.io/api/<SYMBOL>/ohlc?interval=1h&limit=120
 *   Live tick batch: GET https://biquote.io/api/latest?symbols=XAUUSD&symbols=USTEC&symbols=USDCHF
 *                      (pakai `mid`, karena `last` selalu 0)
 *   Interval biquote: 1m, 5m, 15m, 30m, 1h, 4h, 1d — M5 dan H1 diambil
 *   LANGSUNG dari API, tidak perlu agregasi manual.
 *   Bar dikembalikan API newest-first, jadi di-reverse ke chronological.
 *
 * Strategi v1 — SAMA untuk semua pair (jangan ubah tanpa perintah):
 *   - RSI14 M5 cross down through 30 = BUY, cross up through 70 = SELL
 *   - Entry di open bar M5 berikutnya (= close candle sinyal)
 *   - BUY hanya jika harga di atas EMA50 H1, SELL hanya jika di bawah EMA50 H1
 *   - SL 1x ATR14 M5, TP RR 1.5, exit saat RSI cross 50, max hold 48 bar M5
 *   - Sesi hanya 15:00–03:00 WIB
 *   - Sinyal HANYA saat candle close, max 1 sinyal per candle per pair,
 *     tidak ada pengulangan arah yang sama selama posisi pair itu masih terbuka.
 *   ⚠️ Logika ini TERVALIDASI hanya untuk XAUUSD. Untuk USDCHF dan
 *   US100/USTEC ini v1 yang BELUM tervalidasi — harus forward-test
 *   terpisah sebelum dipakai live. Jangan klaim sudah terbukti.
 *
 * Cara jalan di Workers (beda dari VPS):
 *   - Cron trigger tiap 1 menit (lihat [triggers] di wrangler.toml)
 *     memanggil `scheduled()`, yang menjalankan SATU putaran cek
 *     (ambil OHLC 3 pair, evaluasi candle close, cek TP/SL, kirim
 *     Telegram kalau ada sinyal/exit). Tidak ada polling tiap detik.
 *   - State per pair (candle terakhir, posisi terbuka, anti-spam)
 *     disimpan di KV (`WATCHER_STATE`, key `state:v1`) supaya tidak
 *     kirim sinyal dobel antar cron run. KV HANYA ditulis kalau ada
 *     perubahan PENTING (posisi buka/tutup, antrean pending, setting
 *     akun, offset perintah) ATAU paling cepat 1x per candle M5 baru
 *     (snapshot harga/RSI/EMA). Dengan cron 1 menit (= 1.440 run/hari),
 *     aturan ini menjaga writes tetap ~288/hari — jauh di bawah batas
 *     gratis KV 1.000 writes/hari. JANGAN PERNAH tulis KV tiap run.
 *   - Pesan boot/test dikirim SEKALI saat Worker pertama kali jalan
 *     (KV masih kosong) atau saat endpoint `/test` dibuka manual.
 *
 * Batasan yang JUJUR (baca sebelum pakai):
 *   - Sinyal datang ~1–2 menit setelah candle close (cron 1 menit;
 *     API biquote kadang belum menandai candle yang baru close).
 *     Candle yang terlewat tetap dievaluasi, tapi hanya candle
 *     terbaru yang dikirim sinyalnya.
 *   - TP/SL dicek dari harga tick saat cron jalan (tiap 1 menit),
 *     BUKAN tiap detik seperti VPS. Kalau harga menyentuh TP/SL lalu
 *     balik dalam 1 menit yang sama, sentuhan itu bisa tidak ketahuan.
 *   - KV itu eventually consistent: kalau dua cron run berdekatan,
 *     sangat jarang bisa terjadi sinyal dobel. Anti-spam per pair
 *     tetap membatasi jadi max 1 sinyal per arah per posisi.
 *
 * Secrets (JANGAN pernah ditulis di file ini / di GitHub):
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID — diisi lewat
 *   `wrangler secret put ...` atau dashboard Cloudflare.
 *
 * Test logika: node test-worker-logic.js  (tanpa internet/token)
 *
 * v2 — TELEGRAM-ONLY (2026-11-30, perintah Candra: "lupakan APK, jalan
 * full di bot Tele"): APK DITOLAK Candra 19:20 WIB ("Apk nya jelek skip
 * aja") — tidak dikembangkan lagi, jangan ditawarkan ulang tanpa dia
 * yang minta. Logika sinyal TETAP SAMA PERSIS (RSI M5 + EMA50 H1).
 * Yang berubah di v2, semuanya di sisi Telegram:
 *   1. ANTI-HILANG: pesan yang gagal terkirim TIDAK lagi dibuang diam-
 *      diam (bug v1: sinyal BUY XAUUSD 19:10 WIB tidak sampai karena
 *      kirim gagal 1x lalu posisi tetap tercatat). Pesan gagal masuk
 *      antrean `pendingMessages` di KV, di-retry tiap run berikutnya
 *      (max 6 jam), dan `sendTelegram` retry 3x di dalam satu run.
 *   2. PERINTAH BALAS: bot menjawab chat dari Candra (polling
 *      getUpdates tiap cron run, tanpa webhook): /status, /cek, /help.
 *      Hanya chat id yang terdaftar yang dijawab.
 *
 * v3 — LOT SIZE (2026-11-30, perintah Candra): sinyal TIDAK lagi
 * menampilkan harga SL/TP — yang tampil RANGE ATR + LOT + RISK/REWARD
 * sesuai akun yang diinput (/akun 1000/2500/5000, /risk 1). Lot standar
 * MT5/cTrader (XAUUSD 1 lot = 100 oz, US100 1 lot = $1/poin, USDCHF
 * 1 lot = 100.000), dibulatkan KE BAWAH ke 0.01. SL/TP tetap disimpan
 * di state untuk cek exit, hanya tidak ditampilkan. Perintah baru:
 * /akun, /risk, /lot. (Catatan 19:30 WIB: APK akhirnya DIBIARKAN SAJA
 * oleh Candra — tidak dihapus, tidak diperbaiki lagi; fokus tetap bot.)
 *
 * v4 — REPO BARU candra-trading-bot (2026-11-30, perintah Candra:
 * "Gas pindah ke repo baru tampa apk"): repo ini HANYA bot Telegram,
 * tanpa APK, tanpa chart, tanpa proxy /api/* (proxy tinggal di repo
 * lama, dipakai chart web lama). Yang berubah di v4:
 *   1. Cron tiap 1 menit (dulu 5 menit) — sinyal datang ~1–2 menit
 *      setelah candle close. KV tetap hemat: tulis HANYA kalau ada
 *      perubahan penting ATAU paling cepat 1x per candle M5 baru
 *      (~288 writes/hari, jauh di bawah batas gratis 1.000/hari).
 *   2. BATAS MASUK di pesan sinyal: pesan menyebut harga sinyal +
 *      batas 1x ATR. Kalau harga live sudah bergerak >1x ATR dari
 *      harga sinyal saat pesan dikirim, pesan bilang SKIP — jangan
 *      entry, jangan kejar harga.
 *   3. TOMBOL INLINE: /akun dan /risk bisa dipakai dengan tap tombol
 *      ($1000/$2500/$5000 dan 0.5%/1%/2%) lewat callback_query;
 *      perintah teks /akun <n>, /risk <n>, /lot tetap jalan.
 *      Hanya chat id terdaftar yang boleh pakai perintah/tombol.
 *
 * v5 — DASHBOARD + TOMBOL MENU (2026-12-01, perintah Candra:
 * "Buat bot untuk bisa menampilkan dasbornya" + "Tambah kan tombol
 * menu setiap buat bot di telegram"):
 *   1. Perintah baru /dashboard — dasbor lengkap dalam satu pesan:
 *      status watcher, harga + RSI + EMA50 H1 + jarak ke EMA per pair,
 *      posisi terbuka + lot + risk/reward, sesi (buka/tutup), akun,
 *      dan ringkasan hari ini dari tradeLog (sinyal + hasil trade).
 *   2. tradeLog di state: tiap sinyal dicatat saat posisi dibuka,
 *      ditutup saat exit (TP/SL/RSI 50/max hold) dengan PnL $ + R.
 *      Max 50 entri terakhir.
 *   3. TOMBOL MENU Telegram: perintah didaftarkan lewat
 *      setMyCommands (BOT_COMMANDS) supaya tombol menu (☰) di
 *      Telegram menampilkan semua perintah. Didaftarkan otomatis
 *      saat run pertama setelah deploy (flag commandsRegistered di
 *      state); kalau gagal, dicoba lagi run berikutnya.
 *      ATURAN TETAP: setiap bot Telegram yang dibuat harus
 *      mendaftarkan perintahnya lewat setMyCommands.
 *
 * v6 — WEBHOOK (2026-12-01, perintah Candra: "Lelet bot nya" -> "Gas"
 *      saat ditawari webhook):
 *   1. Perintah/tombol TIDAK lagi diambil lewat polling getUpdates
 *      tiap cron run (balasan bisa telat sampai 1 menit). Telegram
 *      sekarang MENDORONG update ke POST /telegram — balasan masuk
 *      dalam hitungan detik.
 *   2. Webhook didaftarkan sekali lewat setWebhook (URL + secret_token
 *      acak yang disimpan di state.webhookSecret, dicek di header
 *      x-telegram-bot-api-secret-token tiap POST masuk). Kalau gagal,
 *      dicoba lagi run berikutnya (seperti setMyCommands).
 *   3. Logika perintah TIDAK diduplikasi: route /telegram memakai
 *      ulang pollTelegramCommands lewat fetcher palsu yang
 *      mengembalikan update itu sebagai hasil getUpdates.
 *   4. Selama webhook belum aktif, polling tetap jalan (fallback).
 *      Setelah aktif, cron TIDAK lagi memanggil getUpdates (Telegram
 *      menjawab 409 kalau webhook aktif dan getUpdates dipanggil).
 *   Sinyal TIDAK berubah: tetap cron 1 menit + biquote, jadi sinyal
 *   tetap datang ~1–2 menit setelah candle close. Yang jadi detik
 *   hanya balasan perintah (/status, /dashboard, /akun, /risk, ...).
 */
import { PAIRS, STRATEGY, DEFAULT_ACCOUNT } from './config.js';
import { calcRSI, calcEMA, calcATR } from './indicators.js';

const BIQUOTE = 'https://biquote.io/api';
const STATE_KEY = 'state:v1';

// ---------- Format & waktu (sama persis dengan watcher/server.js) ----------
export function fmtPrice(v, decimals) {
  return v == null ? '—' : Number(v).toFixed(decimals);
}

export function displayLabel(pair) {
  // Di pesan Telegram, USTEC ditulis lengkap supaya tidak bingung.
  return pair.symbol === 'USTEC' ? 'US100 (USTEC)' : pair.label;
}

export function wibParts(date) {
  // WIB = UTC+7. Perhitungan manual supaya tidak tergantung locale.
  const utc = date.getTime() + date.getTimezoneOffset() * 60000;
  const wib = new Date(utc + 7 * 3600000);
  return { date: wib, hour: wib.getHours(), minute: wib.getMinutes() };
}

export function isInSession(date) {
  const { hour } = wibParts(date);
  return hour >= STRATEGY.sessionStartHour || hour < STRATEGY.sessionEndHour; // 15:00–03:00 WIB
}

export function fmtWIB(date) {
  const { date: w } = wibParts(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(w.getDate())}/${p(w.getMonth() + 1)}/${w.getFullYear()} ${p(w.getHours())}:${p(w.getMinutes())}:${p(w.getSeconds())} WIB`;
}

// ---------- Evaluasi sinyal pada SATU candle M5 yang baru close ----------
// `decimals` hanya untuk format pesan alasan (logika tidak pakai desimal).
export function evaluateSignal({ candle, prevRsi, currRsi, ema50h1, atr, closeTime, decimals = 2 }) {
  const f = (v) => fmtPrice(v, decimals);
  if (prevRsi == null || currRsi == null) return { reason: 'RSI belum cukup data' };
  if (ema50h1 == null) return { reason: 'EMA50 H1 belum cukup data (butuh 50 candle H1)' };
  if (atr == null) return { reason: 'ATR belum cukup data' };
  if (!isInSession(closeTime)) return { reason: 'di luar sesi 15:00–03:00 WIB' };

  const entry = candle.close; // entry = open bar berikutnya = close candle sinyal
  let direction = null;
  if (prevRsi >= STRATEGY.rsiBuyBelow && currRsi < STRATEGY.rsiBuyBelow) direction = 'BUY';
  else if (prevRsi <= STRATEGY.rsiSellAbove && currRsi > STRATEGY.rsiSellAbove) direction = 'SELL';
  if (!direction) return { reason: `tidak ada cross (RSI ${prevRsi.toFixed(1)} → ${currRsi.toFixed(1)})` };

  // Filter arah EMA50 H1 — penentu utama, tanpa ini sinyal dibatalkan.
  if (direction === 'BUY' && entry <= ema50h1) {
    return { reason: `BUY dibatalkan filter: harga ${f(entry)} di bawah EMA50 H1 ${f(ema50h1)}` };
  }
  if (direction === 'SELL' && entry >= ema50h1) {
    return { reason: `SELL dibatalkan filter: harga ${f(entry)} di atas EMA50 H1 ${f(ema50h1)}` };
  }

  const sl = direction === 'BUY' ? entry - STRATEGY.atrSlMultiplier * atr : entry + STRATEGY.atrSlMultiplier * atr; // SL 1x ATR
  const tp = direction === 'BUY' ? entry + STRATEGY.tpRr * atr : entry - STRATEGY.tpRr * atr; // TP RR 1.5
  return { direction, entry, sl, tp, atr, rsi: currRsi, prevRsi, ema50h1, closeTime };
}

// Exit saat RSI kembali ke 50 (dari ekstrem): BUY exit saat RSI cross UP 50,
// SELL exit saat RSI cross DOWN 50.
export function isRsiExit(position, prevRsi, currRsi) {
  if (prevRsi == null || currRsi == null) return false;
  if (position.direction === 'BUY') return prevRsi < STRATEGY.rsiExit && currRsi >= STRATEGY.rsiExit;
  if (position.direction === 'SELL') return prevRsi > STRATEGY.rsiExit && currRsi <= STRATEGY.rsiExit;
  return false;
}

// ---------- biquote ----------
async function fetchJSON(url, fetcher) {
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} dari ${url}`);
  return res.json();
}

// Bar API newest-first -> ubah ke chronological.
export function normalizeBars(json) {
  const bars = (json.bars || []).map((b) => ({
    time: Math.floor(new Date(b.openTime).getTime() / 1000),
    open: b.open, high: b.high, low: b.low, close: b.close,
    volume: b.tickVolume || 0,
    isOpen: !!b.isOpen,
  }));
  bars.sort((a, b) => a.time - b.time);
  return bars;
}

async function fetchOHLC(symbol, interval, limit, fetcher) {
  const json = await fetchJSON(`${BIQUOTE}/${symbol}/ohlc?interval=${interval}&limit=${limit}`, fetcher);
  return normalizeBars(json);
}

// EMA50 H1 yang berlaku pada waktu `m5Time`: EMA dari candle H1 terakhir
// yang sudah close sebelum/saat itu.
export function ema50AtTime(h1Bars, h1Ema, m5Time) {
  let val = null;
  for (let i = 0; i < h1Bars.length; i++) {
    if (h1Bars[i].time <= m5Time && !h1Bars[i].isOpen && h1Ema[i] != null) val = h1Ema[i];
    else if (h1Bars[i].time > m5Time) break;
  }
  return val;
}

// ---------- Telegram ----------
// v2: kirim dengan RETRY 3x (jeda 1 detik). v1 hanya coba 1x — kalau
// gagal, sinyal hilang diam-diam. Return true hanya kalau Telegram
// menjawab ok.
export async function sendTelegram(env, text, fetcher = fetch, extra = {}) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.log('TELEGRAM TIDAK DIKIRIM (secret belum diisi): ' + text.replace(/\n/g, ' | '));
    return false;
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, ...extra }),
      });
      const data = await res.json();
      if (data.ok) return true;
      console.log(`Telegram gagal (percobaan ${attempt}/3): ${JSON.stringify(data)}`);
    } catch (e) {
      console.log(`Telegram error (percobaan ${attempt}/3): ${e.message}`);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

// v4 — jawab tap tombol inline (callback_query): menghilangkan spinner
// "loading" di tombol. Gagal menjawab tidak fatal (tombol tetap bekerja
// lewat pesan konfirmasi yang dikirim terpisah).
export async function answerCallbackQuery(env, callbackQueryId, text, fetcher = fetch) {
  if (!env.TELEGRAM_BOT_TOKEN || !callbackQueryId) return false;
  try {
    const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId, ...(text ? { text } : {}) }),
    });
    const data = await res.json();
    return !!data.ok;
  } catch (e) {
    console.log('answerCallbackQuery gagal: ' + e.message);
    return false;
  }
}

// ---------- Perintah bot (polling getUpdates, tanpa webhook) ----------
// Cron tiap 1 menit juga mengambil pesan masuk dari Candra dan menjawab:
//   /status — harga + RSI M5 + EMA50 H1 + posisi terbuka per pair
//   /cek    — hasil cek market yang BARUSAN jalan di run ini
//   /help   — daftar perintah
// Hanya chat id terdaftar yang dijawab; chat lain diabaikan (tapi offset
// tetap maju supaya tidak diproses ulang). Tanpa webhook, jadi tidak
// perlu token diekspos ke mana-mana: token sudah ada sebagai secret.
export function statusMessage(state) {
  const lines = ['📊 STATUS — RSI M5 + EMA50 H1'];
  const acc = state.account || { ...DEFAULT_ACCOUNT };
  lines.push(`Akun: $${acc.balance.toLocaleString('en-US')} | Risk/trade: ${acc.riskPct}%`);
  for (const pair of PAIRS) {
    const s = state.snapshots?.[pair.symbol];
    const pst = state.pairs?.[pair.symbol];
    const d = pair.decimals;
    if (s) {
      lines.push(
        `${displayLabel(pair)}: ${fmtPrice(s.lastClose, d)} | RSI ${s.rsi != null ? s.rsi.toFixed(1) : '—'} | EMA50 H1 ${fmtPrice(s.ema50, d)}`,
      );
    } else {
      lines.push(`${displayLabel(pair)}: data belum masuk`);
    }
    if (pst?.openPosition) {
      const p = pst.openPosition;
      lines.push(`  🔓 Posisi ${p.direction}: entry ${fmtPrice(p.entry, d)} | SL ${fmtPrice(p.sl, d)} | TP ${fmtPrice(p.tp, d)}`);
    } else {
      lines.push('  (tidak ada posisi terbuka)');
    }
  }
  lines.push(`Sesi: ${isInSession(new Date()) ? 'DALAM SESI (15:00–03:00 WIB)' : 'di luar sesi (15:00–03:00 WIB)'}`);
  if (state.snapshotsAt) lines.push(`Data per: ${fmtWIB(new Date(state.snapshotsAt))}`);
  if (state.pendingMessages?.length) lines.push(`⚠️ Pesan tertunda (gagal kirim, di-retry otomatis): ${state.pendingMessages.length}`);
  lines.push(`Waktu: ${fmtWIB(new Date())}`);
  return lines.join('\n');
}

export function helpMessage() {
  return [
    '🤖 Bot Sinyal — RSI M5 + EMA50 H1 (XAUUSD, US100, USDCHF)',
    'Sesi 15:00–03:00 WIB. Sinyal + TP/SL dikirim otomatis.',
    '',
    'Perintah:',
    '/status — harga, RSI, EMA50 H1, posisi terbuka, akun',
    '/cek — hasil cek market barusan',
    '/dashboard — dasbor lengkap: status, semua pair, posisi, sesi, akun, hari ini',
    '/akun — tap tombol $1000/$2500/$5000, atau /akun <nominal> (contoh: /akun 2500)',
    '/risk — tap tombol 0.5%/1%/2%, atau /risk <persen> (contoh: /risk 1)',
    '/lot — lihat setting akun + contoh lot per pair dari ATR terakhir',
    '/help — pesan ini',
    '',
    'Sinyal menampilkan Range ATR + lot + risk/reward sesuai akunmu (bukan harga SL/TP). Lot standar MT5/cTrader.',
  ].join('\n');
}

// v3: pesan /lot — setting akun + contoh lot tiap pair dari ATR terakhir.
// Contoh ini ilustrasi saja (ATR berubah tiap candle) — lot final selalu
// dihitung dari ATR saat sinyal keluar.
export function lotMessage(state) {
  const acc = state.account || { ...DEFAULT_ACCOUNT };
  const lines = [
    '📐 LOT — sesuai akunmu',
    `Akun: $${acc.balance.toLocaleString('en-US')} | Risk/trade: ${acc.riskPct}% (=$${((acc.balance * acc.riskPct) / 100).toFixed(2)})`,
  ];
  for (const pair of PAIRS) {
    const s = state.snapshots?.[pair.symbol];
    if (!s || s.atr == null || s.lastClose == null) {
      lines.push(`${displayLabel(pair)}: ATR belum masuk`);
      continue;
    }
    const li = calcLot(pair, s.atr, s.lastClose, acc);
    const warn = li.minLotWarning ? ' ⚠️ lot minimal!' : '';
    lines.push(
      `${displayLabel(pair)}: ATR ${fmtPrice(s.atr, pair.decimals)} → Lot ${li.lot.toFixed(2)} | Risk $${li.riskUsd.toFixed(2)} | Reward $${li.rewardUsd.toFixed(2)}${warn}`,
    );
  }
  lines.push('Ubah: /akun 2500 lalu /risk 1');
  return lines.join('\n');
}

// ---------- v5 — Dasbor + tombol menu Telegram ----------
// BOT_COMMANDS: daftar perintah yang didaftarkan ke Telegram lewat
// setMyCommands, supaya tombol menu (☰) di samping kolom chat
// menampilkan semua perintah. ATURAN TETAP: setiap bot Telegram yang
// dibuat harus mendaftarkan perintahnya — jangan biarkan menu kosong.
export const BOT_COMMANDS = [
  { command: 'status', description: 'Harga, RSI, EMA50 H1, posisi terbuka' },
  { command: 'cek', description: 'Hasil cek market barusan' },
  { command: 'dashboard', description: 'Dasbor lengkap bot' },
  { command: 'akun', description: 'Atur ukuran akun ($1000/$2500/$5000)' },
  { command: 'risk', description: 'Atur risk per trade (0.5%/1%/2%)' },
  { command: 'lot', description: 'Lihat setting akun + contoh lot' },
  { command: 'help', description: 'Daftar perintah' },
];

// Daftarkan daftar perintah ke Telegram (menu ☰). Idempotent —
// Telegram menimpa daftar lama. Return true kalau Telegram menjawab ok.
export async function setBotCommands(env, fetcher = fetch) {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  try {
    const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
    });
    const data = await res.json();
    if (data.ok) return true;
    console.log('setMyCommands ditolak: ' + JSON.stringify(data));
    return false;
  } catch (e) {
    console.log('setMyCommands gagal: ' + e.message);
    return false;
  }
}

// ---------- v6 — Webhook Telegram (balasan dalam hitungan detik) ----------
// URL publik Worker untuk webhook — stabil (workers.dev), bukan rahasia
// (yang rahasia adalah secret_token, disimpan di state, bukan di file).
export const WEBHOOK_URL = 'https://candra-trading-bot.reactioncandraputra.workers.dev/telegram';

// Daftarkan webhook ke Telegram: update (perintah/tombol) didorong
// Telegram ke POST /telegram, bukan diambil lewat getUpdates tiap menit.
// secret_token dibuat sekali (disimpan di state.webhookSecret) dan dicek
// di header x-telegram-bot-api-secret-token tiap POST masuk.
// Return true kalau Telegram menjawab ok. drop_pending_updates: false —
// update yang antre saat webhook didaftarkan tetap dikirim lewat webhook.
export async function setWebhook(env, fetcher = fetch, secret) {
  if (!env.TELEGRAM_BOT_TOKEN || !secret) return false;
  try {
    const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: WEBHOOK_URL,
        secret_token: secret,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false,
      }),
    });
    const data = await res.json();
    if (data.ok) return true;
    console.log('setWebhook ditolak: ' + JSON.stringify(data));
    return false;
  } catch (e) {
    console.log('setWebhook gagal: ' + e.message);
    return false;
  }
}

// Secret acak untuk webhook (dibuat sekali, disimpan di state).
// crypto.randomUUID ada di Workers + Node modern; fallback kalau tidak ada.
export function newWebhookSecret() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `wh-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Kunci tanggal WIB (YYYY-MM-DD) untuk ringkasan "hari ini".
export function wibDateKey(date) {
  const { date: w } = wibParts(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${w.getFullYear()}-${p(w.getMonth() + 1)}-${p(w.getDate())}`;
}

// Baris sesi: dalam sesi / di luar sesi + kapan sesi berikutnya buka.
export function sessionLine(date = new Date()) {
  if (isInSession(date)) return 'DALAM SESI (15:00–03:00 WIB) — tutup 03:00 WIB';
  return 'di luar sesi — buka lagi 15:00 WIB';
}

// v5 — tradeLog: riwayat trade untuk dasbor (max 50 entri terakhir).
// Dibuka saat sinyal dibuat, ditutup saat exit (TP/SL/RSI 50/max hold).
export function logTradeOpen(state, pair, sig, lotInfo) {
  if (!Array.isArray(state.tradeLog)) state.tradeLog = [];
  state.tradeLog.push({
    date: wibDateKey(new Date()),
    time: fmtWIB(new Date()),
    pair: pair.symbol,
    direction: sig.direction,
    entry: sig.entry, sl: sig.sl, tp: sig.tp,
    lot: lotInfo.lot, riskUsd: lotInfo.riskUsd, rewardUsd: lotInfo.rewardUsd,
    exit: null, exitReason: null, pnlUsd: null, rMultiple: null,
  });
  if (state.tradeLog.length > 50) state.tradeLog = state.tradeLog.slice(-50);
}

export function logTradeClose(state, pair, exitPrice, reason) {
  const log = [...(state.tradeLog || [])].reverse().find((t) => t.pair === pair.symbol && t.exit == null);
  if (!log) return;
  log.exit = exitPrice;
  log.exitReason = reason;
  log.pnlUsd = pnlUsd(pair, log.lot, log.entry, exitPrice, log.direction);
  log.rMultiple = log.riskUsd ? log.pnlUsd / log.riskUsd : null;
}

// v5 — pesan /dashboard: semua yang bot tahu, dalam satu pesan.
export function dashboardMessage(state) {
  const lines = ['📊 DASHBOARD — RSI M5 + EMA50 H1'];
  const acc = state.account || { ...DEFAULT_ACCOUNT };
  lines.push('✅ Watcher jalan | cek tiap 1 menit (cron)');
  lines.push(`Sesi: ${sessionLine()}`);
  lines.push(`Akun: $${acc.balance.toLocaleString('en-US')} | Risk/trade: ${acc.riskPct}% (=$${((acc.balance * acc.riskPct) / 100).toFixed(2)})`);
  if (state.snapshotsAt) lines.push(`Data per: ${fmtWIB(new Date(state.snapshotsAt))}`);
  lines.push('');
  for (const pair of PAIRS) {
    const s = state.snapshots?.[pair.symbol];
    const pst = state.pairs?.[pair.symbol];
    const d = pair.decimals;
    if (s && s.lastClose != null) {
      lines.push(`${displayLabel(pair)}: ${fmtPrice(s.lastClose, d)} | RSI ${s.rsi != null ? s.rsi.toFixed(1) : '—'} | EMA50 H1 ${fmtPrice(s.ema50, d)}`);
      if (s.ema50 != null) {
        const diff = s.lastClose - s.ema50;
        const side = diff >= 0 ? 'di atas' : 'di bawah';
        lines.push(`  Harga ${fmtPrice(Math.abs(diff), d)} ${side} EMA50 (filter: hanya ${diff >= 0 ? 'BUY' : 'SELL'})`);
      }
    } else {
      lines.push(`${displayLabel(pair)}: data belum masuk`);
    }
    if (pst?.openPosition) {
      const p = pst.openPosition;
      lines.push(`  🔓 ${p.direction} @ ${fmtPrice(p.entry, d)} | Lot ${p.lot != null ? p.lot.toFixed(2) : '—'} | Risk $${p.riskUsd != null ? p.riskUsd.toFixed(2) : '—'} | Reward $${p.rewardUsd != null ? p.rewardUsd.toFixed(2) : '—'} | SL ${fmtPrice(p.sl, d)} | TP ${fmtPrice(p.tp, d)}${p.barsHeld != null ? ` | ${p.barsHeld} bar` : ''}`);
    } else {
      lines.push('  (tidak ada posisi terbuka)');
    }
    lines.push(`  Sinyal terakhir: ${pst?.lastSignalDirection || '—'}`);
  }
  // Ringkasan hari ini (WIB) dari tradeLog.
  const today = wibDateKey(new Date());
  const todays = (state.tradeLog || []).filter((t) => t.date === today);
  const closedToday = todays.filter((t) => t.exit != null);
  const netUsd = closedToday.reduce((a, t) => a + (t.pnlUsd || 0), 0);
  const netR = closedToday.reduce((a, t) => a + (t.rMultiple || 0), 0);
  lines.push('');
  if (!todays.length) {
    lines.push(`📅 Hari ini (${today.slice(8)}/${today.slice(5, 7)}): belum ada sinyal`);
  } else {
    const sign = netUsd >= 0 ? '+' : '';
    lines.push(`📅 Hari ini (${today.slice(8)}/${today.slice(5, 7)}): ${todays.length} sinyal | ${closedToday.length} selesai, net ${sign}$${netUsd.toFixed(2)} (${sign}${netR.toFixed(2)}R)`);
    for (const t of todays) {
      const tDec = PAIRS.find((p) => p.symbol === t.pair)?.decimals ?? 2;
      const res = t.exit == null ? '🔓 terbuka' : `${t.exitReason} ${t.pnlUsd >= 0 ? '+' : ''}$${t.pnlUsd.toFixed(2)} (${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(2)}R)`;
      lines.push(`  ${t.pair} ${t.direction} @ ${fmtPrice(t.entry, tDec)} — ${res}`);
    }
  }
  if (state.pendingMessages?.length) lines.push(`⚠️ Pesan tertunda (gagal kirim, di-retry otomatis): ${state.pendingMessages.length}`);
  lines.push(`Waktu: ${fmtWIB(new Date())}`);
  lines.push('Perintah: /status /cek /lot /akun /risk /help');
  return lines.join('\n');
}

export async function pollTelegramCommands(env, fetcher, state, runSummary) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 0;
  let data;
  try {
    const offset = state.telegramOffset ? `&offset=${state.telegramOffset}` : '';
    const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getUpdates?timeout=0${offset}`);
    data = await res.json();
  } catch (e) {
    console.log('getUpdates gagal: ' + e.message);
    return 0;
  }
  const updates = Array.isArray(data?.result) ? data.result : [];
  if (!updates.length) return 0;
  let answered = 0;
  // v4 — keyboard tombol inline untuk /akun dan /risk (tap, tidak perlu ketik).
  const akunKeyboard = { inline_keyboard: [[
    { text: '$1000', callback_data: 'akun:1000' },
    { text: '$2500', callback_data: 'akun:2500' },
    { text: '$5000', callback_data: 'akun:5000' },
  ], [{ text: '✏️ Ketik nominal lain…', callback_data: 'akun:custom' }]] };
  const riskKeyboard = { inline_keyboard: [[
    { text: '0.5%', callback_data: 'risk:0.5' },
    { text: '1%', callback_data: 'risk:1' },
    { text: '2%', callback_data: 'risk:2' },
  ]] };
  for (const u of updates) {
    state.telegramOffset = Math.max(state.telegramOffset || 0, (u.update_id || 0) + 1);

    // v4 — tombol inline (callback_query): tidak ada pesan teks baru.
    // Hanya chat id terdaftar yang diproses; callback dari chat lain diabaikan.
    const cq = u.callback_query;
    if (cq) {
      const cqChatId = cq.message?.chat?.id ?? cq.from?.id;
      if (String(cqChatId) !== String(env.TELEGRAM_CHAT_ID)) continue;
      const [kind, val] = String(cq.data || '').split(':');
      await answerCallbackQuery(env, cq.id, undefined, fetcher);
      let reply = null;
      if (kind === 'akun' && ['1000', '2500', '5000'].includes(val)) {
        state.account.balance = Number(val);
        reply = `✅ Akun diatur: $${state.account.balance.toLocaleString('en-US')}. Sinyal berikutnya menghitung lot dari akun ini (risk ${state.account.riskPct}%/trade).\n\n${lotMessage(state)}`;
      } else if (kind === 'risk' && ['0.5', '1', '2'].includes(val)) {
        state.account.riskPct = Number(val);
        reply = `✅ Risk/trade diatur: ${state.account.riskPct}% (=$${((state.account.balance * state.account.riskPct) / 100).toFixed(2)} per trade di akun $${state.account.balance.toLocaleString('en-US')}).\n\n${lotMessage(state)}`;
      } else if (kind === 'akun' && val === 'custom') {
        reply = 'Ketik nominal akunmu: /akun <nominal> — contoh /akun 7500';
      }
      if (reply && (await sendTelegram(env, reply, fetcher))) answered++;
      continue;
    }

    const msg = u.message;
    if (!msg || String(msg.chat?.id) !== String(env.TELEGRAM_CHAT_ID)) continue; // bukan chat Candra
    const text = (msg.text || '').trim();
    if (!text.startsWith('/')) continue;
    const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();
    const arg = text.split(/\s+/)[1];
    let reply = null;
    let replyMarkup = null;
    if (cmd === '/start' || cmd === '/help') reply = helpMessage();
    else if (cmd === '/status') reply = statusMessage(state);
    else if (cmd === '/dashboard') reply = dashboardMessage(state);
    else if (cmd === '/lot') reply = lotMessage(state);
    else if (cmd === '/akun') {
      const v = parseFloat(arg);
      if (isFinite(v) && v > 0) {
        state.account.balance = v;
        reply = `✅ Akun diatur: $${v.toLocaleString('en-US')}. Sinyal berikutnya menghitung lot dari akun ini (risk ${state.account.riskPct}%/trade).`;
      } else {
        // v4: tanpa argumen, tampilkan tombol (tap, tidak perlu ketik).
        reply = '💰 Pilih ukuran akun (tap tombol) — atau ketik /akun <nominal>, contoh /akun 7500:';
        replyMarkup = akunKeyboard;
      }
    } else if (cmd === '/risk') {
      const v = parseFloat(arg);
      if (isFinite(v) && v > 0 && v <= 10) {
        state.account.riskPct = v;
        reply = `✅ Risk/trade diatur: ${v}% (=$${((state.account.balance * v) / 100).toFixed(2)} per trade di akun $${state.account.balance.toLocaleString('en-US')}).`;
      } else {
        // v4: tanpa argumen, tampilkan tombol (tap, tidak perlu ketik).
        reply = '🎯 Pilih risk per trade (tap tombol) — atau ketik /risk <persen>, contoh /risk 1:';
        replyMarkup = riskKeyboard;
      }
    } else if (cmd === '/cek') {
      const s = runSummary || {};
      const lines = ['🔍 CEK BARUSAN'];
      lines.push(`Pesan dikirim: ${s.messagesSent ?? 0} dari ${s.messagesQueued ?? 0} antrean`);
      if (s.at) lines.push(`Run terakhir: ${fmtWIB(new Date(s.at))}`);
      if (s.errors?.length) lines.push('Error: ' + s.errors.join(' | '));
      const open = PAIRS.filter((p) => state.pairs?.[p.symbol]?.openPosition)
        .map((p) => {
          const pos = state.pairs[p.symbol].openPosition;
          return `${displayLabel(p)} ${pos.direction} @ ${fmtPrice(pos.entry, p.decimals)}`;
        });
      lines.push(open.length ? 'Posisi terbuka: ' + open.join(', ') : 'Tidak ada posisi terbuka.');
      lines.push(`Waktu: ${fmtWIB(new Date())}`);
      reply = lines.join('\n');
    }
    if (reply) {
      const ok = replyMarkup
        ? await sendTelegram(env, reply, fetcher, { reply_markup: replyMarkup })
        : await sendTelegram(env, reply, fetcher);
      if (ok) answered++;
    }
  }
  return answered;
}

// ---------- Ukuran lot (v3, standar MT5/cTrader) ----------
// Risk $ per 1 lot untuk jarak SL tertentu (berdasarkan lotBasis pair):
//   gold  (XAUUSD): 1 lot = 100 oz  -> risk$ = lot x 100 x jarakSL($)
//   index (USTEC):  1 lot = $1/poin -> risk$ = lot x jarakSL(poin)
//   forex (USDCHF): 1 lot = 100.000 base, pip 0.0001,
//                   nilai pip/lot = $10 / harga -> risk$ = lot x (10/harga) x SL(pip)
export function riskPerLot(pair, slDistance, price) {
  if (pair.lotBasis === 'gold') return 100 * slDistance;
  if (pair.lotBasis === 'index') return slDistance;
  if (pair.lotBasis === 'forex') return (10 / price) * (slDistance / 0.0001);
  return slDistance;
}

// Hitung lot dari akun + risk%: dibulatkan KE BAWAH ke 0.01 (tidak pernah
// dibulatkan ke atas — lot lebih besar = risk lebih besar dari setting).
// Kalau hasil < 0.01, pakai 0.01 + peringatan (risk aktual melebihi setting).
export function calcLot(pair, slDistance, price, account) {
  const riskUsdTarget = (account.balance * account.riskPct) / 100;
  const perLot = riskPerLot(pair, slDistance, price);
  let lot = Math.floor((riskUsdTarget / perLot) * 100) / 100;
  let minLotWarning = false;
  if (!isFinite(lot) || lot <= 0) { lot = 0.01; minLotWarning = true; }
  else if (lot < 0.01) { lot = 0.01; minLotWarning = true; }
  const riskUsd = lot * perLot;
  const rewardUsd = riskUsd * STRATEGY.tpRr;
  return { lot, riskUsd, rewardUsd, riskUsdTarget, minLotWarning };
}

// $ per 1 lot untuk selisih harga tertentu (untuk hitung hasil exit).
export function pnlPerLot(pair, priceDiff, price) {
  if (pair.lotBasis === 'gold') return 100 * priceDiff;
  if (pair.lotBasis === 'index') return priceDiff;
  if (pair.lotBasis === 'forex') return (100000 * priceDiff) / price;
  return priceDiff;
}

export function pnlUsd(pair, lot, entryPrice, exitPrice, direction) {
  const diff = direction === 'BUY' ? exitPrice - entryPrice : entryPrice - exitPrice;
  return lot * pnlPerLot(pair, diff, exitPrice);
}

export function lotLabel(pair) {
  if (pair.lotBasis === 'gold') return 'MT5/cTrader: 1 lot = 100 oz';
  if (pair.lotBasis === 'index') return 'MT5/cTrader: 1 lot = $1/poin';
  if (pair.lotBasis === 'forex') return 'MT5/cTrader: 1 lot = 100.000';
  return '';
}

// Pesan sinyal v3: TIDAK lagi menampilkan harga SL/TP — yang tampil
// RANGE ATR (jarak SL/TP) + LOT + RISK/REWARD sesuai akun yang diinput.
// Harga SL/TP tetap disimpan di state (untuk cek exit), hanya tidak ditampilkan.
// v4 — BATAS MASUK: pesan menyebut harga sinyal + batas 1x ATR. Kalau harga
// live saat pesan dikirim sudah bergerak >1x ATR dari harga sinyal, pesan
// bilang SKIP (jangan entry / jangan kejar harga). `livePrice` = harga tick
// terbaru saat run ini (null kalau tick gagal — user tetap diberi batasnya
// supaya bisa cek sendiri saat baca).
export function signalMessage(pair, sig, account, livePrice = null) {
  const d = pair.decimals;
  const icon = sig.direction === 'BUY' ? '🟢' : '🔴';
  const filter = sig.direction === 'BUY'
    ? 'harga di atas, filter BUY'
    : 'harga di bawah, filter SELL';
  const slDistance = Math.abs(sig.entry - sig.sl);
  const tpDistance = Math.abs(sig.tp - sig.entry);
  const lotInfo = calcLot(pair, slDistance, sig.entry, account);
  // v4: batas masuk = harga sinyal ± 1x ATR (arah sesuai sinyal).
  const entryLimit = sig.direction === 'BUY' ? sig.entry + sig.atr : sig.entry - sig.atr;
  const lines = [
    `${icon} ${sig.direction} ${displayLabel(pair)}`,
    `Harga: ${fmtPrice(sig.entry, d)}`,
    `RSI M5: ${sig.rsi.toFixed(1)} ${sig.direction === 'BUY' ? 'cross bawah 30' : 'cross atas 70'} (sebelumnya ${sig.prevRsi.toFixed(1)})`,
    `EMA50 H1: ${fmtPrice(sig.ema50h1, d)} — ${filter}`,
    `Range ATR: ${fmtPrice(slDistance, d)} (SL 1x ATR | TP ${fmtPrice(tpDistance, d)} = 1.5x ATR)`,
    `Lot: ${lotInfo.lot.toFixed(2)} (${lotLabel(pair)})`,
    `Risk: $${lotInfo.riskUsd.toFixed(2)} (${((lotInfo.riskUsd / account.balance) * 100).toFixed(2)}%) | Reward: $${lotInfo.rewardUsd.toFixed(2)} | RR 1:1.5`,
    `Akun: $${account.balance.toLocaleString('en-US')} | Risk/trade: ${account.riskPct}%`,
    `Batas masuk: ${fmtPrice(entryLimit, d)} (1x ATR ${fmtPrice(sig.atr, d)} dari harga sinyal ${fmtPrice(sig.entry, d)})`,
  ];
  if (lotInfo.minLotWarning) {
    lines.push(`⚠️ Lot minimal 0.01 — risk aktual $${lotInfo.riskUsd.toFixed(2)} melebihi setting $${lotInfo.riskUsdTarget.toFixed(2)}. Akun terlalu kecil untuk ATR sebesar ini.`);
  }
  if (livePrice != null) {
    const moved = Math.abs(livePrice - sig.entry);
    if (moved > sig.atr) {
      lines.push(`⚠️ SKIP — harga sudah ${fmtPrice(livePrice, d)} (bergerak ${fmtPrice(moved, d)} dari sinyal, > 1x ATR ${fmtPrice(sig.atr, d)}). JANGAN entry, jangan kejar harga. Tunggu sinyal berikutnya.`);
    } else {
      lines.push(`✅ Harga saat kirim ${fmtPrice(livePrice, d)} — masih dalam batas masuk (bergerak ${fmtPrice(moved, d)}, batas 1x ATR ${fmtPrice(sig.atr, d)}).`);
    }
  } else {
    lines.push('Cek harga saat baca: kalau sudah bergerak >1x ATR dari harga sinyal, SKIP — jangan kejar.');
  }
  lines.push('Entry: open bar M5 berikutnya');
  lines.push(`Waktu: ${fmtWIB(sig.closeTime)}`);
  return { text: lines.join('\n'), lotInfo };
}

// ---------- State di KV (satu key, satu objek JSON) ----------
// Kalau binding KV belum ada (misal `wrangler dev` tanpa KV), pakai
// memory dalam isolate sebagai fallback — tidak awet, hanya untuk test.
const memoryStore = new Map();
export function getStore(env) {
  if (env && env.WATCHER_STATE) return env.WATCHER_STATE;
  return {
    async get(k) { return memoryStore.has(k) ? memoryStore.get(k) : null; },
    async put(k, v) { memoryStore.set(k, v); },
  };
}

function newPairState() {
  return { lastClosedM5Time: null, lastSignalDirection: null, openPosition: null };
}

function newState() {
  return {
    version: 6,
    bootSentAt: null,
    pairs: Object.fromEntries(PAIRS.map((p) => [p.symbol, newPairState()])),
    // v2 — anti-hilang: pesan yang gagal terkirim disimpan di sini,
    // di-retry tiap run berikutnya (max 6 jam, max 20 pesan).
    pendingMessages: [],
    // v2 — perintah bot: offset getUpdates + snapshot terakhir (untuk /status).
    telegramOffset: null,
    snapshots: null,
    snapshotsAt: null,
    // v3 — ukuran lot: akun + risk% per trade (diubah via /akun dan /risk).
    account: { ...DEFAULT_ACCOUNT },
    // v4 — throttle tulis KV: candle M5 terakhir saat KV ditulis.
    lastKvWriteM5: null,
    // v5 — dasbor: riwayat trade + flag menu Telegram terdaftar.
    tradeLog: [],
    commandsRegistered: false,
    // v6 — webhook: Telegram mendorong update ke POST /telegram.
    // webhookActive = webhook sudah terdaftar; webhookSecret = secret
    // acak untuk verifikasi header; lastRun = ringkasan run terakhir
    // (dipakai /cek saat perintah datang lewat webhook).
    webhookActive: false,
    webhookSecret: null,
    lastRun: null,
  };
}

export function loadState(raw) {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object' || !s.pairs) return null;
    // Pastikan semua pair ada (kalau config nambah pair belakangan).
    for (const p of PAIRS) if (!s.pairs[p.symbol]) s.pairs[p.symbol] = newPairState();
    // Migrasi v1 -> v2: field baru diberi default.
    if (!Array.isArray(s.pendingMessages)) s.pendingMessages = [];
    if (s.telegramOffset === undefined) s.telegramOffset = null;
    if (s.snapshots === undefined) s.snapshots = null;
    if (s.snapshotsAt === undefined) s.snapshotsAt = null;
    // Migrasi -> v3: setting akun untuk hitung lot.
    if (!s.account || typeof s.account.balance !== 'number' || typeof s.account.riskPct !== 'number') {
      s.account = { ...DEFAULT_ACCOUNT };
    }
    // Migrasi -> v4: watermark tulis KV (throttle).
    if (s.lastKvWriteM5 === undefined) s.lastKvWriteM5 = null;
    // Migrasi -> v5: riwayat trade + flag menu Telegram.
    if (!Array.isArray(s.tradeLog)) s.tradeLog = [];
    if (s.commandsRegistered === undefined) s.commandsRegistered = false;
    // Migrasi -> v6: webhook + ringkasan run terakhir.
    if (s.webhookActive === undefined) s.webhookActive = false;
    if (s.webhookSecret === undefined) s.webhookSecret = null;
    if (s.lastRun === undefined) s.lastRun = null;
    s.version = 6;
    return s;
  } catch {
    return null;
  }
}

// ---------- Satu putaran cek (dipakai cron + /test + unit test) ----------
// `fetcher` bisa di-inject (untuk test); default-nya fetch global Workers.
// `opts.forceBoot` = kirim pesan boot walau KV sudah ada (dipakai /test).
export async function runCheck(env, fetcher = fetch, opts = {}) {
  const store = getStore(env);
  const forceBoot = !!opts.forceBoot;
  let raw = null;
  try { raw = await store.get(STATE_KEY); } catch (e) { console.log('KV read gagal: ' + e.message); }
  let state = loadState(raw);
  const isFirstRun = state === null;
  if (isFirstRun) state = newState();

  const outbox = []; // pesan Telegram yang akan dikirim (berurutan)
  const errors = [];
  let stateChanged = false;
  // v4 — THROTTLE tulis KV: hanya perubahan PENTING yang wajib langsung
  // ditulis (posisi buka/tutup, antrean pending, setting akun, offset
  // perintah, boot pertama). Perubahan biasa (snapshot harga/RSI) hanya
  // ditulis kalau candle M5 baru sudah close sejak tulis terakhir.
  let urgentChange = isFirstRun;
  const snapshots = {}; // harga/RSI/EMA terakhir per pair, untuk pesan boot
  const positionsBefore = JSON.stringify(PAIRS.map((p) => state.pairs[p.symbol]?.openPosition ?? null));
  const pendingSignals = []; // sinyal baru — pesannya disusun SETELAH tick batch (butuh harga live)
  let tickData = null; // harga live terbaru dari tick batch (untuk batas masuk)

  // 1) OHLC per pair — satu pair gagal tidak mematikan pair lain.
  const jobs = PAIRS.map(async (pair) => {
    try {
      const [m5, h1] = await Promise.all([
        fetchOHLC(pair.symbol, '5m', 300, fetcher),
        fetchOHLC(pair.symbol, '1h', 120, fetcher),
      ]);
      if (m5.length < 30 || h1.length < 50) {
        errors.push(`[${displayLabel(pair)}] Data biquote kurang (M5 ${m5.length}, H1 ${h1.length}) — dilewati run ini.`);
        return;
      }
      const closes = m5.map((b) => b.close);
      const rsiArr = calcRSI(closes, STRATEGY.rsiPeriod);
      const atrArr = calcATR(m5, STRATEGY.atrPeriod);
      const h1EmaArr = calcEMA(h1.map((b) => b.close), STRATEGY.emaPeriod);
      snapshots[pair.symbol] = {
        lastClose: m5[m5.length - 1].close,
        rsi: rsiArr[rsiArr.length - 1],
        ema50: ema50AtTime(h1, h1EmaArr, m5[m5.length - 1].time),
        atr: atrArr[atrArr.length - 1], // v3: untuk contoh lot di /lot
      };

      const pst = state.pairs[pair.symbol];
      const closed = m5.filter((b) => !b.isOpen);
      if (!closed.length) return;
      const latest = closed[closed.length - 1];
      if (pst.lastClosedM5Time === latest.time) return; // sudah dievaluasi di run sebelumnya
      // Evaluasi SEMUA candle close yang terlewat (misal cron sempat telat),
      // tapi hanya kirim sinyal untuk candle terbaru — yang lama hanya untuk update state.
      const newClosed = closed.filter((b) => pst.lastClosedM5Time == null || b.time > pst.lastClosedM5Time);
      pst.lastClosedM5Time = latest.time;
      stateChanged = true;
      const d = pair.decimals;

      for (const candle of newClosed) {
        const idx = m5.findIndex((b) => b.time === candle.time);
        if (idx < 1) continue;
        const prevRsi = rsiArr[idx - 1];
        const currRsi = rsiArr[idx];
        const atr = atrArr[idx];
        const ema50 = ema50AtTime(h1, h1EmaArr, candle.time);
        const closeTime = new Date(candle.time * 1000 + 5 * 60 * 1000);

        // 1a) Cek exit posisi terbuka dulu (RSI cross 50 / max hold 48 bar)
        if (pst.openPosition) {
          pst.openPosition.barsHeld = (pst.openPosition.barsHeld || 0) + 1;
          const pos = pst.openPosition;
          // v3: hasil exit dalam $ sesuai lot yang dihitung saat sinyal.
          const exitPnl = (pos.lot != null)
            ? pnlUsd(pair, pos.lot, pos.entry, candle.close, pos.direction)
            : null;
          const pnlLine = exitPnl != null
            ? `Lot ${pos.lot.toFixed(2)} → ${exitPnl >= 0 ? '+' : ''}$${exitPnl.toFixed(2)} (jika entry sesuai sinyal)`
            : null;
          if (isRsiExit(pos, prevRsi, currRsi)) {
            const lines = [
              `🔔 EXIT ${pos.direction} ${displayLabel(pair)} — RSI cross 50`,
              `Harga close: ${fmtPrice(candle.close, d)}`,
              `Entry: ${fmtPrice(pos.entry, d)}`,
            ];
            if (pnlLine) lines.push(pnlLine);
            lines.push(`Waktu: ${fmtWIB(closeTime)}`);
            outbox.push(lines.join('\n'));
            logTradeClose(state, pair, candle.close, 'RSI 50');
            pst.openPosition = null;
            pst.lastSignalDirection = null;
          } else if (pos.barsHeld >= STRATEGY.maxHoldBars) {
            const lines = [
              `🔔 EXIT ${pos.direction} ${displayLabel(pair)} — max hold 48 bar M5`,
              `Harga close: ${fmtPrice(candle.close, d)}`,
              `Entry: ${fmtPrice(pos.entry, d)}`,
            ];
            if (pnlLine) lines.push(pnlLine);
            lines.push(`Waktu: ${fmtWIB(closeTime)}`);
            outbox.push(lines.join('\n'));
            logTradeClose(state, pair, candle.close, 'Max hold 48 bar');
            pst.openPosition = null;
            pst.lastSignalDirection = null;
          }
        }

        // 1b) Evaluasi sinyal baru — hanya untuk candle terbaru, dan hanya
        //     kalau tidak ada posisi terbuka di pair ini.
        const isLatest = candle.time === latest.time;
        if (!isLatest || pst.openPosition) continue;
        const sig = evaluateSignal({ candle, prevRsi, currRsi, ema50h1: ema50, atr, closeTime, decimals: d });
        if (sig.reason) {
          console.log(`[${displayLabel(pair)}] M5 close ${fmtWIB(closeTime)}: ${sig.reason}`);
          continue;
        }
        if (sig.direction === pst.lastSignalDirection) {
          console.log(`[${displayLabel(pair)}] Sinyal ${sig.direction} dilewati: arah sama dengan sinyal sebelumnya (anti-spam).`);
          continue;
        }
        // v3: hitung lot dari akun + risk% — disimpan di posisi untuk
        // laporan hasil exit nanti (SL/TP tetap disimpan, hanya tidak ditampilkan).
        const lotInfo = calcLot(pair, Math.abs(sig.entry - sig.sl), sig.entry, state.account);
        pst.openPosition = {
          direction: sig.direction, entry: sig.entry, sl: sig.sl, tp: sig.tp,
          lot: lotInfo.lot, riskUsd: lotInfo.riskUsd, rewardUsd: lotInfo.rewardUsd,
          openedAt: closeTime.toISOString(), barsHeld: 0,
        };
        pst.lastSignalDirection = sig.direction;
        logTradeOpen(state, pair, sig, lotInfo);
        pendingSignals.push({ pair, sig });
      }
    } catch (e) {
      errors.push(`[${displayLabel(pair)}] Gagal ambil OHLC biquote: ${e.message} — pakai state lama, tidak ada data palsu.`);
    }
  });
  await Promise.all(jobs);

  // v2: simpan snapshot terakhir ke state (untuk /status) — hanya kalau
  // berubah, supaya KV tidak ditulis tiap run tanpa alasan.
  if (Object.keys(snapshots).length && JSON.stringify(snapshots) !== JSON.stringify(state.snapshots)) {
    state.snapshots = snapshots;
    state.snapshotsAt = new Date().toISOString();
    stateChanged = true;
  }

  // 2) Live tick (SATU request batch): cek TP/SL posisi terbuka.
  //    Ini sampling tiap 1 menit, BUKAN pantau tiap detik seperti VPS —
  //    lihat batasan di header file ini.
  try {
    const q = PAIRS.map((p) => `symbols=${p.symbol}`).join('&');
    const data = await fetchJSON(`${BIQUOTE}/latest?${q}`, fetcher);
    tickData = data;
    for (const pair of PAIRS) {
      const pst = state.pairs[pair.symbol];
      if (!pst || !pst.openPosition) continue;
      const t = data[pair.symbol];
      if (!t || !t.mid) continue;
      const p = pst.openPosition;
      const price = t.mid;
      const d = pair.decimals;
      const hitTP = p.direction === 'BUY' ? price >= p.tp : price <= p.tp;
      const hitSL = p.direction === 'BUY' ? price <= p.sl : price >= p.sl;
      if (hitTP || hitSL) {
        const hasil = hitTP ? 'TP KENA ✅' : 'SL KENA ❌';
        // v3: hasil dalam $ sesuai lot sinyal (bukan harga SL/TP).
        const hitPnl = (p.lot != null) ? pnlUsd(pair, p.lot, p.entry, price, p.direction) : null;
        const lines = [
          `${hitTP ? '✅' : '❌'} ${hasil} — ${p.direction} ${displayLabel(pair)}`,
          `Harga: ${fmtPrice(price, d)}`,
          `Entry: ${fmtPrice(p.entry, d)}`,
        ];
        if (hitPnl != null) lines.push(`Lot ${p.lot.toFixed(2)} → ${hitPnl >= 0 ? '+' : ''}$${hitPnl.toFixed(2)} (jika entry sesuai sinyal)`);
        lines.push(`Waktu: ${fmtWIB(new Date())}`);
        outbox.push(lines.join('\n'));
        logTradeClose(state, pair, price, hitTP ? 'TP' : 'SL');
        pst.openPosition = null;
        pst.lastSignalDirection = null;
        stateChanged = true;
      }
    }
  } catch (e) {
    errors.push(`Gagal ambil tick batch biquote: ${e.message}`);
  }

  // v4 — susun pesan sinyal SETELAH tick batch, supaya pesan bisa
  // menyebut harga live + batas masuk (SKIP kalau sudah bergerak >1x ATR).
  // Posisi sudah tercatat di state sejak langkah 1; yang ditunda hanya teksnya.
  for (const { pair, sig } of pendingSignals) {
    const livePrice = tickData?.[pair.symbol]?.mid ?? null;
    outbox.push(signalMessage(pair, sig, state.account, livePrice).text);
  }
  // Posisi buka/tutup di langkah 1–2 = perubahan penting (wajib tulis KV).
  if (JSON.stringify(PAIRS.map((p) => state.pairs[p.symbol]?.openPosition ?? null)) !== positionsBefore) {
    urgentChange = true;
  }

  // 3) Pesan boot/test — SATU pesan berisi semua pair. Dikirim saat
  //    Worker pertama kali jalan (KV masih kosong) atau via /test.
  if (isFirstRun || forceBoot) {
    const lines = ['✅ Watcher jalan (Cloudflare Workers) — RSI M5 + EMA50 H1'];
    for (const pair of PAIRS) {
      const s = snapshots[pair.symbol];
      lines.push(s
        ? `${displayLabel(pair)}: ${fmtPrice(s.lastClose, pair.decimals)} | RSI ${s.rsi != null ? s.rsi.toFixed(1) : '—'} | EMA50 H1 ${fmtPrice(s.ema50, pair.decimals)}`
        : `${displayLabel(pair)}: data belum masuk`);
    }
    lines.push(`Sesi: ${isInSession(new Date()) ? 'DALAM SESI (15:00–03:00 WIB)' : 'di luar sesi (15:00–03:00 WIB)'}`);
    // v3: setting akun untuk hitung lot.
    lines.push(`Akun: $${state.account.balance.toLocaleString('en-US')} | Risk/trade: ${state.account.riskPct}% (atur: /akun 2500, /risk 1)`);
    // v2: sebutkan posisi yang sedang terbuka (misal sinyal 19:10 yang
    // notifnya sempat hilang — biar Candra tahu bot melihat posisi itu).
    for (const pair of PAIRS) {
      const pos = state.pairs[pair.symbol]?.openPosition;
      if (pos) {
        lines.push(`🔓 Posisi terbuka ${displayLabel(pair)} ${pos.direction}: entry ${fmtPrice(pos.entry, pair.decimals)} | SL ${fmtPrice(pos.sl, pair.decimals)} | TP ${fmtPrice(pos.tp, pair.decimals)}`);
      }
    }
    lines.push(`Waktu: ${fmtWIB(new Date())}`);
    lines.push('Sinyal hanya dikirim saat candle M5 close + lolos filter EMA50 H1.');
    lines.push('Perintah: /status /cek /help');
    outbox.unshift(lines.join('\n'));
    state.bootSentAt = new Date().toISOString();
    stateChanged = true;
    urgentChange = true; // boot pertama wajib tersimpan
  }

  // 4) Kirim semua pesan Telegram (berurutan, supaya boot datang duluan).
  //    v2 — ANTI-HILANG: antrean pending dari run sebelumnya dikirim
  //    DULUAN; pesan yang tetap gagal (setelah retry 3x di sendTelegram)
  //    masuk antrean lagi, bukan dibuang. Antrean kedaluwarsa 6 jam, max 20.
  const nowMs = Date.now();
  const SIX_HOURS_MS = 6 * 3600 * 1000;
  const freshPending = (state.pendingMessages || []).filter(
    (m) => nowMs - new Date(m.firstQueuedAt).getTime() < SIX_HOURS_MS,
  );
  if (freshPending.length !== (state.pendingMessages || []).length) { stateChanged = true; urgentChange = true; }
  const queue = [...freshPending.map((m) => m.text), ...outbox];
  const failedTexts = [];
  let sent = 0;
  for (const text of queue) {
    if (await sendTelegram(env, text, fetcher)) sent++;
    else failedTexts.push(text);
  }
  const newPending = failedTexts
    .map((text) => freshPending.find((m) => m.text === text) || { text, firstQueuedAt: new Date().toISOString() })
    .slice(-20);
  if (JSON.stringify(newPending) !== JSON.stringify(state.pendingMessages)) {
    state.pendingMessages = newPending;
    stateChanged = true;
    urgentChange = true; // antrean gagal kirim wajib tersimpan (anti-hilang)
  }

  // 4b) v2: jawab perintah bot (/status, /cek, /help) — polling getUpdates.
  //     Dijalankan SETELAH cek market, supaya /cek melaporkan hasil run ini.
  //     v6: kalau webhook sudah aktif, polling DILEWATI (perintah datang
  //     via POST /telegram); getUpdates akan dijawab 409 oleh Telegram.
  const runSummary = { messagesQueued: queue.length, messagesSent: sent, errors, at: new Date().toISOString() };
  state.lastRun = runSummary; // ikut tersimpan saat KV ditulis berikutnya
  const offsetBefore = state.telegramOffset;
  const accountBefore = JSON.stringify(state.account);
  try {
    if (!state.webhookActive) {
      await pollTelegramCommands(env, fetcher, state, runSummary);
    }
  } catch (e) {
    errors.push('Poll perintah Telegram gagal: ' + e.message);
  }
  if (state.telegramOffset !== offsetBefore || JSON.stringify(state.account) !== accountBefore) {
    stateChanged = true;
    urgentChange = true; // perintah masuk / setting akun berubah — simpan segera
  }

  // v5 — tombol menu Telegram: daftarkan perintah sekali (flag di state).
  // Kalau gagal (misal Telegram error), dicoba lagi run berikutnya.
  if (!state.commandsRegistered) {
    if (await setBotCommands(env, fetcher)) {
      state.commandsRegistered = true;
      stateChanged = true;
      urgentChange = true;
    } else {
      console.log('setMyCommands gagal — dicoba lagi run berikutnya');
    }
  }

  // v6 — webhook: daftarkan sekali, lalu perintah datang via POST /telegram
  // (balasan dalam hitungan detik). Secret dibuat sekali, disimpan di state.
  // Kalau gagal, dicoba lagi run berikutnya (seperti setMyCommands).
  if (!state.webhookActive) {
    if (!state.webhookSecret) {
      state.webhookSecret = newWebhookSecret();
      stateChanged = true;
      urgentChange = true;
    }
    if (await setWebhook(env, fetcher, state.webhookSecret)) {
      state.webhookActive = true;
      stateChanged = true;
      urgentChange = true;
    } else {
      console.log('setWebhook gagal — dicoba lagi run berikutnya');
    }
  }

  // 5) Simpan state ke KV — v4 THROTTLE: dengan cron 1 menit, tulis
  //    HANYA kalau ada perubahan penting (urgentChange) ATAU candle M5
  //    baru sudah close sejak tulis terakhir (paling cepat 1x per
  //    candle = ~288 writes/hari). Snapshot harga/RSI yang berubah
  //    tiap menit TANPA candle baru TIDAK memicu tulis — /status tetap
  //    pakai snapshot terbaru dari run ini (in-memory), KV menyusul
  //    saat candle berikutnya close.
  const latestClosedM5 = Math.max(0, ...PAIRS.map((p) => state.pairs[p.symbol]?.lastClosedM5Time || 0));
  const candleAdvanced = latestClosedM5 > 0 && latestClosedM5 !== state.lastKvWriteM5;
  if (stateChanged && (urgentChange || candleAdvanced)) {
    if (latestClosedM5 > 0) state.lastKvWriteM5 = latestClosedM5;
    try { await store.put(STATE_KEY, JSON.stringify(state)); }
    catch (e) { errors.push('KV write gagal: ' + e.message); }
  }

  return {
    ok: errors.length === 0,
    messagesQueued: queue.length,
    messagesSent: sent,
    pendingMessages: state.pendingMessages.length,
    stateChanged,
    isFirstRun,
    errors,
    pairs: Object.fromEntries(PAIRS.map((p) => [p.symbol, state.pairs[p.symbol]])),
  };
}

// ---------- Entry points Workers ----------
export default {
  // GET /        -> status + state terakhir dari KV (tanpa kirim Telegram)
  // GET /test    -> jalankan 1 putaran cek + kirim pesan boot (untuk test manual)
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // POST /telegram — webhook Telegram (v6): satu update didorong ke sini.
    // Verifikasi secret_token di header; update diproses lewat jalur
    // perintah yang SAMA dengan polling (pollTelegramCommands) via fetcher
    // palsu yang mengembalikan update ini sebagai hasil getUpdates — jadi
    // logika perintah tidak diduplikasi. Perintah yang sama bisa sampai
    // 2x kalau Telegram retry (hanya bila balasan lambat) — perintah
    // bersifat idempotent (/akun set nilai yang sama, /status hanya
    // kirim 2 balasan). Perubahan setting akun disimpan ke KV; perintah
    // lain tidak memicu tulis KV.
    if (url.pathname === '/telegram') {
      if (request.method !== 'POST') {
        return Response.json({ error: 'webhook Telegram hanya menerima POST' }, { status: 405 });
      }
      let state = null;
      try {
        const raw = await getStore(env).get(STATE_KEY);
        state = loadState(raw);
      } catch (e) {
        console.log('KV read gagal: ' + e.message);
      }
      if (!state || !state.webhookSecret) {
        return Response.json({ error: 'webhook belum disiapkan (tunggu cron pertama setelah deploy)' }, { status: 503 });
      }
      const secretHeader = request.headers.get('x-telegram-bot-api-secret-token');
      if (secretHeader !== state.webhookSecret) {
        return Response.json({ error: 'secret tidak cocok' }, { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return Response.json({ error: 'body bukan JSON' }, { status: 400 });
      }
      const accountBefore = JSON.stringify(state.account);
      const webhookFetcher = async (u, opts) => {
        if (String(u).includes('/getUpdates')) {
          return { ok: true, json: async () => ({ ok: true, result: [update] }) };
        }
        return fetch(u, opts);
      };
      const answered = await pollTelegramCommands(env, webhookFetcher, state, state.lastRun || { messagesQueued: 0, messagesSent: 0, errors: [] });
      if (JSON.stringify(state.account) !== accountBefore) {
        try { await getStore(env).put(STATE_KEY, JSON.stringify(state)); }
        catch (e) { console.log('KV write gagal: ' + e.message); }
      }
      return Response.json({ ok: true, answered });
    }
    if (url.pathname !== '/' && url.pathname !== '/test') {
      return Response.json({ error: 'route tidak dikenal — pakai / atau /test' }, { status: 404 });
    }
    if (url.pathname === '/test') {
      const result = await runCheck(env, fetch, { forceBoot: true });
      return Response.json({ test: true, ...result });
    }
    let state = null;
    try {
      const raw = await getStore(env).get(STATE_KEY);
      state = raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.log('KV read gagal: ' + e.message);
    }
    return Response.json({
      ok: true,
      worker: 'candra-trading-bot',
      mode: 'cloudflare-workers — TELEGRAM ONLY (bot sinyal, tanpa APK)',
      cron: '* * * * *',
      strategy: 'RSI14 M5 + EMA50 H1, sesi 15:00-03:00 WIB',
      telegramCommands: '/status /cek /dashboard /help /akun /risk /lot — /akun & /risk bisa pakai tombol inline' + (state?.webhookActive ? ' (webhook aktif — balasan detik)' : ' (polling getUpdates tiap cron run)'),
      webhookActive: !!state?.webhookActive,
      note: 'Sinyal via cron tiap 1 menit. Perintah via webhook (balasan detik) setelah aktif. Buka /test untuk 1x cek manual + pesan boot.',
      state,
    });
  },

  // Cron trigger tiap 1 menit (lihat [triggers] di wrangler.toml).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env).catch((e) => console.log('scheduled error: ' + e.message)));
  },
};
