'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AggressorTracker } = require('../engine/aggressor');
const { getMarketStatus } = require('../market/hours');
const { computeOrderBookStats } = require('../market/quote-utils');
const { ZerodhaMcpClient } = require('../zerodha/mcp-client');

/**
 * OCE-backed market data, with Zerodha Kite (direct REST, read-only) filling the gaps.
 *
 * Implements the same market-data contract as UpstoxClient / ZerodhaMcpClient, so the flow
 * service can use it as one more provider ('oce'). Alerts only — this client never places orders.
 *
 * Where each input comes from, and why:
 *   - Stock universe ............ OCE GET /api/fno-universe (F&O stocks, index tier excluded),
 *                                 sectors from OCE's NSE sector-constituent cache files.
 *   - Live price / volume / L1 .. OCE GET /api/live/ticks (Redis, fed by OCE's own Kite WebSocket).
 *                                 Polled locally, so it costs no Kite rate limit.
 *   - Intraday candles .......... OCE GET /api/candles/{token}?interval=30s, built into 1-minute
 *                                 bars here, then 3/5-minute. Not OCE's own 1m: it computes volume
 *                                 as MAX-MIN of the cumulative volume inside each minute, which
 *                                 drops the volume traded between minutes (about half; median 51%
 *                                 per-bar error vs Kite minute candles). Rebuilding from 30s
 *                                 cumulative readings matched Kite to a 0.6% median error.
 *   - VWAP, depth, book totals .. Kite GET /quote — OCE ticks carry only best bid/ask.
 *   - Futures OI (live) ......... Kite GET /quote — OCE does not keep futures ticks in Redis.
 *   - Futures OI (daily history)  Kite GET /instruments/historical/{token}/day?oi=1.
 *   - Futures contract list ..... Kite instruments CSV (NSE + NFO).
 *
 * Kite credentials are READ from files another process keeps fresh (the daily token refresh),
 * never created here: a new Kite login would invalidate the access token OCE and the dashboard
 * are using. Kite calls are throttled (one quote round per `kiteQuoteMinIntervalMs`, default
 * 60 s) and back off on 429, because OCE itself spends the same API key's quote budget.
 */

const DEFAULT_OCE_URL = 'http://127.0.0.1:8020';
const KITE_API = 'https://api.kite.trade';
const OCE_TICKS_BATCH = 100; // OCE /api/live/ticks rejects more than 100 per request
const KITE_QUOTE_BATCH = 500; // Kite /quote accepts up to 500 instruments per request
const KITE_ENRICH_MAX_AGE_MS = 3 * 60000; // older VWAP/depth is dropped rather than shown as live
const SESSION_OPEN_UTC = '03:45:00'; // 09:15 IST
const SESSION_CLOSE_UTC = '10:00:00'; // 15:30 IST

// Most specific sector first: a stock in both NIFTY IT and NIFTY INFRA is labelled IT.
const SECTOR_PRIORITY = [
  'NIFTY_IT', 'NIFTY_PHARMA', 'NIFTY_AUTO', 'NIFTY_FMCG', 'NIFTY_METAL', 'NIFTY_REALTY',
  'NIFTY_MEDIA', 'NIFTY_PSU_BANK', 'NIFTY_PRIVATE_BANK', 'NIFTY_BANK', 'NIFTY_OIL_GAS',
  'NIFTY_ENERGY', 'NIFTY_HEALTHCARE', 'NIFTY_CONSUMER_DURABLES', 'NIFTY_INDIA_DEFENCE',
  'NIFTY_FIN_SERVICE', 'NIFTY_INFRA',
];
const SECTOR_LABELS = {
  NIFTY_IT: 'IT', NIFTY_PSU_BANK: 'PSU Bank', NIFTY_PRIVATE_BANK: 'Private Bank', NIFTY_BANK: 'Banking',
  NIFTY_OIL_GAS: 'Oil & Gas', NIFTY_FMCG: 'FMCG', NIFTY_FIN_SERVICE: 'Financial Services',
  NIFTY_CONSUMER_DURABLES: 'Consumer Durables', NIFTY_INDIA_DEFENCE: 'Defence',
};

function sectorLabel(key) {
  if (SECTOR_LABELS[key]) return SECTOR_LABELS[key];
  const s = key.replace(/^NIFTY_/, '').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function expandHome(p) {
  const s = String(p || '').trim();
  return s.startsWith('~') ? path.join(os.homedir(), s.slice(1)) : s;
}

/** OCE timestamps: naive ISO strings. Candle `ts` is UTC; tick `last_trade_time` is IST. */
function parseNaive(iso, assumeOffset) {
  const s = String(iso || '').trim();
  if (!s) return 0;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(s);
  return Date.parse(hasZone ? s : `${s}${assumeOffset}`) || 0;
}

/**
 * Groups ascending 1-minute bars into `minutes`-wide bars aligned to the 09:15 IST open
 * (09:15, 09:18, ... for 3-minute). Volume and OI: sum and last value.
 */
function aggregateBars(bars, minutes) {
  if (!(minutes > 1)) return bars;
  const width = minutes * 60000;
  const out = [];
  let cur = null;
  for (const b of bars) {
    const d = new Date(b.ts);
    const openMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 3, 45);
    const start = openMs + Math.floor((b.ts - openMs) / width) * width;
    if (!cur || cur.ts !== start) {
      cur = { ts: start, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, oi: b.oi };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      cur.oi = b.oi;
    }
  }
  return out;
}

class OceClient {
  constructor(options = {}) {
    const env = process.env;
    this.provider = 'oce';
    this.baseUrl = String(options.baseUrl || env.OCE_API_URL || DEFAULT_OCE_URL).trim().replace(/\/+$/, '');
    this.oceApiKey = String(options.oceApiKey ?? env.OCE_API_KEY ?? '').trim();
    this.sectorsDir = expandHome(options.sectorsDir ?? env.OCE_SECTORS_DIR ?? '');

    // Kite credentials: a value, or a file another process keeps fresh (re-read when it changes)
    this.kiteApiKeyValue = String(options.kiteApiKey ?? env.KITE_API_KEY ?? '').trim();
    this.kiteApiKeyPath = expandHome(options.kiteApiKeyPath ?? env.KITE_API_KEY_PATH ?? '');
    this.kiteAccessTokenValue = String(options.kiteAccessToken ?? env.KITE_ACCESS_TOKEN ?? '').trim();
    this.kiteAccessTokenPath = expandHome(options.kiteAccessTokenPath ?? env.KITE_ACCESS_TOKEN_PATH ?? '');
    this._secretCache = new Map();

    this.fetch = options.fetch || globalThis.fetch;
    this.pollIntervalMs = Math.max(1000, Number(options.pollIntervalMs || env.OCE_POLL_MS || 3000));
    this.kiteQuoteMinIntervalMs = Math.max(5000, Number(options.kiteQuoteMinIntervalMs || env.KITE_QUOTE_MIN_INTERVAL_MS || 60000));
    this.instrumentsFile = options.instrumentsFile || path.join(process.cwd(), 'data', 'oce-instruments-map.json');

    // instrument maps — shape shared with ZerodhaMcpClient, whose helpers read them (see bottom)
    this.instrumentBySymbol = new Map();
    this.symbolByInstrumentKey = new Map();
    this.futuresBySymbol = new Map();
    this.futureTicks = new Map();
    this.instrumentsLoadedAt = 0;
    this.useMcpInstrumentsOnly = false;
    this.oceTokenBySymbol = new Map(); // from OCE ticks; equity candles need only this

    this.kiteBySymbol = new Map(); // latest Kite enrichment per equity: { at, vwap, tbq, tsq, imb, book_buy_pct, depth }
    this.kiteLastQuoteAt = 0;
    this.kiteBackoffUntil = 0;
    this.kiteAuthFailed = false;
    this.kiteLastError = null;
    this._kiteInFlight = null;

    this.universe = null;
    this.universeAt = 0;

    this.oceOk = null; // null = not tried yet; false after a failed OCE call
    this.oceFailedAt = 0;
    this.lastError = null;
    this.lastTickAt = 0;
    this.marketStatus = null;
    this.userProfile = null;

    this.aggressor = new AggressorTracker({ minSamples: 20 });
    this.wsConnected = false;
    this.wsWantedSymbols = [];
    this.onTickCallback = null;
    this._streamTimer = null;
    this._streamActive = false;
    this._streamInFlight = false;

    this.loadCachedInstruments();
  }

  // ── credentials ────────────────────────────────────────────────────────────

  _readSecretFile(file, firstTokenOnly) {
    if (!file) return '';
    try {
      const st = fs.statSync(file);
      const hit = this._secretCache.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs) return hit.value;
      const text = fs.readFileSync(file, 'utf8').trim();
      const value = firstTokenOnly ? text.split(/\s+/)[0] || '' : text;
      this._secretCache.set(file, { mtimeMs: st.mtimeMs, value });
      // a refreshed token file is a fresh chance after a 403
      if (hit) this.kiteAuthFailed = false;
      return value;
    } catch {
      return '';
    }
  }

  _kiteCredentials() {
    const apiKey = this.kiteApiKeyValue || this._readSecretFile(this.kiteApiKeyPath, true);
    const accessToken = this.kiteAccessTokenValue || this._readSecretFile(this.kiteAccessTokenPath, false);
    return { apiKey, accessToken };
  }

  hasKite() {
    const { apiKey, accessToken } = this._kiteCredentials();
    return Boolean(apiKey && accessToken) && !this.kiteAuthFailed;
  }

  // ── contract: status ───────────────────────────────────────────────────────

  isConfigured() {
    return Boolean(this.baseUrl);
  }

  /**
   * Connected while OCE answers. Kite is optional enrichment and does not gate this. After a
   * failed OCE call it reads as disconnected for 30 s, then the next caller simply tries again
   * (OCE restarts daily at 09:05, so a failure is usually temporary).
   */
  isConnected() {
    if (!this.isConfigured()) return false;
    return this.oceOk !== false || Date.now() - this.oceFailedAt > 30000;
  }

  getStatus() {
    const creds = this._kiteCredentials();
    return {
      provider: this.provider,
      configured: this.isConfigured(),
      connected: this.isConnected(),
      oceUrl: this.baseUrl,
      oceOk: this.oceOk,
      feedMode: 'oce_poll',
      pollIntervalMs: this.pollIntervalMs,
      kite: {
        hasApiKey: Boolean(creds.apiKey),
        hasAccessToken: Boolean(creds.accessToken),
        authFailed: this.kiteAuthFailed,
        lastQuoteAt: this.kiteLastQuoteAt || null,
        backoffUntil: this.kiteBackoffUntil > Date.now() ? this.kiteBackoffUntil : null,
        lastError: this.kiteLastError,
      },
      universeSize: this.universe?.length || 0,
      sectorsDir: this.sectorsDir || null,
      wsConnected: this.wsConnected,
      lastTickAt: this.lastTickAt || null,
      instrumentsMapped: this.instrumentBySymbol.size,
      futuresMapped: this.futuresBySymbol.size,
      futuresLive: this.futureTicks.size,
      marketStatus: this.marketStatus,
      lastError: this.lastError,
    };
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────

  async _oceGet(pathAndQuery) {
    const headers = { Accept: 'application/json' };
    if (this.oceApiKey) headers['x-api-key'] = this.oceApiKey;
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}${pathAndQuery}`, { headers });
    } catch (err) {
      this.oceOk = false;
      this.oceFailedAt = Date.now();
      this.lastError = `OCE unreachable at ${this.baseUrl}: ${err.message}`;
      throw Object.assign(new Error(this.lastError), { status: 0 });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`OCE HTTP ${res.status} on ${pathAndQuery.split('?')[0]}: ${text.slice(0, 140)}`);
      err.status = res.status;
      // a 404 is an answer (e.g. unknown symbol); a 5xx means OCE itself is unwell
      if (res.status >= 500) {
        this.oceOk = false;
        this.oceFailedAt = Date.now();
      }
      this.lastError = err.message;
      throw err;
    }
    this.oceOk = true;
    return res.json();
  }

  async _kiteGet(pathAndQuery, { asText = false } = {}) {
    const { apiKey, accessToken } = this._kiteCredentials();
    if (!apiKey || !accessToken) throw Object.assign(new Error('Kite credentials not configured'), { status: 401 });
    const res = await this.fetch(`${KITE_API}${pathAndQuery}`, {
      headers: { 'X-Kite-Version': '3', Authorization: `token ${apiKey}:${accessToken}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Kite HTTP ${res.status} on ${pathAndQuery.split('?')[0]}: ${text.slice(0, 140)}`);
      err.status = res.status;
      if (res.status === 429) this.kiteBackoffUntil = Date.now() + 5 * 60000;
      // 403 TokenException: today's token is not valid (yet); wait for the token file to change
      if (res.status === 403) this.kiteAuthFailed = true;
      this.kiteLastError = err.message;
      throw err;
    }
    this.kiteLastError = null;
    return asText ? res.text() : res.json();
  }

  // ── universe ───────────────────────────────────────────────────────────────

  _loadSectorMap() {
    const bySymbol = new Map();
    if (!this.sectorsDir) return bySymbol;
    const rank = key => {
      const i = SECTOR_PRIORITY.indexOf(key);
      return i < 0 ? SECTOR_PRIORITY.length : i;
    };
    let files = [];
    try {
      files = fs.readdirSync(this.sectorsDir).filter(f => f.endsWith('.json'));
    } catch {
      return bySymbol;
    }
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.sectorsDir, f), 'utf8'));
        const key = String(data.sector || f.replace(/\.json$/, ''));
        for (const sym of data.symbols || []) {
          const prev = bySymbol.get(sym);
          if (!prev || rank(key) < rank(prev)) bySymbol.set(sym, key);
        }
      } catch {
        // skip an unreadable sector file
      }
    }
    return bySymbol;
  }

  /**
   * The F&O stock universe as minimal Tredye-shaped stock rows ({ symbol, name, sector }).
   * Prices, flow and OI are filled later by quotes, the tape and futures OI. Cached 6 hours.
   */
  async fetchUniverse({ force = false } = {}) {
    if (!force && this.universe && Date.now() - this.universeAt < 6 * 3600000) return this.universe;
    const body = await this._oceGet('/api/fno-universe');
    const sectors = this._loadSectorMap();
    const rows = (body?.stocks || [])
      .filter(s => s?.symbol && s.tier !== 'index')
      .map(s => {
        const key = sectors.get(s.symbol);
        return { symbol: s.symbol, name: s.symbol, sector: key ? sectorLabel(key) : 'Other', lot_size: s.lot_size ?? null };
      });
    if (rows.length) {
      this.universe = rows;
      this.universeAt = Date.now();
    }
    return rows;
  }

  // ── instruments (futures list for Kite) ───────────────────────────────────

  async ensureInstruments(force = false) {
    const ttlMs = 18 * 3600 * 1000;
    if (!force && this.futuresBySymbol.size > 50 && Date.now() - this.instrumentsLoadedAt < ttlMs) return;
    if (!this.hasKite()) return;
    try {
      const [nse, nfo] = await Promise.all([
        this._kiteGet('/instruments/NSE', { asText: true }),
        this._kiteGet('/instruments/NFO', { asText: true }),
      ]);
      const nseRecords = this._parseKiteInstrumentsCsv(nse);
      const nfoRecords = this._parseKiteInstrumentsCsv(nfo).filter(r => String(r.instrument_type).toUpperCase() === 'FUT');
      if (nseRecords.length > 0) {
        this.instrumentBySymbol.clear();
        this.symbolByInstrumentKey.clear();
        this.futuresBySymbol.clear();
        this._ingestInstrumentRecords(nseRecords);
        this._ingestInstrumentRecords(nfoRecords);
        this.instrumentsLoadedAt = Date.now();
        this._saveInstrumentsCache();
      }
    } catch {
      // keep the cached map; futures OI is simply absent until this succeeds
    }
  }

  _equityToken(sym) {
    return this.oceTokenBySymbol.get(sym) || this.getInstrumentToken(sym) || null;
  }

  // ── quotes ─────────────────────────────────────────────────────────────────

  async _fetchOceTicks(symbols) {
    const out = {};
    for (let i = 0; i < symbols.length; i += OCE_TICKS_BATCH) {
      const batch = symbols.slice(i, i + OCE_TICKS_BATCH);
      const ids = batch.map(s => encodeURIComponent(`NSE:${s}`)).join(',');
      const body = await this._oceGet(`/api/live/ticks?tokens=${ids}`);
      for (const [id, t] of Object.entries(body?.ticks || {})) {
        const sym = id.replace(/^NSE:/, '');
        if (t?.instrument_token) this.oceTokenBySymbol.set(sym, Number(t.instrument_token));
        out[sym] = t;
      }
    }
    return out;
  }

  _normalizeOceTick(sym, t) {
    const ltp = Number(t?.last_price || 0);
    if (!ltp) return null;
    const ohlc = t.ohlc || {};
    const prev = Number(t.prev_close || ohlc.close || 0) || ltp;
    const ltt = parseNaive(t.last_trade_time, '+05:30');
    const q = {
      symbol: sym,
      instrumentKey: `NSE:${sym}`,
      ltp,
      prev,
      chg_pct: prev > 0 ? Number((((ltp - prev) / prev) * 100).toFixed(2)) : 0,
      open: Number(ohlc.open || ltp),
      high: Number(ohlc.high || ltp),
      low: Number(ohlc.low || ltp),
      volume: Number(t.volume || 0),
      vwap: null,
      oi: null,
      tbq: 0,
      tsq: 0,
      book_buy_pct: null,
      imb: null,
      depth: null,
      bid: Number(t.bid) || null,
      ask: Number(t.ask) || null,
      ltt,
      lastTradeDate: ltt ? new Date(ltt + 5.5 * 3600000).toISOString().slice(0, 10) : '',
      ts: ltt || parseNaive(t.timestamp, '+05:30') || Date.now(),
    };
    // overlay the last Kite quote (VWAP, book) while it is fresh
    const k = this.kiteBySymbol.get(sym);
    if (k && Date.now() - k.at < KITE_ENRICH_MAX_AGE_MS) {
      q.vwap = k.vwap;
      q.tbq = k.tbq;
      q.tsq = k.tsq;
      q.book_buy_pct = k.book_buy_pct;
      q.imb = k.imb;
      q.depth = k.depth;
    }
    return q;
  }

  /**
   * One throttled Kite quote round for the equities (VWAP, depth, book totals) and their
   * near + next futures (live OI). Returns how many futures were refreshed; never throws.
   */
  async _refreshKiteQuotes(symbols) {
    if (this._kiteInFlight) return this._kiteInFlight;
    const now = Date.now();
    if (!this.hasKite() || now < this.kiteBackoffUntil || now - this.kiteLastQuoteAt < this.kiteQuoteMinIntervalMs) return 0;
    this.kiteLastQuoteAt = now;
    this._kiteInFlight = (async () => {
      try {
        await this.ensureInstruments();
        const futSymByKey = new Map();
        for (const sym of symbols) for (const f of this.activeFutures(sym, now)) futSymByKey.set(f.key, sym);
        const keys = [...symbols.map(s => `NSE:${s}`), ...futSymByKey.keys()];
        let futCount = 0;
        for (let i = 0; i < keys.length; i += KITE_QUOTE_BATCH) {
          // Kite's quote limit is 1 request a second; stay under it between batches
          if (i > 0) await new Promise(r => setTimeout(r, 1100));
          const batch = keys.slice(i, i + KITE_QUOTE_BATCH);
          const body = await this._kiteGet(`/quote?${batch.map(k => `i=${encodeURIComponent(k)}`).join('&')}`);
          const at = Date.now();
          for (const [key, val] of Object.entries(body?.data || {})) {
            if (!val) continue;
            const futSym = futSymByKey.get(key);
            if (futSym) {
              const oi = Number(val.oi);
              if (Number.isFinite(oi) && oi > 0) {
                this.futureTicks.set(key, {
                  sym: futSym,
                  oi,
                  ltp: Number(val.last_price) || null,
                  cp: Number(val.ohlc?.close) || null,
                  ts: Date.parse(val.last_trade_time || val.timestamp || '') || at,
                });
                futCount++;
              }
              continue;
            }
            const sym = key.replace(/^NSE:/, '');
            const tbq = Number(val.buy_quantity || 0);
            const tsq = Number(val.sell_quantity || 0);
            const { bookBuyPct, imb } = computeOrderBookStats(tbq, tsq);
            const depth = val.depth
              ? {
                  buy: (val.depth.buy || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity) })),
                  sell: (val.depth.sell || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity) })),
                }
              : null;
            this.kiteBySymbol.set(sym, { at, vwap: Number(val.average_price || 0) || null, tbq, tsq, imb, book_buy_pct: bookBuyPct, depth });
          }
        }
        return futCount;
      } catch {
        return 0; // status kept in kiteLastError / kiteAuthFailed / kiteBackoffUntil
      } finally {
        this._kiteInFlight = null;
      }
    })();
    return this._kiteInFlight;
  }

  async fetchQuotes(symbols = []) {
    const syms = [...new Set(symbols.map(s => String(s || '').toUpperCase().trim()).filter(Boolean))];
    if (!syms.length) return {};
    await this._refreshKiteQuotes(syms);
    const ticks = await this._fetchOceTicks(syms);
    const out = {};
    for (const [sym, t] of Object.entries(ticks)) {
      const q = this._normalizeOceTick(sym, t);
      if (q) out[sym] = q;
    }
    this.lastTickAt = Date.now();
    this.lastError = null;
    return out;
  }

  // ── candles ────────────────────────────────────────────────────────────────

  _normalizeOceCandles(rows) {
    return (rows || [])
      .map(r => ({
        ts: parseNaive(r.ts, 'Z'),
        o: Number(r.open),
        h: Number(r.high),
        l: Number(r.low),
        c: Number(r.close),
        v: Number(r.volume || 0),
        oi: Number(r.oi || 0),
      }))
      .filter(b => b.ts > 0 && b.o > 0 && b.c > 0)
      .sort((a, b) => a.ts - b.ts);
  }

  /**
   * 1-minute bars from OCE 30s rows, whose `volume` is the cumulative day volume. A minute's
   * volume = its last cumulative reading minus the previous minute's last reading (the first
   * minute keeps its cumulative, i.e. it includes the opening auction). A minute with no rows is
   * absent and its volume lands in the next minute seen; a cumulative that goes backwards counts 0.
   */
  _minuteBarsFrom30s(rows) {
    const out = [];
    let cur = null;
    let prevCum = 0;
    const close = () => {
      if (!cur) return;
      cur.v = Math.max(0, cur.cum - prevCum);
      prevCum = Math.max(prevCum, cur.cum);
      delete cur.cum;
      out.push(cur);
    };
    for (const b of this._normalizeOceCandles(rows)) {
      const minute = Math.floor(b.ts / 60000) * 60000;
      if (!cur || cur.ts !== minute) {
        close();
        cur = { ts: minute, o: b.o, h: b.h, l: b.l, c: b.c, v: 0, oi: b.oi, cum: b.v };
      } else {
        cur.h = Math.max(cur.h, b.h);
        cur.l = Math.min(cur.l, b.l);
        cur.c = b.c;
        cur.oi = b.oi;
        cur.cum = Math.max(cur.cum, b.v);
      }
    }
    close();
    return out;
  }

  async _ensureEquityToken(sym) {
    let token = this._equityToken(sym);
    if (!token) {
      await this._fetchOceTicks([sym]).catch(() => null);
      token = this._equityToken(sym);
    }
    return token;
  }

  async fetchSessionCandles(symbol, day, unit = 'minutes', interval = 1) {
    if (!this.isConfigured()) return null;
    const sym = String(symbol || '').toUpperCase().trim();
    const token = await this._ensureEquityToken(sym);
    if (!token) return null;
    // a full session is at most 750 rows of 30s
    const q = `interval=30s&limit=1000&start=${day}T${SESSION_OPEN_UTC}Z&end=${day}T${SESSION_CLOSE_UTC}Z`;
    const body = await this._oceGet(`/api/candles/${token}?${q}`);
    const minutes = String(unit).startsWith('hour') ? Number(interval) * 60 : Number(interval) || 1;
    return aggregateBars(this._minuteBarsFrom30s(body?.data), minutes);
  }

  async fetchIntradayCandles(symbol, unit = 'minutes', interval = 3) {
    const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
    return this.fetchSessionCandles(symbol, today, unit, interval);
  }

  /** Today's candles, or the latest session's within the last 10 days when today has none. */
  async fetchOneDayCandles(symbol, interval = 5) {
    const sym = String(symbol || '').toUpperCase().trim();
    if (!sym) return null;
    for (let back = 0; back <= 10; back++) {
      const day = new Date(Date.now() + 5.5 * 3600000 - back * 86400000).toISOString().slice(0, 10);
      const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const bars = await this.fetchSessionCandles(sym, day, 'minutes', interval).catch(() => null);
      if (bars && bars.length) return bars;
    }
    return null;
  }

  async fetchOneDayCandlesBatch(symbols = [], interval = 5, { concurrency = 4 } = {}) {
    const out = new Map();
    const unique = [...new Set(symbols.map(s => String(s || '').toUpperCase().trim()).filter(Boolean))];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), unique.length) }, async () => {
      while (cursor < unique.length) {
        const sym = unique[cursor++];
        const bars = await this.fetchOneDayCandles(sym, interval);
        if (bars && bars.length) out.set(sym, bars);
      }
    });
    await Promise.all(workers);
    return out;
  }

  /** Daily candles with OI for a futures contract key (NFO:...) — from Kite; OCE has no futures. */
  async fetchDailyCandlesByKey(key, from, to) {
    if (!this.hasKite()) return null;
    await this.ensureInstruments();
    const token = this.getInstrumentToken(key);
    if (!token) return null;
    const q = `from=${from}+00:00:00&to=${to}+23:59:59&oi=1`;
    const body = await this._kiteGet(`/instruments/historical/${token}/day?${q}`);
    return this.normalizeRawCandles(body?.data?.candles || []);
  }

  // ── live stream (polled; OCE has no push API) ──────────────────────────────

  async startWebSocket(symbols = [], onTick) {
    if (!this.isConnected()) return false;
    this.onTickCallback = onTick;
    this.wsWantedSymbols = [...new Set(symbols.map(s => String(s || '').toUpperCase().trim()).filter(Boolean))];
    if (!this.wsWantedSymbols.length) return false;
    this.stopWebSocket(false);
    this._streamActive = true;
    this.wsConnected = true;
    this._pollStreamOnce().catch(() => {});
    return true;
  }

  async _pollStreamOnce() {
    if (!this._streamActive || this._streamInFlight) return;
    this._streamInFlight = true;
    try {
      this.marketStatus = getMarketStatus();
      const futCount = await this._refreshKiteQuotes(this.wsWantedSymbols);
      const raw = await this._fetchOceTicks(this.wsWantedSymbols);
      const ticks = {};
      for (const [sym, t] of Object.entries(raw)) {
        const q = this._normalizeOceTick(sym, t);
        if (!q) continue;
        // OCE ticks carry best bid/ask, which is all the quote rule needs
        const aggr = this.aggressor.update(sym, { ltp: q.ltp, vtt: q.volume || null, bid: q.bid, ask: q.ask, ts: q.ts });
        ticks[sym] = {
          ...q,
          vwap: q.vwap || undefined,
          aggr_buy_pct: aggr?.reliable ? aggr.buyPct : undefined,
          aggr_delta: aggr?.reliable ? aggr.delta : undefined,
          aggr_samples: aggr?.samples,
          aggr_coverage_pct: aggr?.coveragePct,
          book_buy_pct: q.book_buy_pct ?? undefined,
          imb: q.imb ?? undefined,
          depth: q.depth || undefined,
        };
      }
      const count = Object.keys(ticks).length;
      if (count > 0) this.lastTickAt = Date.now();
      if ((count > 0 || futCount > 0) && typeof this.onTickCallback === 'function') {
        this.onTickCallback(ticks, this.marketStatus, { futures: futCount });
      }
    } catch {
      // lastError / oceOk already set; the next round retries
    } finally {
      this._streamInFlight = false;
      if (this._streamActive) {
        const open = Boolean(getMarketStatus().open);
        const delay = open ? this.pollIntervalMs : Math.max(this.pollIntervalMs, 60000);
        this._streamTimer = setTimeout(() => this._pollStreamOnce().catch(() => {}), delay);
      }
    }
  }

  stopWebSocket(clearWanted = true) {
    this._streamActive = false;
    clearTimeout(this._streamTimer);
    this._streamTimer = null;
    this.wsConnected = false;
    if (clearWanted) this.wsWantedSymbols = [];
  }
}

// Reuse ZerodhaMcpClient's instrument-map and Kite-response helpers rather than copying them.
// They are pure functions of the instance maps declared in the constructor above
// (instrumentBySymbol, symbolByInstrumentKey, futuresBySymbol, futureTicks, instrumentsFile,
// instrumentsLoadedAt) and make no MCP calls.
for (const name of [
  'loadCachedInstruments',
  '_saveInstrumentsCache',
  '_ingestInstrumentRecords',
  '_parseKiteInstrumentsCsv',
  '_resolveEffectiveSymbol',
  'getInstrumentKey',
  'getInstrumentToken',
  'activeFutures',
  'liveFuturesOi',
  'normalizeRawCandles',
]) {
  OceClient.prototype[name] = ZerodhaMcpClient.prototype[name];
}

module.exports = { OceClient, aggregateBars, parseNaive, DEFAULT_OCE_URL };
