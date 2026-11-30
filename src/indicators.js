/**
 * indicators.js — MODUL INDIKATOR (murni, tanpa efek samping)
 * ============================================================
 * Versi Cloudflare Workers dari watcher/indicators.js — rumus SAMA
 * PERSIS, hanya diubah ke ES module (Workers tidak pakai
 * require/module.exports, dan tidak ada API Node di sini).
 *
 * Kontrak tiap indikator:
 *   indikator(input, period) => array nilai sejajar input, `null` untuk
 *   bar yang belum cukup data.
 *   - RSI / EMA / Z-Score : input = array close (number[])
 *   - ATR                 : input = array bar {open, high, low, close}
 *
 * TAMBAH INDIKATOR BARU (tanpa ubah core):
 *   1. Tulis fungsinya di bawah (lihat `customTemplate` sebagai contoh).
 *   2. Daftarkan di `INDICATORS` + aktifkan di `config.js`.
 *   3. Kalau indikator itu dipakai sinyal, panggil di `worker.js`.
 *   Tidak ada batas jumlah indikator seperti di TradingView gratis.
 */

export function calcRSI(closes, period = 14) {
  // Wilder's RSI.
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss += -d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function calcEMA(values, period) {
  // Seed = SMA dari `period` nilai pertama, lalu EMA standar.
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  out[period - 1] = sum / period;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function calcSMA(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function calcATR(bars, period = 14) {
  // bars: [{high, low, close}] chronological. Wilder's ATR.
  const out = new Array(bars.length).fill(null);
  if (bars.length <= period) return out;
  const tr = [0];
  for (let i = 1; i < bars.length; i++) {
    const hl = bars[i].high - bars[i].low;
    const hpc = Math.abs(bars[i].high - bars[i - 1].close);
    const lpc = Math.abs(bars[i].low - bars[i - 1].close);
    tr.push(Math.max(hl, hpc, lpc));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let atr = sum / period;
  out[period] = atr;
  for (let i = period + 1; i < bars.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }
  return out;
}

export function calcZScore(closes, period = 20) {
  // Z-Score: (close - MA20) / stddev20. Contoh indikator custom yang
  // sudah jadi — tinggal aktifkan di config kalau mau dipakai.
  // Entry contoh: SELL saat Z >= +2, BUY saat Z <= -2 (sesuai logika
  // "Candra Z-Score": ekstrem/SL di ±3.5).
  const out = new Array(closes.length).fill(null);
  if (closes.length < period) return out;
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const variance = slice.reduce((a, b) => a + (b - mean) * (b - mean), 0) / period;
    const sd = Math.sqrt(variance);
    out[i] = sd === 0 ? 0 : (closes[i] - mean) / sd;
  }
  return out;
}

// ---------- TEMPLATE indikator custom ----------
// Copy blok ini, ganti nama & isi, daftarkan di INDICATORS di bawah.
// export function calcNamaBaru(closes, period = 14) {
//   const out = new Array(closes.length).fill(null);
//   // ... hitung dari closes (dan/atau bars) ...
//   return out;
// }
export function customTemplate(closes, period = 14) {
  // Placeholder — JANGAN dipakai sinyal sebelum diisi rumusnya.
  // Return null semua supaya jelas belum diimplementasikan.
  return new Array(closes.length).fill(null);
}

// Registry: nama -> { fn, input: 'closes' | 'bars', defaultPeriod, kind: 'pane' | 'overlay' }
export const INDICATORS = {
  rsi:   { fn: calcRSI,      input: 'closes', defaultPeriod: 14, kind: 'pane' },
  ema:   { fn: calcEMA,      input: 'closes', defaultPeriod: 50, kind: 'overlay' },
  sma:   { fn: calcSMA,      input: 'closes', defaultPeriod: 20, kind: 'overlay' },
  atr:   { fn: calcATR,      input: 'bars',   defaultPeriod: 14, kind: 'pane' },
  zscore:{ fn: calcZScore,   input: 'closes', defaultPeriod: 20, kind: 'pane' },
  custom:{ fn: customTemplate, input: 'closes', defaultPeriod: 14, kind: 'pane' },
};
