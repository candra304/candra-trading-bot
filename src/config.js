/**
 * config.js — SATU TEMPAT untuk pair + indikator aktif + aturan strategi.
 * ======================================================================
 * Versi Cloudflare Workers dari watcher/config.js — isi SAMA PERSIS,
 * hanya diubah ke ES module (Workers tidak pakai require/module.exports).
 * Tambah pair / indikator = edit file ini saja, JANGAN edit worker.js.
 *
 * PAIRS: `symbol` = kode di biquote.io, `label` = yang tampil di chart &
 * pesan Telegram, `decimals` = jumlah desimal harga.
 *   - US100 TIDAK ADA di biquote ("No tick data available for 'US100'",
 *     dicek 2026-11-30). Gantinya USTEC (US Tech 100 Index) — label
 *     tampil "US100 (USTEC)" di pesan Telegram, kode API pakai USTEC.
 *
 * STRATEGI v1 (sama untuk semua pair):
 *   RSI14 M5 cross 30/70 + filter EMA50 H1, sesi 15:00–03:00 WIB,
 *   SL 1x ATR14, TP RR 1.5, exit RSI 50, max hold 48 bar.
 *   ⚠️ Tervalidasi hanya untuk XAUUSD. US100 (USTEC) & USDCHF v1
 *   BELUM tervalidasi — forward-test terpisah sebelum live.
 */

export const PAIRS = [
  {
    symbol: 'XAUUSD', label: 'XAUUSD', decimals: 2,
    // lotBasis 'gold': standar MT5/cTrader — 1 lot = 100 oz, 0.01 lot = 1 oz,
    // gerak $1 = $100 per lot / $1 per 0.01 lot.
    lotBasis: 'gold',
    indicators: [
      { name: 'rsi', period: 14, use: 'signal' },
      { name: 'ema', period: 50, timeframe: '1h', use: 'signal' },
      { name: 'atr', period: 14, use: 'signal' },
    ],
  },
  {
    symbol: 'USTEC', label: 'US100', decimals: 2,
    // lotBasis 'index': standar MT5/cTrader — 1 lot = $1 per poin
    // (contract size 1). Catatan: sebagian broker pakai contract size 10
    // ($10 per poin per lot) — kalau broker Candra begitu, kabari untuk diubah.
    lotBasis: 'index',
    indicators: [
      { name: 'rsi', period: 14, use: 'signal' },
      { name: 'ema', period: 50, timeframe: '1h', use: 'signal' },
      { name: 'atr', period: 14, use: 'signal' },
      // Contoh tambah indikator (info dulu, bukan sinyal):
      // { name: 'zscore', period: 20, use: 'info' },
    ],
  },
  {
    symbol: 'USDCHF', label: 'USDCHF', decimals: 5,
    // lotBasis 'forex': standar MT5/cTrader — 1 lot = 100.000 unit base
    // (USD), pip 0.0001, nilai pip per lot = $10 / harga USDCHF.
    lotBasis: 'forex',
    indicators: [
      { name: 'rsi', period: 14, use: 'signal' },
      { name: 'ema', period: 50, timeframe: '1h', use: 'signal' },
      { name: 'atr', period: 14, use: 'signal' },
    ],
  },
];

// Akun default untuk hitung lot (diubah lewat perintah Telegram /akun dan /risk).
export const DEFAULT_ACCOUNT = { balance: 1000, riskPct: 1 };

export const STRATEGY = {
  rsiPeriod: 14,
  rsiBuyBelow: 30,
  rsiSellAbove: 70,
  rsiExit: 50,
  emaPeriod: 50,
  emaTimeframe: '1h',
  atrPeriod: 14,
  atrSlMultiplier: 1,    // SL = 1x ATR
  tpRr: 1.5,              // TP = RR 1.5
  maxHoldBars: 48,        // max hold 48 bar M5
  sessionStartHour: 15,   // 15:00 WIB
  sessionEndHour: 3,      // sampai 03:00 WIB
};
