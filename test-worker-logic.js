/**
 * Test logika Worker — JALANKAN: node test-worker-logic.js
 * (atau: npm test, dari folder cloudflare-worker/)
 * Tidak butuh internet / token Telegram / akun Cloudflare.
 * Semua data sintetis + mock KV + mock fetch.
 *
 * Yang diuji (bagian 1–8 = sama dengan watcher/test-logic.js):
 *  1. RSI turun terus -> RSI rendah (<30); RSI naik terus -> RSI tinggi (>70)
 *  2. BUY terdeteksi saat RSI cross down 30 DAN harga di atas EMA50 H1
 *  3. SELL terdeteksi saat RSI cross up 70 DAN harga di bawah EMA50 H1
 *  4. BUY dibatalkan kalau harga di bawah EMA50; SELL dibatalkan kalau di atas EMA50
 *  5. Tidak ada sinyal di luar sesi 15:00–03:00 WIB
 *  6. SL = 1x ATR, TP = RR 1.5 — angka dicek persis
 *  7. Exit RSI cross 50: BUY exit saat RSI naik menembus 50, SELL sebaliknya
 *  8. Multi-pair: USDCHF (desimal 5, ATR kecil) & USTEC/US100 (harga besar)
 *  9. Modular: indicators.js + config.js (ES module, sama dengan watcher)
 *
 * Bagian 9 — KHUSUS WORKERS (tidak ada di watcher VPS):
 *  9. runCheck end-to-end dengan mock KV + mock biquote/Telegram:
 *      sinyal BUY dikirim 1x, run kedua dengan data sama TIDAK kirim
 *      dobel, exit RSI cross 50 menutup posisi, KV write hanya saat
 *      state berubah (3 run = 2 writes).
 *  10. GET / (fetch handler) mengembalikan status + state dari KV.
 *  11. v4 — repo baru TANPA proxy: worker.js tidak berisi
 *      proxyBiquote, dan GET /api/* dijawab 404 (bukan proxy).
 *  14. v4 — cron 1 menit di wrangler.toml, batas masuk di pesan
 *      sinyal, tombol inline /akun & /risk (callback_query), dan
 *      throttle tulis KV (max 1x per candle M5 baru).
 *  15. v5 — /dashboard (pesan dasbor + tradeLog harian) + tombol menu
 *      Telegram (setMyCommands, BOT_COMMANDS, flag commandsRegistered).
 *  16. v6 — webhook Telegram (balasan detik): setWebhook (URL + secret),
 *      POST /telegram (verifikasi secret, /dashboard + /akun + /cek +
 *      tombol inline), polling getUpdates dilewati setelah webhook aktif,
 *      state version 6 + lastRun.
 */
import fs from 'node:fs';
import { calcRSI, calcEMA, calcATR, calcZScore, customTemplate, INDICATORS } from './src/indicators.js';
import { PAIRS, STRATEGY } from './src/config.js';
import workerDefault, {
  evaluateSignal, isRsiExit, isInSession, fmtPrice, displayLabel, runCheck,
  calcLot, pnlUsd, riskPerLot, signalMessage, pollTelegramCommands, answerCallbackQuery,
  dashboardMessage, setBotCommands, BOT_COMMANDS, logTradeOpen, logTradeClose,
  helpMessage, wibDateKey, sessionLine,
  setWebhook, WEBHOOK_URL, newWebhookSecret,
} from './src/worker.js';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ PASS — ${name}`); }
  else { failed++; console.log(`  ❌ FAIL — ${name} ${detail}`); }
}
// Waktu WIB: buat Date dari jam WIB dengan menggeser ke UTC (WIB = UTC+7)
function wibDate(hour, minute = 0) {
  return new Date(Date.UTC(2026, 10, 30, hour - 7, minute, 0));
}

console.log('== 1. RSI & EMA & ATR dasar ==');
{
  const down = Array.from({ length: 30 }, (_, i) => 3700 - i * 2);
  const rsiDown = calcRSI(down, 14);
  check('RSI harga turun terus < 30', rsiDown[29] < 30, `(dapat ${rsiDown[29]})`);
  const up = Array.from({ length: 30 }, (_, i) => 3600 + i * 2);
  const rsiUp = calcRSI(up, 14);
  check('RSI harga naik terus > 70', rsiUp[29] > 70, `(dapat ${rsiUp[29]})`);
  check('RSI bar awal null (belum cukup data)', rsiDown[13] === null);
  const flat = Array(60).fill(100);
  const ema = calcEMA(flat, 50);
  check('EMA50 harga datar = 100', ema[59] === 100, `(dapat ${ema[59]})`);
  check('EMA50 bar awal null', ema[48] === null);
  const bars = Array.from({ length: 30 }, (_, i) => ({ open: 100, high: 105, low: 95, close: 100 + (i % 2 ? 1 : -1) }));
  const atr = calcATR(bars, 14);
  check('ATR range 10 terus = 10', Math.abs(atr[29] - 10) < 0.001, `(dapat ${atr[29]})`);
}

console.log('== 2. Sesi WIB ==');
check('16:00 WIB dalam sesi', isInSession(wibDate(16)) === true);
check('02:00 WIB dalam sesi', isInSession(wibDate(2)) === true);
check('10:00 WIB di luar sesi', isInSession(wibDate(10)) === false);
check('04:00 WIB di luar sesi', isInSession(wibDate(4)) === false);
check('14:59 WIB di luar sesi', isInSession(wibDate(14, 59)) === false);
check('15:00 WIB dalam sesi', isInSession(wibDate(15, 0)) === true);
check('03:00 WIB di luar sesi (sesi berakhir 03:00)', isInSession(wibDate(3, 0)) === false);

console.log('== 3. Sinyal BUY / SELL ==');
const closeTime = wibDate(20, 5); // 20:05 WIB, dalam sesi
{
  const buy = evaluateSignal({
    candle: { close: 3660 }, prevRsi: 32, currRsi: 28,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('BUY: RSI 32→28 cross bawah 30, harga di atas EMA50', buy.direction === 'BUY', JSON.stringify(buy));
  check('BUY: entry = close candle (3660)', buy.entry === 3660);
  check('BUY: SL = entry - 1x ATR = 3656', buy.sl === 3656, `(dapat ${buy.sl})`);
  check('BUY: TP = entry + 1.5x ATR = 3666', buy.tp === 3666, `(dapat ${buy.tp})`);

  const sell = evaluateSignal({
    candle: { close: 3640 }, prevRsi: 68, currRsi: 72,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('SELL: RSI 68→72 cross atas 70, harga di bawah EMA50', sell.direction === 'SELL', JSON.stringify(sell));
  check('SELL: SL = entry + ATR = 3644', sell.sl === 3644, `(dapat ${sell.sl})`);
  check('SELL: TP = entry - 1.5x ATR = 3634', sell.tp === 3634, `(dapat ${sell.tp})`);
}

console.log('== 4. Filter EMA50 membatalkan sinyal ==');
{
  const buyBlocked = evaluateSignal({
    candle: { close: 3640 }, prevRsi: 32, currRsi: 28,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('BUY dibatalkan saat harga di bawah EMA50', !buyBlocked.direction && /dibatalkan/.test(buyBlocked.reason), JSON.stringify(buyBlocked));
  const sellBlocked = evaluateSignal({
    candle: { close: 3660 }, prevRsi: 68, currRsi: 72,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('SELL dibatalkan saat harga di atas EMA50', !sellBlocked.direction && /dibatalkan/.test(sellBlocked.reason), JSON.stringify(sellBlocked));
}

console.log('== 5. Tidak ada sinyal di luar sesi / tanpa cross ==');
{
  const out = evaluateSignal({
    candle: { close: 3660 }, prevRsi: 32, currRsi: 28,
    ema50h1: 3650, atr: 4, closeTime: wibDate(10, 5),
  });
  check('Tidak ada sinyal jam 10:05 WIB (di luar sesi)', !out.direction, JSON.stringify(out));
  const noCross = evaluateSignal({
    candle: { close: 3660 }, prevRsi: 45, currRsi: 44,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('Tidak ada sinyal kalau RSI tidak cross 30/70', !noCross.direction, JSON.stringify(noCross));
  const exact = evaluateSignal({
    candle: { close: 3660 }, prevRsi: 31, currRsi: 30,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('RSI tepat 30 (tidak < 30) bukan cross', !exact.direction, JSON.stringify(exact));
}

console.log('== 6. Exit RSI cross 50 ==');
check('BUY exit saat RSI 48→52 (cross up 50)', isRsiExit({ direction: 'BUY' }, 48, 52) === true);
check('BUY TIDAK exit saat RSI 48→49', isRsiExit({ direction: 'BUY' }, 48, 49) === false);
check('SELL exit saat RSI 52→48 (cross down 50)', isRsiExit({ direction: 'SELL' }, 52, 48) === true);
check('SELL TIDAK exit saat RSI 52→51', isRsiExit({ direction: 'SELL' }, 52, 51) === false);

console.log('== 7. Multi-pair: USDCHF (desimal 5, ATR kecil) & USTEC/US100 (harga besar) ==');
{
  check('PAIRS berisi 3 pair', PAIRS.length === 3 && PAIRS[0].symbol === 'XAUUSD' && PAIRS[1].symbol === 'USTEC' && PAIRS[2].symbol === 'USDCHF', JSON.stringify(PAIRS));
  check('Label US100 pakai kode USTEC', PAIRS[1].label === 'US100' && PAIRS[1].symbol === 'USTEC');
  check('Pesan Telegram USTEC ditulis "US100 (USTEC)"', displayLabel(PAIRS[1]) === 'US100 (USTEC)');
  check('Desimal: XAUUSD 2, US100 2, USDCHF 5', PAIRS[0].decimals === 2 && PAIRS[1].decimals === 2 && PAIRS[2].decimals === 5);
  check('fmtPrice USDCHF 5 desimal', fmtPrice(0.839155, 5) === '0.83916' || fmtPrice(0.839155, 5) === '0.83915', `(dapat ${fmtPrice(0.839155, 5)})`);
  check('fmtPrice USTEC 2 desimal', fmtPrice(26985.85, 2) === '26985.85');
  check('fmtPrice null jadi —', fmtPrice(null, 5) === '—');

  const chf = evaluateSignal({
    candle: { close: 0.83920 }, prevRsi: 32, currRsi: 28,
    ema50h1: 0.83800, atr: 0.00012, closeTime, decimals: 5,
  });
  check('USDCHF BUY terdeteksi', chf.direction === 'BUY', JSON.stringify(chf));
  check('USDCHF SL = entry - ATR = 0.83908', Math.abs(chf.sl - 0.83908) < 1e-9, `(dapat ${chf.sl})`);
  check('USDCHF TP = entry + 1.5 ATR = 0.83938', Math.abs(chf.tp - 0.83938) < 1e-9, `(dapat ${chf.tp})`);
  check('USDCHF SL/TP tidak tertukar / tidak 0', chf.sl > 0 && chf.tp > chf.entry && chf.sl < chf.entry);

  const ustec = evaluateSignal({
    candle: { close: 26980 }, prevRsi: 68, currRsi: 72,
    ema50h1: 27050, atr: 15, closeTime, decimals: 2,
  });
  check('USTEC SELL terdeteksi', ustec.direction === 'SELL', JSON.stringify(ustec));
  check('USTEC SL = 26980 + 15 = 26995', ustec.sl === 26995, `(dapat ${ustec.sl})`);
  check('USTEC TP = 26980 - 22.5 = 26957.5', ustec.tp === 26957.5, `(dapat ${ustec.tp})`);

  const chfCloses = Array.from({ length: 30 }, (_, i) => 0.84000 - i * 0.0001);
  const rsiChf = calcRSI(chfCloses, 14);
  check('RSI USDCHF turun terus < 30 (skala kecil tidak merusak RSI)', rsiChf[29] < 30, `(dapat ${rsiChf[29]})`);
  const chfBars = Array.from({ length: 30 }, (_, i) => ({ open: 0.839, high: 0.8391, low: 0.8389, close: 0.839 + (i % 2 ? 0.00005 : -0.00005) }));
  const atrChf = calcATR(chfBars, 14);
  check('ATR USDCHF ~0.0002 (bukan 0 / bukan NaN)', atrChf[29] > 0 && atrChf[29] < 0.001, `(dapat ${atrChf[29]})`);
  const ustecCloses = Array.from({ length: 30 }, (_, i) => 27000 + i * 10);
  const rsiUstec = calcRSI(ustecCloses, 14);
  check('RSI USTEC naik terus > 70 (skala besar tidak merusak RSI)', rsiUstec[29] > 70, `(dapat ${rsiUstec[29]})`);
}

console.log('== 8. Modular: indicators.js + config.js ==');
{
  check('STRATEGY: RSI 30/70, exit 50, RR 1.5, max hold 48', STRATEGY.rsiBuyBelow === 30 && STRATEGY.rsiSellAbove === 70 && STRATEGY.rsiExit === 50 && STRATEGY.tpRr === 1.5 && STRATEGY.maxHoldBars === 48);
  check('Sesi config 15:00–03:00', STRATEGY.sessionStartHour === 15 && STRATEGY.sessionEndHour === 3);
  check('INDICATORS registry berisi rsi/ema/atr/zscore', ['rsi', 'ema', 'atr', 'zscore'].every((k) => k in INDICATORS));
  const zUp = calcZScore(Array.from({ length: 30 }, (_, i) => 100 + i), 20);
  check('Z-Score naik terus positif', zUp[29] > 0, `(dapat ${zUp[29]})`);
  const zFlat = calcZScore(Array(30).fill(100), 20);
  check('Z-Score harga datar = 0 (tidak NaN)', zFlat[29] === 0, `(dapat ${zFlat[29]})`);
  check('customTemplate return null semua', customTemplate([1, 2, 3]).every((v) => v === null));
  check('Tiap pair punya indikator rsi+ema+atr di config', PAIRS.every((p) => ['rsi', 'ema', 'atr'].every((n) => p.indicators.some((i) => i.name === n))));
}

// ---------- Bagian 9–10: integrasi Workers (mock KV + mock fetch) ----------
console.log('== 9. runCheck end-to-end (mock KV + mock biquote/Telegram) ==');

// Bangun bar M5/H1 sintetis dari array close. Bar terakhir XAUUSD jatuh
// besar (3662 -> 3600) supaya RSI cross bawah 30 tepat di candle terakhir.
function makeBars(closes, startSec, stepSec, range) {
  return closes.map((close, i) => {
    const prev = i === 0 ? close : closes[i - 1];
    return {
      openTime: new Date((startSec + i * stepSec) * 1000).toISOString(),
      open: prev, high: Math.max(prev, close) + range, low: Math.min(prev, close) - range,
      close, tickVolume: 10, isOpen: false,
    };
  });
}
const M5_LAST_OPEN_UTC = Date.UTC(2026, 10, 30, 13, 0, 0) / 1000; // 20:00 WIB
const xauCloses = [...Array.from({ length: 80 }, (_, i) => (i % 2 === 0 ? 3660 : 3662)), 3600];
const xauM5 = makeBars(xauCloses, M5_LAST_OPEN_UTC - 80 * 300, 300, 0.5);
const xauH1 = makeBars(Array(120).fill(3500), M5_LAST_OPEN_UTC - 119 * 3600, 3600, 1);
const ustecM5 = makeBars(Array.from({ length: 81 }, (_, i) => (i % 2 === 0 ? 26980 : 26982)), M5_LAST_OPEN_UTC - 80 * 300, 300, 1);
const ustecH1 = makeBars(Array(120).fill(26000), M5_LAST_OPEN_UTC - 119 * 3600, 3600, 5);
const chfM5 = makeBars(Array.from({ length: 81 }, (_, i) => (i % 2 === 0 ? 0.8392 : 0.8393)), M5_LAST_OPEN_UTC - 80 * 300, 300, 0.00005);
const chfH1 = makeBars(Array(120).fill(0.83), M5_LAST_OPEN_UTC - 119 * 3600, 3600, 0.0001);
// Run 3: XAUUSD lanjut 2 candle — datar lalu naik besar (3600 -> 3700)
// supaya RSI cross atas 50 dan posisi BUY exit.
const xauM5Exit = [...xauM5,
  ...makeBars([3600, 3700], M5_LAST_OPEN_UTC + 300, 300, 0.5)];

class MockKV {
  constructor() { this.store = new Map(); this.putCount = 0; }
  async get(k) { return this.store.has(k) ? this.store.get(k) : null; }
  async put(k, v) { this.store.set(k, v); this.putCount++; }
}
const telegramTexts = [];
const mockUpdates = []; // antrean update Telegram palsu (untuk /status dll)
function mockFetchFactory(xauBars) {
  const data = {
    XAUUSD: { m5: xauBars, h1: xauH1 },
    USTEC: { m5: ustecM5, h1: ustecH1 },
    USDCHF: { m5: chfM5, h1: chfH1 },
  };
  return async (url, opts) => {
    if (typeof url === 'string' && url.includes('api.telegram.org')) {
      // v2: getUpdates dipisah dari sendMessage (bukan pesan terkirim).
      if (url.includes('/getUpdates')) {
        return { ok: true, json: async () => ({ ok: true, result: mockUpdates.splice(0) }) };
      }
      const body = JSON.parse(opts?.body || '{}');
      telegramTexts.push(body.text || '');
      return { ok: true, json: async () => ({ ok: true, result: {} }) };
    }
    const m = String(url).match(/\/api\/(XAUUSD|USTEC|USDCHF)\/ohlc\?interval=(5m|1h)/);
    if (m) {
      const bars = m[2] === '5m' ? data[m[1]].m5 : data[m[1]].h1;
      return { ok: true, json: async () => ({ bars: [...bars].reverse() }) }; // API newest-first
    }
    if (String(url).includes('/api/latest')) {
      return { ok: true, json: async () => ({ XAUUSD: { mid: 3600 }, USTEC: { mid: 26980 }, USDCHF: { mid: 0.8392 } }) };
    }
    throw new Error('URL mock tidak dikenal: ' + url);
  };
}

const mockKV = new MockKV();
const env = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: mockKV };

{
  // Sanity: RSI seri XAUUSD memang cross di candle terakhir (50 -> ~15).
  const rsi = calcRSI(xauCloses, 14);
  check('Seri mock XAUUSD: RSI cross bawah 30 di candle terakhir', rsi[rsi.length - 2] >= 30 && rsi[rsi.length - 1] < 30, `(RSI ${rsi[rsi.length - 2]?.toFixed(1)} → ${rsi[rsi.length - 1]?.toFixed(1)})`);

  // RUN 1 — KV kosong: pesan boot + sinyal BUY XAUUSD, state tersimpan.
  const r1 = await runCheck(env, mockFetchFactory(xauM5));
  check('Run 1: tidak ada error', r1.ok === true, JSON.stringify(r1.errors));
  check('Run 1: 2 pesan dikirim (boot + sinyal)', r1.messagesSent === 2, `(dapat ${r1.messagesSent})`);
  check('Run 1: ada pesan boot Workers', telegramTexts.some((t) => t.startsWith('✅ Watcher jalan (Cloudflare Workers)')));
  check('Run 1: ada sinyal BUY XAUUSD', telegramTexts.some((t) => t.includes('🟢 BUY XAUUSD')));
  // v3: sinyal tampil Range ATR + Lot + Risk/Reward, BUKAN harga SL/TP.
  check('Run 1: pesan sinyal menyebut Range ATR + Lot (v3)', telegramTexts.some((t) => t.includes('Range ATR') && t.includes('Lot:')));
  check('Run 1: pesan sinyal menyebut Risk + Reward + RR', telegramTexts.some((t) => t.includes('Risk: $') && t.includes('Reward: $') && t.includes('RR 1:1.5')));
  check('Run 1: pesan sinyal TIDAK menampilkan harga SL/TP', !telegramTexts.some((t) => t.includes('🟢 BUY XAUUSD') && (t.includes('SL: ') || t.includes('TP: '))));
  const saved1 = JSON.parse(await mockKV.get('state:v1'));
  check('Run 1: posisi BUY XAUUSD tersimpan di KV', saved1.pairs.XAUUSD.openPosition?.direction === 'BUY', JSON.stringify(saved1.pairs.XAUUSD));
  check('Run 1: KV write tepat 1x', mockKV.putCount === 1, `(dapat ${mockKV.putCount})`);

  // RUN 2 — data SAMA: tidak ada pesan baru (anti double-send).
  const before = telegramTexts.length;
  const r2 = await runCheck(env, mockFetchFactory(xauM5));
  check('Run 2: tidak ada error', r2.ok === true, JSON.stringify(r2.errors));
  check('Run 2: 0 pesan dikirim (data sama, tidak dobel)', r2.messagesSent === 0 && telegramTexts.length === before, `(dapat ${r2.messagesSent})`);
  check('Run 2: KV TIDAK ditulis lagi (state tidak berubah)', mockKV.putCount === 1, `(dapat ${mockKV.putCount})`);

  // RUN 3 — 2 candle baru, RSI cross atas 50: posisi BUY exit, 1 pesan.
  const r3 = await runCheck(env, mockFetchFactory(xauM5Exit));
  check('Run 3: tidak ada error', r3.ok === true, JSON.stringify(r3.errors));
  check('Run 3: 1 pesan dikirim (exit)', r3.messagesSent === 1, `(dapat ${r3.messagesSent})`);
  check('Run 3: pesan exit RSI cross 50 untuk BUY XAUUSD', telegramTexts.some((t) => t.includes('EXIT BUY XAUUSD') && t.includes('RSI cross 50')));
  const saved3 = JSON.parse(await mockKV.get('state:v1'));
  check('Run 3: posisi XAUUSD sudah tertutup di KV', saved3.pairs.XAUUSD.openPosition === null);
  check('Run 3: total KV write 3 run = 2x (hemat, di bawah batas gratis)', mockKV.putCount === 2, `(dapat ${mockKV.putCount})`);
}

console.log('== 10. Fetch handler GET / ==');
{
  const res = await workerDefault.fetch(new Request('https://trading-view-project.example.workers.dev/'), env);
  const body = await res.json();
  check('GET / mengembalikan worker candra-trading-bot', body.worker === 'candra-trading-bot', JSON.stringify(body).slice(0, 200));
  check('GET / mengembalikan state dari KV (posisi XAUUSD sudah tutup)', body.state?.pairs?.XAUUSD?.openPosition === null);
  check('GET / menyebut cron 1 menit', body.cron === '* * * * *');
}

console.log('== 11. v4 — repo baru tanpa proxy /api/* ==');
{
  const workerJs = fs.readFileSync(new URL('./src/worker.js', import.meta.url), 'utf-8');
  check('worker.js TIDAK berisi proxyBiquote', !workerJs.includes('proxyBiquote'));
  check('worker.js TIDAK berisi CORS_HEADERS (hanya untuk proxy)', !workerJs.includes('CORS_HEADERS'));
  check('worker.js TIDAK berisi route /api/ di handler fetch', !workerJs.includes("startsWith('/api/"));

  // Lewat fetch handler: /api/* bukan lagi route — dijawab 404.
  const hApi = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/api/latest?symbols=XAUUSD'), env);
  check('Handler GET /api/latest -> 404 (bukan proxy)', hApi.status === 404, `(status ${hApi.status})`);
  const hUnknown = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/tidak-ada'), env);
  check('Handler GET /tidak-ada -> 404', hUnknown.status === 404, `(status ${hUnknown.status})`);
}

console.log('== 12. v2 TELEGRAM-ONLY: antrean pending + perintah /status ==');
{
  // 12a) Kirim gagal -> pesan masuk antrean pending, TIDAK hilang.
  //     Run berikutnya (Telegram hidup lagi) mengirim antrean itu.
  const kv2 = new MockKV();
  const env2 = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: kv2 };
  const failingFetch = async (url, opts) => {
    if (String(url).includes('api.telegram.org')) {
      if (String(url).includes('/getUpdates')) return { ok: true, json: async () => ({ ok: true, result: [] }) };
      return { ok: true, json: async () => ({ ok: false, description: 'gagal simulasi' }) };
    }
    return mockFetchFactory(xauM5)(url, opts);
  };
  const ra = await runCheck(env2, failingFetch);
  const savedA = JSON.parse(await kv2.get('state:v1'));
  check('Run gagal kirim: 0 pesan terkirim', ra.messagesSent === 0, `(dapat ${ra.messagesSent})`);
  check('Run gagal kirim: 2 pesan masuk antrean pending (boot + sinyal)', (savedA.pendingMessages || []).length === 2, JSON.stringify(savedA.pendingMessages));
  check('Run gagal kirim: posisi BUY tetap tercatat (state jalan terus)', savedA.pairs.XAUUSD.openPosition?.direction === 'BUY');
  const beforeB = telegramTexts.length;
  const rb = await runCheck(env2, mockFetchFactory(xauM5));
  const savedB = JSON.parse(await kv2.get('state:v1'));
  check('Run berikutnya: antrean pending terkirim (2 pesan)', rb.messagesSent === 2, `(dapat ${rb.messagesSent})`);
  check('Run berikutnya: antrean pending kosong setelah terkirim', (savedB.pendingMessages || []).length === 0, JSON.stringify(savedB.pendingMessages));
  check('Run berikutnya: pesan antrean yang terkirim = boot + sinyal', telegramTexts.slice(beforeB).some((t) => t.startsWith('✅ Watcher jalan')) && telegramTexts.slice(beforeB).some((t) => t.includes('🟢 BUY XAUUSD')));

  // 12b) Perintah /status dari chat Candra dijawab; dari chat lain diabaikan.
  // v6: di skenario 12 ini webhook BELUM aktif — polling tetap jalan
  // (fallback). Setelah runCheck, mock menjawab setWebhook ok sehingga
  // webhookActive jadi true; matikan lagi flag-nya sebelum run berikutnya
  // yang butuh polling.
  const disableWebhook12 = async () => {
    const s = JSON.parse(await kv2.get('state:v1'));
    s.webhookActive = false;
    await kv2.put('state:v1', JSON.stringify(s));
  };
  await disableWebhook12();
  mockUpdates.push(
    { update_id: 10, message: { chat: { id: 12345 }, text: '/status' } },
    { update_id: 11, message: { chat: { id: 99999 }, text: '/status' } },
  );
  const beforeC = telegramTexts.length;
  const rc = await runCheck(env2, mockFetchFactory(xauM5));
  const savedC = JSON.parse(await kv2.get('state:v1'));
  check('/status: dijawab 1 pesan status', telegramTexts.slice(beforeC).some((t) => t.startsWith('📊 STATUS')), JSON.stringify(telegramTexts.slice(beforeC)));
  check('/status: balasan menyebut XAUUSD + RSI', telegramTexts.slice(beforeC).some((t) => t.includes('XAUUSD') && t.includes('RSI')));
  check('/status: chat lain (99999) TIDAK dijawab', telegramTexts.slice(beforeC).filter((t) => t.startsWith('📊 STATUS')).length === 1);
  check('/status: offset maju ke 12 (tidak diproses ulang)', savedC.telegramOffset === 12, `(dapat ${savedC.telegramOffset})`);

  // 12c) /cek melaporkan hasil run ini.
  await disableWebhook12(); // webhook belum aktif — polling tetap jalan
  mockUpdates.push({ update_id: 12, message: { chat: { id: 12345 }, text: '/cek' } });
  const beforeD = telegramTexts.length;
  await runCheck(env2, mockFetchFactory(xauM5));
  check('/cek: dijawab dengan hasil cek barusan', telegramTexts.slice(beforeD).some((t) => t.startsWith('🔍 CEK BARUSAN')));
}

// ---------------- 13. v3 — ukuran lot (MT5/cTrader) ----------------
{
  const xau = PAIRS.find((p) => p.symbol === 'XAUUSD');
  const us100 = PAIRS.find((p) => p.symbol === 'USTEC');
  const chf = PAIRS.find((p) => p.symbol === 'USDCHF');

  // XAUUSD: akun $1000, risk 1% = $10, ATR $4.26 -> lot = 10/(100*4.26) = 0.0235 -> 0.02
  const a = calcLot(xau, 4.26, 3643.42, { balance: 1000, riskPct: 1 });
  check('Lot XAUUSD $1000/1%/ATR 4.26 = 0.02 (bulat bawah)', a.lot === 0.02);
  check('Lot XAUUSD risk aktual $8.52', Math.abs(a.riskUsd - 8.52) < 0.01);
  check('Lot XAUUSD reward = 1.5x risk ($12.78)', Math.abs(a.rewardUsd - 12.78) < 0.01);
  check('Lot XAUUSD tidak ada peringatan lot minimal', a.minLotWarning === false);

  // Akun $2500, risk 1% = $25, ATR $4.26 -> 25/426 = 0.0587 -> 0.05
  const b = calcLot(xau, 4.26, 3643.42, { balance: 2500, riskPct: 1 });
  check('Lot XAUUSD $2500/1%/ATR 4.26 = 0.05', b.lot === 0.05);
  check('Lot XAUUSD $2500 risk aktual $21.30', Math.abs(b.riskUsd - 21.3) < 0.01);

  // Akun $5000, risk 0.5% = $25, ATR $4.26 -> 0.05 juga
  const c = calcLot(xau, 4.26, 3643.42, { balance: 5000, riskPct: 0.5 });
  check('Lot XAUUSD $5000/0.5%/ATR 4.26 = 0.05', c.lot === 0.05);

  // US100: akun $1000/1% = $10, ATR 40 poin -> lot 0.25, risk $10.00
  const d = calcLot(us100, 40, 26915, { balance: 1000, riskPct: 1 });
  check('Lot US100 $1000/1%/ATR 40 = 0.25', d.lot === 0.25);
  check('Lot US100 risk aktual $10.00', Math.abs(d.riskUsd - 10) < 0.01);

  // USDCHF: akun $1000/1% = $10, ATR 0.0008 (8 pip), harga 0.8385
  // nilai pip/lot = 10/0.8385 = 11.926; risk/lot = 8 x 11.926 = 95.41
  // lot = 10/95.41 = 0.1048 -> 0.10
  const e = calcLot(chf, 0.0008, 0.8385, { balance: 1000, riskPct: 1 });
  check('Lot USDCHF $1000/1%/ATR 8 pip = 0.10', e.lot === 0.10);
  check('Lot USDCHF risk aktual ~$9.54', Math.abs(e.riskUsd - 9.54) < 0.02);

  // Lot minimal: ATR $50, akun $1000/1% -> 10/5000 = 0.002 -> 0.01 + peringatan
  const f = calcLot(xau, 50, 3643.42, { balance: 1000, riskPct: 1 });
  check('Lot minimal 0.01 saat hitungan < 0.01', f.lot === 0.01);
  check('Lot minimal memunculkan peringatan', f.minLotWarning === true);
  check('Lot minimal risk aktual $50 > setting $10', Math.abs(f.riskUsd - 50) < 0.01);

  // riskPerLot: XAUUSD $1 jarak = $100/lot; US100 1 poin = $1/lot
  check('riskPerLot XAUUSD jarak $1 = $100', riskPerLot(xau, 1, 3600) === 100);
  check('riskPerLot US100 jarak 1 poin = $1', riskPerLot(us100, 1, 26915) === 1);

  // pnlUsd: BUY XAUUSD 0.02 lot, entry 3643.42 -> TP 3649.81 (+$6.39) = +$12.78
  const pnl = pnlUsd(xau, 0.02, 3643.42, 3649.81, 'BUY');
  check('pnlUsd BUY XAUUSD 0.02 lot TP +$6.39 = +$12.78', Math.abs(pnl - 12.78) < 0.01);
  // SELL USDCHF 0.10 lot, entry 0.8385 -> exit 0.8377 (untung 8 pip) = +$9.54
  const pnl2 = pnlUsd(chf, 0.10, 0.8385, 0.8377, 'SELL');
  check('pnlUsd SELL USDCHF 0.10 lot untung 8 pip ~ +$9.54', Math.abs(pnl2 - 9.54) < 0.02);
}

// ---------------- 13b. v3 — perintah /akun, /risk, /lot ----------------
{
  const kv13 = new MockKV();
  const env13 = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '111', WATCHER_STATE: kv13 };
  const telegramTexts = [];
  const fetcher = async (url, opts) => {
    if (String(url).includes('api.telegram.org')) {
      if (String(url).includes('sendMessage')) {
        const body = JSON.parse(opts?.body || '{}');
        telegramTexts.push(body.text || '');
        return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
      }
      if (String(url).includes('getUpdates')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [
          { update_id: 9001, message: { chat: { id: 111 }, text: '/akun 2500' } },
          { update_id: 9002, message: { chat: { id: 111 }, text: '/risk 0.5' } },
          { update_id: 9003, message: { chat: { id: 111 }, text: '/lot' } },
        ] }) };
      }
    }
    // Data market: pakai mock yang sama seperti section 12 (biar snapshot/ATR terisi).
    return mockFetchFactory(xauM5)(url);
  };
  await runCheck(env13, fetcher);
  const st = JSON.parse(await kv13.get('state:v1'));
  check('/akun 2500 mengubah balance di state', st.account.balance === 2500);
  check('/risk 0.5 mengubah riskPct di state', st.account.riskPct === 0.5);
  check('/akun dibalas konfirmasi', telegramTexts.some((t) => t.includes('Akun diatur') && t.includes('2,500')));
  check('/risk dibalas konfirmasi', telegramTexts.some((t) => t.includes('Risk/trade diatur') && t.includes('0.5%')));
  check('/lot menampilkan setting akun', telegramTexts.some((t) => t.includes('LOT') && t.includes('2,500') && t.includes('0.5%')));
  check('/lot menampilkan contoh lot XAUUSD dari ATR', telegramTexts.some((t) => t.includes('XAUUSD') && t.includes('Lot ')));
}


// ---------------- 14. v4 — cron 1 menit, batas masuk, tombol, throttle KV ----------------
console.log('== 14a. wrangler.toml: cron 1 menit + nama worker baru ==');
{
  const toml = fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf-8');
  check('wrangler.toml: nama worker candra-trading-bot', /name\s*=\s*"candra-trading-bot"/.test(toml));
  check('wrangler.toml: cron tiap 1 menit ("* * * * *")', toml.includes('crons = ["* * * * *"]'));
  check('wrangler.toml: cron BUKAN 5 menit lagi', !toml.includes('*/5 * * * *'));
  check('wrangler.toml: binding KV WATCHER_STATE', toml.includes('binding = "WATCHER_STATE"'));
}

console.log('== 14b. Batas masuk di pesan sinyal ==');
{
  const acc = { balance: 1000, riskPct: 1 };
  const xau = PAIRS[0];
  const buySig = evaluateSignal({
    candle: { close: 3660 }, prevRsi: 32, currRsi: 28,
    ema50h1: 3650, atr: 4, closeTime,
  });
  check('Sinyal BUY contoh terdeteksi (untuk tes batas masuk)', buySig.direction === 'BUY');
  const mOk = signalMessage(xau, buySig, acc, 3661);
  check('Batas masuk: pesan menyebut batas 3664.00 (entry + 1x ATR)', mOk.text.includes('Batas masuk: 3664.00'), mOk.text);
  check('Batas masuk: harga 3661 (bergerak 1) masih dalam batas', mOk.text.includes('✅ Harga saat kirim 3661.00 — masih dalam batas masuk'));
  check('Batas masuk: pesan menyebut harga sinyal 3660.00', mOk.text.includes('harga sinyal 3660.00'));
  const mSkip = signalMessage(xau, buySig, acc, 3666);
  check('Batas masuk: harga 3666 (bergerak 6 > ATR 4) -> SKIP', mSkip.text.includes('⚠️ SKIP — harga sudah 3666.00'));
  check('Batas masuk: SKIP bilang JANGAN entry / jangan kejar', mSkip.text.includes('JANGAN entry, jangan kejar harga'));
  const mNoTick = signalMessage(xau, buySig, acc, null);
  check('Batas masuk: tanpa harga live, pesan suruh cek saat baca', mNoTick.text.includes('Cek harga saat baca') && mNoTick.text.includes('Batas masuk: 3664.00'));
  check('Batas masuk: tanpa harga live, TIDAK ada vonis SKIP langsung', !mNoTick.text.includes('⚠️ SKIP — harga sudah'));

  const sellSig = evaluateSignal({
    candle: { close: 3640 }, prevRsi: 68, currRsi: 72,
    ema50h1: 3650, atr: 4, closeTime,
  });
  const mSell = signalMessage(xau, sellSig, acc, 3634);
  check('Batas masuk SELL: batas 3636.00 (entry - 1x ATR)', mSell.text.includes('Batas masuk: 3636.00'));
  check('Batas masuk SELL: harga 3634 (bergerak 6 > ATR 4) -> SKIP', mSell.text.includes('⚠️ SKIP — harga sudah 3634.00'));
}

console.log('== 14c. Tombol inline /akun & /risk (callback_query) ==');
{
  const sentBodies = [];
  const answeredCallbacks = [];
  let updates14 = [];
  const fetch14 = async (url, opts) => {
    const u = String(url);
    if (u.includes('/getUpdates')) return { ok: true, json: async () => ({ ok: true, result: updates14.splice(0) }) };
    if (u.includes('/answerCallbackQuery')) {
      answeredCallbacks.push(JSON.parse(opts?.body || '{}'));
      return { ok: true, json: async () => ({ ok: true, result: true }) };
    }
    if (u.includes('/sendMessage')) {
      sentBodies.push(JSON.parse(opts?.body || '{}'));
      return { ok: true, json: async () => ({ ok: true, result: {} }) };
    }
    throw new Error('URL tidak dikenal di tes 14c: ' + u);
  };
  const env14 = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '111' };
  const state14 = {
    account: { balance: 1000, riskPct: 1 },
    telegramOffset: null,
    pairs: {},
    snapshots: {
      XAUUSD: { lastClose: 3643.42, rsi: 41.3, ema50: 3632.94, atr: 4.26 },
      USTEC: { lastClose: 26915, rsi: 47.3, ema50: 26640.32, atr: 40 },
      USDCHF: { lastClose: 0.83861, rsi: 37.6, ema50: 0.83634, atr: 0.0008 },
    },
  };

  // Tap tombol $2500 -> akun tersimpan + konfirmasi + ringkasan /lot.
  updates14 = [{ update_id: 1, callback_query: { id: 'cq-1', from: { id: 111 }, message: { chat: { id: 111 }, text: 'Pilih ukuran akun' }, data: 'akun:2500' } }];
  const a1 = await pollTelegramCommands(env14, fetch14, state14, {});
  check('Tombol akun:2500 menyimpan balance 2500', state14.account.balance === 2500, `(dapat ${state14.account.balance})`);
  check('Tombol akun:2500 dijawab (answered=1)', a1 === 1, `(dapat ${a1})`);
  check('Tombol akun:2500 memanggil answerCallbackQuery', answeredCallbacks.some((b) => b.callback_query_id === 'cq-1'));
  check('Tombol akun:2500 dibalas konfirmasi + ringkasan LOT', sentBodies.some((b) => b.text.includes('Akun diatur') && b.text.includes('2,500') && b.text.includes('LOT')));

  // Tap tombol risk 2% -> riskPct tersimpan.
  updates14 = [{ update_id: 2, callback_query: { id: 'cq-2', from: { id: 111 }, message: { chat: { id: 111 } }, data: 'risk:2' } }];
  await pollTelegramCommands(env14, fetch14, state14, {});
  check('Tombol risk:2 menyimpan riskPct 2', state14.account.riskPct === 2, `(dapat ${state14.account.riskPct})`);
  check('Tombol risk:2 dibalas konfirmasi risk 2%', sentBodies.some((b) => b.text.includes('Risk/trade diatur') && b.text.includes('2%')));

  // /akun tanpa argumen -> kirim menu tombol (bukan teks format).
  const beforeMenu = sentBodies.length;
  updates14 = [{ update_id: 3, message: { chat: { id: 111 }, text: '/akun' } }];
  await pollTelegramCommands(env14, fetch14, state14, {});
  const menuAkun = sentBodies[beforeMenu];
  check('/akun tanpa argumen mengirim menu tombol', menuAkun && Array.isArray(menuAkun.reply_markup?.inline_keyboard), JSON.stringify(menuAkun));
  check('/akun menu berisi tombol $1000/$2500/$5000 + custom', menuAkun && JSON.stringify(menuAkun.reply_markup).includes('akun:1000') && JSON.stringify(menuAkun.reply_markup).includes('akun:2500') && JSON.stringify(menuAkun.reply_markup).includes('akun:5000') && JSON.stringify(menuAkun.reply_markup).includes('akun:custom'));
  check('/akun menu TIDAK mengubah balance', state14.account.balance === 2500);

  // /risk tanpa argumen -> kirim menu tombol 0.5%/1%/2%.
  const beforeRisk = sentBodies.length;
  updates14 = [{ update_id: 4, message: { chat: { id: 111 }, text: '/risk' } }];
  await pollTelegramCommands(env14, fetch14, state14, {});
  const menuRisk = sentBodies[beforeRisk];
  check('/risk tanpa argumen mengirim menu tombol', menuRisk && JSON.stringify(menuRisk.reply_markup).includes('risk:0.5') && JSON.stringify(menuRisk.reply_markup).includes('risk:1') && JSON.stringify(menuRisk.reply_markup).includes('risk:2'));
  check('/risk menu TIDAK mengubah riskPct', state14.account.riskPct === 2);

  // Callback dari chat lain (bukan Candra) diabaikan.
  const sentBeforeOther = sentBodies.length;
  updates14 = [{ update_id: 5, callback_query: { id: 'cq-5', from: { id: 99999 }, message: { chat: { id: 99999 } }, data: 'akun:1000' } }];
  const aOther = await pollTelegramCommands(env14, fetch14, state14, {});
  check('Callback chat lain diabaikan (balance tetap 2500)', state14.account.balance === 2500);
  check('Callback chat lain TIDAK dijawab', aOther === 0 && sentBodies.length === sentBeforeOther, `(answered ${aOther})`);
  check('Callback chat lain tetap majukan offset (tidak diproses ulang)', state14.telegramOffset === 6, `(dapat ${state14.telegramOffset})`);

  // Perintah teks /akun 7500 tetap jalan (kompatibel v3).
  updates14 = [{ update_id: 6, message: { chat: { id: 111 }, text: '/akun 7500' } }];
  await pollTelegramCommands(env14, fetch14, state14, {});
  check('Perintah teks /akun 7500 tetap jalan', state14.account.balance === 7500, `(dapat ${state14.account.balance})`);

  // answerCallbackQuery langsung: gagal jaringan -> false (tidak throw).
  const badFetch = async () => { throw new Error('jaringan putus'); };
  check('answerCallbackQuery gagal jaringan -> false', (await answerCallbackQuery(env14, 'cq-x', undefined, badFetch)) === false);
}

console.log('== 14d. Throttle tulis KV (cron 1 menit, max ~1x per candle M5) ==');
{
  const kv14 = new MockKV();
  const env14b = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: kv14 };
  // Run A: KV kosong (first run + sinyal BUY) -> tulis 1x.
  const rA = await runCheck(env14b, mockFetchFactory(xauM5));
  check('Throttle run A (baru): KV write 1x', kv14.putCount === 1, `(dapat ${kv14.putCount})`);
  check('Throttle run A: 2 pesan (boot + sinyal)', rA.messagesSent === 2, `(dapat ${rA.messagesSent})`);
  // Run B: candle terakhir diubah harganya (snapshot berubah, candle SAMA) -> TIDAK tulis.
  const xauM5b = xauM5.map((b, i) => (i === xauM5.length - 1 ? { ...b, close: 3605, high: 3605.5, low: 3599.5 } : b));
  const rB = await runCheck(env14b, mockFetchFactory(xauM5b));
  check('Throttle run B (snapshot berubah, candle sama): 0 pesan baru', rB.messagesSent === 0, `(dapat ${rB.messagesSent})`);
  check('Throttle run B: KV TIDAK ditulis lagi (tetap 1x)', kv14.putCount === 1, `(dapat ${kv14.putCount})`);
  // Run B2: diulang dengan data yang sama persis -> tetap tidak tulis.
  const rB2 = await runCheck(env14b, mockFetchFactory(xauM5b));
  check('Throttle run B2 (diulang): KV tetap 1 write', kv14.putCount === 1, `(dapat ${kv14.putCount})`);
  // Run C: 2 candle baru (exit RSI 50) -> tulis 1x (total 2x).
  const rC = await runCheck(env14b, mockFetchFactory(xauM5Exit));
  check('Throttle run C (candle baru + exit): 1 pesan exit', rC.messagesSent === 1, `(dapat ${rC.messagesSent})`);
  check('Throttle run C: KV write total 2x (bukan tiap run)', kv14.putCount === 2, `(dapat ${kv14.putCount})`);
  const savedC = JSON.parse(await kv14.get('state:v1'));
  check('Throttle: watermark lastKvWriteM5 tercatat di state', savedC.lastKvWriteM5 === savedC.pairs.XAUUSD.lastClosedM5Time, `(watermark ${savedC.lastKvWriteM5}, lastClosed ${savedC.pairs.XAUUSD.lastClosedM5Time})`);
}

// ---------------- 15. v5 — /dashboard + tombol menu Telegram ----------------
console.log('== 15a. dashboardMessage: dasbor lengkap ==');
{
  const todayKey = wibDateKey(new Date());
  const state15 = {
    account: { balance: 1000, riskPct: 1 },
    snapshots: {
      XAUUSD: { lastClose: 3626.30, rsi: 36.6, ema50: 3634.91, atr: 3.56 },
      USTEC: { lastClose: 27062.35, rsi: 43.2, ema50: 26756.73, atr: 39.11 },
      USDCHF: { lastClose: 0.84130, rsi: 44.7, ema50: 0.83777, atr: 0.00023 },
    },
    snapshotsAt: new Date().toISOString(),
    pairs: {
      XAUUSD: { lastClosedM5Time: 1796068800, lastSignalDirection: 'BUY', openPosition: { direction: 'BUY', entry: 3643.42, sl: 3639.16, tp: 3649.81, lot: 0.02, riskUsd: 8.52, rewardUsd: 12.78, barsHeld: 5 } },
      USTEC: { lastClosedM5Time: 1796068800, lastSignalDirection: null, openPosition: null },
      USDCHF: { lastClosedM5Time: 1796068800, lastSignalDirection: 'SELL', openPosition: null },
    },
    tradeLog: [
      { date: todayKey, pair: 'XAUUSD', direction: 'BUY', entry: 3643.42, lot: 0.02, riskUsd: 8.52, exit: 3649.81, exitReason: 'TP', pnlUsd: 12.78, rMultiple: 1.5 },
      { date: todayKey, pair: 'USTEC', direction: 'SELL', entry: 27000, lot: 0.25, riskUsd: 10, exit: null, exitReason: null, pnlUsd: null, rMultiple: null },
    ],
    pendingMessages: [],
  };
  const dash = dashboardMessage(state15);
  check('Dasbor: judul DASHBOARD', dash.startsWith('📊 DASHBOARD'), dash.slice(0, 80));
  check('Dasbor: baris XAUUSD harga + RSI + EMA50', dash.includes('XAUUSD: 3626.30 | RSI 36.6 | EMA50 H1 3634.91'), dash);
  check('Dasbor: XAUUSD di bawah EMA50 -> filter hanya SELL', dash.includes('di bawah EMA50 (filter: hanya SELL)'));
  check('Dasbor: USTEC di atas EMA50 -> filter hanya BUY', dash.includes('di atas EMA50 (filter: hanya BUY)'));
  check('Dasbor: posisi BUY terbuka + lot + risk', dash.includes('🔓 BUY @ 3643.42 | Lot 0.02 | Risk $8.52'));
  check('Dasbor: sinyal terakhir BUY (XAUUSD) + SELL (USDCHF)', dash.includes('Sinyal terakhir: BUY') && dash.includes('Sinyal terakhir: SELL'));
  check('Dasbor: akun $1,000 risk 1% (=$10.00)', dash.includes('Akun: $1,000 | Risk/trade: 1% (=$10.00)'));
  check('Dasbor: ringkasan hari ini 2 sinyal, 1 selesai, net +$12.78 (+1.50R)', dash.includes('2 sinyal | 1 selesai, net +$12.78 (+1.50R)'), dash);
  check('Dasbor: baris trade hari ini (TP + USTEC terbuka)', dash.includes('XAUUSD BUY @ 3643.42 — TP +$12.78 (+1.50R)') && dash.includes('USTEC SELL @ 27000.00 — 🔓 terbuka'));

  check('sessionLine: 20:00 WIB DALAM SESI', sessionLine(wibDate(20)).includes('DALAM SESI'));
  check('sessionLine: 10:00 WIB di luar sesi, buka lagi 15:00', sessionLine(wibDate(10)).includes('di luar sesi') && sessionLine(wibDate(10)).includes('15:00'));
  check('wibDateKey: format YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(wibDateKey(new Date())));

  const empty = dashboardMessage({ account: { balance: 1000, riskPct: 1 }, snapshots: null, pairs: {}, tradeLog: [], pendingMessages: [] });
  check('Dasbor state kosong: tidak crash, "data belum masuk"', empty.includes('data belum masuk'));
  check('Dasbor state kosong: "belum ada sinyal" hari ini', empty.includes('belum ada sinyal'));
}

console.log('== 15b. tradeLog: buka + tutup trade ==');
{
  const st = { tradeLog: [] };
  const xau = PAIRS[0];
  logTradeOpen(st, xau, { direction: 'BUY', entry: 3660, sl: 3656, tp: 3666 }, { lot: 0.02, riskUsd: 8.52, rewardUsd: 12.78 });
  check('logTradeOpen: 1 entri, exit null', st.tradeLog.length === 1 && st.tradeLog[0].exit === null);
  check('logTradeOpen: date = hari ini (WIB)', st.tradeLog[0].date === wibDateKey(new Date()));
  check('logTradeOpen: lot + risk tersimpan', st.tradeLog[0].lot === 0.02 && st.tradeLog[0].riskUsd === 8.52);
  logTradeClose(st, xau, 3666, 'TP');
  check('logTradeClose: exit 3666 + alasan TP', st.tradeLog[0].exit === 3666 && st.tradeLog[0].exitReason === 'TP');
  check('logTradeClose: PnL +$12.00 (0.02 lot x $6 x 100)', Math.abs(st.tradeLog[0].pnlUsd - 12) < 0.01, `(dapat ${st.tradeLog[0].pnlUsd})`);
  check('logTradeClose: R = 12/8.52 = 1.41', Math.abs(st.tradeLog[0].rMultiple - 12 / 8.52) < 0.01, `(dapat ${st.tradeLog[0].rMultiple})`);
  logTradeClose(st, xau, 3666, 'TP');
  check('logTradeClose tanpa entri terbuka: tidak mengubah apa-apa', st.tradeLog.length === 1 && st.tradeLog[0].exit === 3666);
  // Cap 50 entri: 55x buka -> hanya 50 terakhir tersimpan.
  const st2 = { tradeLog: [] };
  for (let i = 0; i < 55; i++) logTradeOpen(st2, xau, { direction: 'BUY', entry: 3600 + i, sl: 3596, tp: 3606 }, { lot: 0.01, riskUsd: 1, rewardUsd: 1.5 });
  check('tradeLog: max 50 entri (55x buka -> 50)', st2.tradeLog.length === 50 && st2.tradeLog[0].entry === 3605, `(dapat ${st2.tradeLog.length}, pertama ${st2.tradeLog[0]?.entry})`);
}

console.log('== 15c. setBotCommands: tombol menu Telegram ==');
{
  const calls = [];
  const fetchCmd = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts?.body || '{}') });
    return { ok: true, json: async () => ({ ok: true, result: true }) };
  };
  check('setBotCommands: true saat Telegram ok', (await setBotCommands({ TELEGRAM_BOT_TOKEN: 'T' }, fetchCmd)) === true);
  check('setBotCommands: POST ke setMyCommands', calls.some((c) => String(c.url).includes('/setMyCommands')));
  check('setBotCommands: 7 perintah termasuk dashboard', calls[0]?.body?.commands?.length === 7 && calls[0].body.commands.some((c) => c.command === 'dashboard'));
  check('setBotCommands: ada status, cek, akun, risk, lot, help', ['status', 'cek', 'akun', 'risk', 'lot', 'help'].every((c) => calls[0].body.commands.some((x) => x.command === c)));
  check('setBotCommands: tanpa token -> false', (await setBotCommands({}, fetchCmd)) === false);
  const failFetch = async () => ({ ok: true, json: async () => ({ ok: false, description: 'bad' }) });
  check('setBotCommands: ditolak Telegram -> false', (await setBotCommands({ TELEGRAM_BOT_TOKEN: 'T' }, failFetch)) === false);
  const throwFetch = async () => { throw new Error('putus'); };
  check('setBotCommands: jaringan putus -> false (tidak throw)', (await setBotCommands({ TELEGRAM_BOT_TOKEN: 'T' }, throwFetch)) === false);
  check('BOT_COMMANDS: 7 perintah, dashboard urutan ke-3', BOT_COMMANDS.length === 7 && BOT_COMMANDS[2].command === 'dashboard');
  check('/help: menyebut /dashboard', helpMessage().includes('/dashboard'));
}

console.log('== 15d. Perintah /dashboard dijawab bot ==');
{
  const sent15 = [];
  let updates15 = [];
  const fetch15 = async (url, opts) => {
    const u = String(url);
    if (u.includes('/getUpdates')) return { ok: true, json: async () => ({ ok: true, result: updates15.splice(0) }) };
    if (u.includes('/answerCallbackQuery')) return { ok: true, json: async () => ({ ok: true, result: true }) };
    if (u.includes('/sendMessage')) {
      sent15.push(JSON.parse(opts?.body || '{}'));
      return { ok: true, json: async () => ({ ok: true, result: {} }) };
    }
    throw new Error('URL tidak dikenal di tes 15d: ' + u);
  };
  const env15 = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '111' };
  const state15b = {
    account: { balance: 1000, riskPct: 1 },
    telegramOffset: null, pairs: {},
    snapshots: { XAUUSD: { lastClose: 3626.30, rsi: 36.6, ema50: 3634.91, atr: 3.56 } },
    snapshotsAt: new Date().toISOString(), tradeLog: [], pendingMessages: [],
  };
  updates15 = [{ update_id: 1, message: { chat: { id: 111 }, text: '/dashboard' } }];
  const a15 = await pollTelegramCommands(env15, fetch15, state15b, {});
  check('/dashboard: dijawab 1 pesan dasbor', a15 === 1 && sent15.some((b) => b.text.startsWith('📊 DASHBOARD')), JSON.stringify(sent15.map((b) => (b.text || '').slice(0, 40))));
  // Chat lain tetap diabaikan.
  updates15 = [{ update_id: 2, message: { chat: { id: 99999 }, text: '/dashboard' } }];
  const a15b = await pollTelegramCommands(env15, fetch15, state15b, {});
  check('/dashboard dari chat lain: TIDAK dijawab', a15b === 0 && sent15.length === 1);
}

console.log('== 15e. runCheck end-to-end v5: tradeLog + menu terdaftar ==');
{
  const kv15 = new MockKV();
  let setCmdCalls = 0;
  const countingFetch = async (url, opts) => {
    if (String(url).includes('/setMyCommands')) setCmdCalls++;
    return mockFetchFactory(xauM5)(url, opts);
  };
  const env15b = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: kv15 };
  const r15a = await runCheck(env15b, countingFetch);
  check('Run 1 v5: 2 pesan (boot + sinyal)', r15a.messagesSent === 2, `(dapat ${r15a.messagesSent})`);
  const saved15a = JSON.parse(await kv15.get('state:v1'));
  check('Run 1 v5: state version 6 (migrasi v6)', saved15a.version === 6, `(dapat ${saved15a.version})`);
  check('Run 1 v5: tradeLog 1 entri BUY terbuka', saved15a.tradeLog?.length === 1 && saved15a.tradeLog[0].direction === 'BUY' && saved15a.tradeLog[0].exit === null, JSON.stringify(saved15a.tradeLog));
  check('Run 1 v5: commandsRegistered true', saved15a.commandsRegistered === true);
  check('Run 1 v5: setMyCommands dipanggil 1x', setCmdCalls === 1, `(dapat ${setCmdCalls})`);
  await runCheck(env15b, countingFetch);
  check('Run 2 v5: setMyCommands TIDAK dipanggil ulang', setCmdCalls === 1, `(dapat ${setCmdCalls})`);
  await runCheck(env15b, mockFetchFactory(xauM5Exit));
  const saved15c = JSON.parse(await kv15.get('state:v1'));
  check('Run 3 v5: tradeLog tertutup alasan RSI 50, exit 3700', saved15c.tradeLog?.[0]?.exitReason === 'RSI 50' && saved15c.tradeLog[0].exit === 3700, JSON.stringify(saved15c.tradeLog?.[0]));
  check('Run 3 v5: PnL trade tercatat > 0 (exit di atas entry)', (saved15c.tradeLog[0].pnlUsd || 0) > 0, `(dapat ${saved15c.tradeLog[0].pnlUsd})`);
  check('Run 3 v5: R tercatat > 0', (saved15c.tradeLog[0].rMultiple || 0) > 0, `(dapat ${saved15c.tradeLog[0].rMultiple})`);

  const res15 = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/'), env15b);
  const body15 = await res15.json();
  check('GET / menyebut /dashboard di daftar perintah', String(body15.telegramCommands).includes('/dashboard'));
  check('GET / state version 6 + tradeLog ada', body15.state?.version === 6 && Array.isArray(body15.state?.tradeLog));
}

console.log('== 16a. v6 — setWebhook (URL + secret) ==');
{
  const env16 = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345' };
  let lastBody = null;
  const okFetch = async (url, opts) => {
    lastBody = JSON.parse(opts?.body || '{}');
    return { ok: true, json: async () => ({ ok: true, result: true }) };
  };
  const ok16 = await setWebhook(env16, okFetch, 'secret-abc');
  check('setWebhook: sukses -> true', ok16 === true);
  check('setWebhook: url = WEBHOOK_URL', lastBody?.url === WEBHOOK_URL, JSON.stringify(lastBody));
  check('setWebhook: secret_token terkirim', lastBody?.secret_token === 'secret-abc');
  check('setWebhook: allowed_updates message + callback_query', Array.isArray(lastBody?.allowed_updates) && lastBody.allowed_updates.includes('message') && lastBody.allowed_updates.includes('callback_query'));
  check('setWebhook: drop_pending_updates false (antrean lama tetap dikirim)', lastBody?.drop_pending_updates === false);
  check('WEBHOOK_URL = workers.dev/telegram', WEBHOOK_URL === 'https://candra-trading-bot.reactioncandraputra.workers.dev/telegram', WEBHOOK_URL);

  let called = 0;
  const countFetch = async () => { called++; return { ok: true, json: async () => ({ ok: true }) }; };
  check('setWebhook: tanpa token -> false, fetcher tidak dipanggil', (await setWebhook({}, countFetch, 's')) === false && called === 0);
  check('setWebhook: tanpa secret -> false, fetcher tidak dipanggil', (await setWebhook(env16, countFetch, null)) === false && called === 0);
  const rejectFetch = async () => ({ ok: true, json: async () => ({ ok: false, description: 'ditolak' }) });
  check('setWebhook: Telegram menolak -> false', (await setWebhook(env16, rejectFetch, 's')) === false);
  const throwFetch = async () => { throw new Error('jaringan putus'); };
  check('setWebhook: network throw -> false', (await setWebhook(env16, throwFetch, 's')) === false);

  const sec1 = newWebhookSecret();
  const sec2 = newWebhookSecret();
  check('newWebhookSecret: string tidak kosong', typeof sec1 === 'string' && sec1.length > 0, sec1);
  check('newWebhookSecret: dua panggilan berbeda', sec1 !== sec2);
}

console.log('== 16b. v6 — runCheck: setWebhook 1x, polling dilewati setelah aktif ==');
{
  const kv16 = new MockKV();
  let setWebhookCalls = 0;
  let getUpdatesCalls = 0;
  let setCmdCalls16 = 0;
  const countingFetch = async (url, opts) => {
    if (String(url).includes('/setWebhook')) setWebhookCalls++;
    if (String(url).includes('/getUpdates')) getUpdatesCalls++;
    if (String(url).includes('/setMyCommands')) setCmdCalls16++;
    return mockFetchFactory(xauM5)(url, opts);
  };
  const env16b = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: kv16 };
  const r16a = await runCheck(env16b, countingFetch);
  check('Run 1 v6: 2 pesan (boot + sinyal)', r16a.messagesSent === 2, `(dapat ${r16a.messagesSent})`);
  check('Run 1 v6: setWebhook dipanggil 1x', setWebhookCalls === 1, `(dapat ${setWebhookCalls})`);
  check('Run 1 v6: setMyCommands tetap dipanggil 1x', setCmdCalls16 === 1, `(dapat ${setCmdCalls16})`);
  check('Run 1 v6: getUpdates masih dipanggil 1x (webhook belum aktif saat poll)', getUpdatesCalls === 1, `(dapat ${getUpdatesCalls})`);
  const saved16a = JSON.parse(await kv16.get('state:v1'));
  check('Run 1 v6: webhookActive true', saved16a.webhookActive === true);
  check('Run 1 v6: webhookSecret tersimpan (string)', typeof saved16a.webhookSecret === 'string' && saved16a.webhookSecret.length > 0);
  check('Run 1 v6: state version 6', saved16a.version === 6);
  check('Run 1 v6: lastRun tersimpan (messagesSent 2)', saved16a.lastRun?.messagesSent === 2 && !!saved16a.lastRun?.at, JSON.stringify(saved16a.lastRun));
  await runCheck(env16b, countingFetch);
  check('Run 2 v6: setWebhook TIDAK dipanggil ulang', setWebhookCalls === 1, `(dapat ${setWebhookCalls})`);
  check('Run 2 v6: getUpdates TIDAK dipanggil (polling dilewati)', getUpdatesCalls === 1, `(dapat ${getUpdatesCalls})`);
}

console.log('== 16c. v6 — route POST /telegram (verifikasi secret + perintah) ==');
{
  const kv16c = new MockKV();
  const seed16 = {
    version: 6, bootSentAt: new Date().toISOString(),
    pairs: {}, pendingMessages: [], telegramOffset: null,
    snapshots: { XAUUSD: { lastClose: 3626.30, rsi: 36.6, ema50: 3634.91, atr: 3.56 } },
    snapshotsAt: new Date().toISOString(),
    account: { balance: 1000, riskPct: 1 },
    lastKvWriteM5: null, tradeLog: [], commandsRegistered: true,
    webhookActive: true, webhookSecret: 'test-secret-123',
    lastRun: { messagesQueued: 2, messagesSent: 2, errors: [], at: new Date().toISOString() },
  };
  await kv16c.put('state:v1', JSON.stringify(seed16));
  const env16c = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: kv16c };
  const sent16 = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('/sendMessage')) {
      sent16.push(JSON.parse(opts?.body || '{}'));
      return { ok: true, json: async () => ({ ok: true, result: {} }) };
    }
    if (u.includes('/answerCallbackQuery')) return { ok: true, json: async () => ({ ok: true, result: true }) };
    throw new Error('URL tidak dikenal di tes 16c: ' + u);
  };
  const postTelegram = (update, secret) => workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/telegram', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  }), env16c);
  try {
    // Secret salah -> 403, tidak ada balasan.
    const r403 = await postTelegram({ update_id: 100, message: { chat: { id: 12345 }, text: '/status' } }, 'salah');
    check('POST /telegram secret salah -> 403', r403.status === 403, `(status ${r403.status})`);
    check('POST /telegram secret salah: tidak ada balasan', sent16.length === 0);
    // Secret benar + /dashboard -> 200, dijawab dasbor.
    const before = sent16.length;
    const r200 = await postTelegram({ update_id: 101, message: { chat: { id: 12345 }, text: '/dashboard' } }, 'test-secret-123');
    const b200 = await r200.json();
    check('POST /telegram /dashboard -> 200 + answered 1', r200.status === 200 && b200.answered === 1, JSON.stringify(b200));
    check('POST /telegram /dashboard: balasan dasbor terkirim', sent16.slice(before).some((m) => (m.text || '').startsWith('📊 DASHBOARD')));
    // /akun 2500 lewat webhook -> akun berubah di KV.
    await postTelegram({ update_id: 102, message: { chat: { id: 12345 }, text: '/akun 2500' } }, 'test-secret-123');
    const saved16c = JSON.parse(await kv16c.get('state:v1'));
    check('POST /telegram /akun 2500: akun tersimpan 2500 di KV', saved16c.account.balance === 2500, JSON.stringify(saved16c.account));
    check('POST /telegram /akun 2500: balasan konfirmasi terkirim', sent16.some((m) => (m.text || '').includes('Akun diatur: $2,500')));
    // /cek lewat webhook -> memakai lastRun (ada "Run terakhir").
    const beforeC = sent16.length;
    await postTelegram({ update_id: 103, message: { chat: { id: 12345 }, text: '/cek' } }, 'test-secret-123');
    check('POST /telegram /cek: dijawab + menyebut Run terakhir', sent16.slice(beforeC).some((m) => (m.text || '').startsWith('🔍 CEK BARUSAN') && (m.text || '').includes('Run terakhir:')));
    // Tombol inline akun:5000 lewat webhook -> akun 5000.
    await postTelegram({ update_id: 104, callback_query: { id: 'cq1', from: { id: 12345 }, message: { chat: { id: 12345 } }, data: 'akun:5000' } }, 'test-secret-123');
    const saved16d = JSON.parse(await kv16c.get('state:v1'));
    check('POST /telegram tombol akun:5000: akun tersimpan 5000', saved16d.account.balance === 5000, JSON.stringify(saved16d.account));
    // Chat lain lewat webhook tetap diabaikan.
    const beforeE = sent16.length;
    const rOther = await postTelegram({ update_id: 105, message: { chat: { id: 99999 }, text: '/status' } }, 'test-secret-123');
    const bOther = await rOther.json();
    check('POST /telegram chat lain: dijawab 0', bOther.answered === 0 && sent16.length === beforeE, JSON.stringify(bOther));
    // GET /telegram -> 405. Body bukan JSON -> 400.
    const r405 = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/telegram'), env16c);
    check('GET /telegram -> 405', r405.status === 405, `(status ${r405.status})`);
    const r400 = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'test-secret-123' }, body: 'bukan-json' }), env16c);
    check('POST /telegram body bukan JSON -> 400', r400.status === 400, `(status ${r400.status})`);
    // GET / menyebut webhookActive true.
    const res16 = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/'), env16c);
    const body16 = await res16.json();
    check('GET / webhookActive true setelah webhook aktif', body16.webhookActive === true);
    check('GET / menyebut webhook aktif di daftar perintah', String(body16.telegramCommands).includes('webhook aktif'));
  } finally {
    globalThis.fetch = realFetch;
  }
  // KV kosong -> webhook belum disiapkan (503).
  {
    const kvEmpty = new MockKV();
    const envEmpty = { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '12345', WATCHER_STATE: kvEmpty };
    const r503 = await workerDefault.fetch(new Request('https://candra-trading-bot.example.workers.dev/telegram', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'apa-pun' },
      body: JSON.stringify({ update_id: 1, message: { chat: { id: 12345 }, text: '/status' } }),
    }), envEmpty);
    check('POST /telegram KV kosong -> 503', r503.status === 503, `(status ${r503.status})`);
  }
}

console.log(`\nHasil: ${passed} lulus, ${failed} gagal`);
process.exit(failed ? 1 : 0);
