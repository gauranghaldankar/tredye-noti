'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OceClient, aggregateBars, parseNaive } = require('../src/oce/client');
const { TredyeFlowService } = require('../src/service/flow-service');

const OCE = 'http://oce.test';

function jsonRes(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
function textRes(text, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text };
}

const NFO_CSV = [
  'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
  '111,1,INFY26DECFUT,"INFY",0,2099-12-29,0,0.1,400,FUT,NFO-FUT,NFO',
  '112,2,INFY27JANFUT,"INFY",0,2100-01-26,0,0.1,400,FUT,NFO-FUT,NFO',
].join('\n');
const NSE_CSV = [
  'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
  '408065,1594,INFY,"INFOSYS",0,,0,0.1,1,EQ,NSE,NSE',
].join('\n');

function tick(sym, token, extra = {}) {
  return {
    canonical_id: `NSE:${sym}`,
    instrument_token: token,
    last_price: 1100,
    volume: 5000,
    oi: 0,
    timestamp: '2026-12-16T06:33:47.235848+00:00',
    bid: 1099.9,
    ask: 1100,
    prev_close: 1000,
    ohlc: { open: 1010, high: 1110, low: 1005, close: 1000 },
    last_trade_time: '2026-12-16T12:03:47',
    ...extra,
  };
}

/** Routes fake fetch calls; records every URL for assertions. */
function makeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    for (const [match, handler] of routes) {
      if (url.includes(match)) return handler(url, init);
    }
    return jsonRes({ detail: 'not found' }, 404);
  };
  fn.calls = calls;
  return fn;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oce-test-'));
}

test('parseNaive: candle ts is UTC, tick last_trade_time is IST', () => {
  assert.equal(parseNaive('2026-12-16T03:45:00', 'Z'), Date.UTC(2026, 11, 16, 3, 45));
  assert.equal(parseNaive('2026-12-16T09:15:00', '+05:30'), Date.UTC(2026, 11, 16, 3, 45));
  // an explicit zone wins over the assumed one
  assert.equal(parseNaive('2026-12-16T03:45:00+00:00', '+05:30'), Date.UTC(2026, 11, 16, 3, 45));
  assert.equal(parseNaive('', 'Z'), 0);
});

test('aggregateBars: 3-minute bars align to the 09:15 IST open', () => {
  const t0 = Date.UTC(2026, 11, 16, 3, 45); // 09:15 IST
  const bars = [0, 1, 2, 3, 4].map(i => ({ ts: t0 + i * 60000, o: 10 + i, h: 12 + i, l: 9 + i, c: 11 + i, v: 100, oi: i }));
  const out = aggregateBars(bars, 3);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { ts: t0, o: 10, h: 14, l: 9, c: 13, v: 300, oi: 2 });
  assert.deepEqual(out[1], { ts: t0 + 3 * 60000, o: 13, h: 16, l: 12, c: 15, v: 200, oi: 4 });
  assert.equal(aggregateBars(bars, 1), bars);
});

test('fetchUniverse: drops the index tier and labels the most specific sector', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'NIFTY_IT.json'), JSON.stringify({ sector: 'NIFTY_IT', symbols: ['INFY'] }));
  fs.writeFileSync(path.join(dir, 'NIFTY_INFRA.json'), JSON.stringify({ sector: 'NIFTY_INFRA', symbols: ['INFY', 'LT'] }));
  const fetch = makeFetch([
    ['/api/fno-universe', () => jsonRes({ stocks: [
      { symbol: 'NIFTY', tier: 'index', lot_size: 75 },
      { symbol: 'INFY', tier: 'nifty50', lot_size: 400 },
      { symbol: 'LT', tier: 'top', lot_size: 150 },
      { symbol: 'ABB', tier: 'http_only', lot_size: 125 },
    ] })],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, sectorsDir: dir, instrumentsFile: path.join(dir, 'i.json') });
  const u = await c.fetchUniverse();
  assert.deepEqual(u.map(s => [s.symbol, s.sector]), [['INFY', 'IT'], ['LT', 'Infra'], ['ABB', 'Other']]);
  await c.fetchUniverse();
  assert.equal(fetch.calls.length, 1, 'universe is cached');
});

test('fetchQuotes: OCE ticks in batches of 100, normalized, no Kite call without credentials', async () => {
  const dir = tmpDir();
  const syms = Array.from({ length: 150 }, (_, i) => `S${i}`);
  const fetch = makeFetch([
    ['/api/live/ticks', url => {
      const ids = decodeURIComponent(new URL(url).searchParams.get('tokens')).split(',');
      const ticks = {};
      ids.forEach((id, i) => (ticks[id] = tick(id.slice(4), 1000 + i)));
      return jsonRes({ count: ids.length, ticks });
    }],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(dir, 'i.json'), kiteApiKey: '', kiteAccessToken: '' });
  const q = await c.fetchQuotes(syms);
  assert.equal(Object.keys(q).length, 150);
  assert.equal(fetch.calls.length, 2);
  assert.ok(fetch.calls.every(x => x.url.startsWith(OCE)), 'no Kite request without credentials');
  const s0 = q.S0;
  assert.equal(s0.ltp, 1100);
  assert.equal(s0.prev, 1000);
  assert.equal(s0.chg_pct, 10);
  assert.equal(s0.ltt, Date.UTC(2026, 11, 16, 6, 33, 47)); // 12:03:47 IST
  assert.equal(s0.lastTradeDate, '2026-12-16');
  assert.equal(s0.vwap, null);
  assert.equal(s0.imb, null);
  assert.equal(c.oceTokenBySymbol.get('S0'), 1000);
});

test('Kite enrichment: VWAP/depth/futures OI from one throttled quote round; 429 backs off', async () => {
  const dir = tmpDir();
  const keyFile = path.join(dir, 'key.txt');
  const tokFile = path.join(dir, 'tok.txt');
  fs.writeFileSync(keyFile, 'kitekey extra-ignored\n');
  fs.writeFileSync(tokFile, 'tok123\n');
  let quoteStatus = 200;
  const fetch = makeFetch([
    ['/api/live/ticks', () => jsonRes({ ticks: { 'NSE:INFY': tick('INFY', 408065) } })],
    ['/instruments/NSE', () => textRes(NSE_CSV)],
    ['/instruments/NFO', () => textRes(NFO_CSV)],
    ['api.kite.trade/quote', () =>
      quoteStatus !== 200
        ? jsonRes({ status: 'error' }, quoteStatus)
        : jsonRes({ status: 'success', data: {
            'NSE:INFY': { instrument_token: 408065, last_price: 1100, average_price: 1080.5, buy_quantity: 300, sell_quantity: 100,
              depth: { buy: [{ price: 1099.9, quantity: 10 }], sell: [{ price: 1100, quantity: 5 }] } },
            'NFO:INFY26DECFUT': { last_price: 1105, oi: 1000, ohlc: { close: 1002 }, last_trade_time: '2026-12-16 12:03:00' },
            'NFO:INFY27JANFUT': { last_price: 1110, oi: 200, ohlc: { close: 1004 }, last_trade_time: '2026-12-16 12:03:00' },
          } })],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(dir, 'i.json'), kiteApiKeyPath: keyFile, kiteAccessTokenPath: tokFile });
  const q = await c.fetchQuotes(['INFY']);
  const quoteCall = fetch.calls.find(x => x.url.includes('/quote?'));
  assert.ok(quoteCall, 'Kite quote called');
  assert.equal(quoteCall.headers.Authorization, 'token kitekey:tok123');
  assert.match(quoteCall.url, /i=NFO%3AINFY26DECFUT/);
  assert.equal(q.INFY.vwap, 1080.5);
  assert.equal(q.INFY.tbq, 300);
  assert.equal(q.INFY.depth.buy[0].price, 1099.9);
  assert.ok(q.INFY.imb > 0);
  const live = c.liveFuturesOi('INFY');
  assert.equal(live.oi, 1200);
  assert.equal(live.contracts.length, 2);

  // throttled: a second poll inside the interval reuses the enrichment
  const before = fetch.calls.filter(x => x.url.includes('/quote?')).length;
  const q2 = await c.fetchQuotes(['INFY']);
  assert.equal(fetch.calls.filter(x => x.url.includes('/quote?')).length, before);
  assert.equal(q2.INFY.vwap, 1080.5);

  // 429 → back off; the OCE quotes still arrive
  c.kiteLastQuoteAt = 0;
  quoteStatus = 429;
  const q3 = await c.fetchQuotes(['INFY']);
  assert.equal(q3.INFY.ltp, 1100);
  assert.ok(c.kiteBackoffUntil > Date.now());
});

test('Kite 403 waits for the token file to change, then retries', async () => {
  const dir = tmpDir();
  const tokFile = path.join(dir, 'tok.txt');
  fs.writeFileSync(tokFile, 'old');
  let status = 403;
  const fetch = makeFetch([
    ['/api/live/ticks', () => jsonRes({ ticks: { 'NSE:INFY': tick('INFY', 408065) } })],
    ['/instruments/', () => textRes(NSE_CSV)],
    ['api.kite.trade/quote', () => (status === 200 ? jsonRes({ data: {} }) : jsonRes({ error_type: 'TokenException' }, status))],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(dir, 'i.json'), kiteApiKey: 'k', kiteAccessTokenPath: tokFile });
  await c.fetchQuotes(['INFY']);
  assert.equal(c.kiteAuthFailed, true);
  assert.equal(c.hasKite(), false);

  // the daily refresh rewrites the token file
  fs.writeFileSync(tokFile, 'new');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(tokFile, future, future);
  status = 200;
  assert.equal(c.hasKite(), true);
  assert.equal(c._kiteCredentials().accessToken, 'new');
});

// OCE 30s rows: `volume` is the CUMULATIVE day volume at the bar. (OCE's own 1m endpoint takes
// MAX-MIN inside each minute, which drops the volume between minutes: ~half, measured against Kite.)
const THIRTY_SEC_ROWS = [
  // newest first, like OCE
  { ts: '2026-12-16T03:46:30', open: 12, high: 14, low: 11, close: 13, volume: 1600, oi: 0 },
  { ts: '2026-12-16T03:46:00', open: 11, high: 12, low: 10, close: 12, volume: 1300, oi: 0 },
  { ts: '2026-12-16T03:45:30', open: 10.5, high: 11, low: 10, close: 11, volume: 1100, oi: 0 },
  { ts: '2026-12-16T03:45:00', open: 10, high: 10.8, low: 9, close: 10.5, volume: 1000, oi: 0 },
  // 03:47 missing (no rows): its volume lands in 03:48, the next minute seen
  { ts: '2026-12-16T03:48:00', open: 13, high: 15, low: 12, close: 14, volume: 1900, oi: 0 },
];

test('fetchSessionCandles: 1-minute volume from consecutive 30s cumulative readings', async () => {
  const dir = tmpDir();
  const fetch = makeFetch([
    ['/api/live/ticks', () => jsonRes({ ticks: { 'NSE:INFY': tick('INFY', 408065) } })],
    ['/api/candles/408065', () => jsonRes({ data: THIRTY_SEC_ROWS })],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(dir, 'i.json') });
  const bars = await c.fetchSessionCandles('INFY', '2026-12-16', 'minutes', 1);
  const candleCall = fetch.calls.find(x => x.url.includes('/api/candles/'));
  assert.match(candleCall.url, /interval=30s/);
  assert.match(candleCall.url, /start=2026-12-16T03:45:00Z&end=2026-12-16T10:00:00Z/);
  const t = m => Date.UTC(2026, 11, 16, 3, m);
  assert.deepEqual(bars, [
    // first minute: the cumulative volume so far (includes the opening auction)
    { ts: t(45), o: 10, h: 11, l: 9, c: 11, v: 1100, oi: 0 },
    // 1600 - 1100, not MAX-MIN within the minute (1600 - 1300 = 300)
    { ts: t(46), o: 11, h: 14, l: 10, c: 13, v: 500, oi: 0 },
    { ts: t(48), o: 13, h: 15, l: 12, c: 14, v: 300, oi: 0 },
  ]);
});

test('fetchSessionCandles: 3-minute bars aggregate the corrected 1-minute volume', async () => {
  const dir = tmpDir();
  const fetch = makeFetch([
    ['/api/live/ticks', () => jsonRes({ ticks: { 'NSE:INFY': tick('INFY', 408065) } })],
    ['/api/candles/408065', () => jsonRes({ data: THIRTY_SEC_ROWS })],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(dir, 'i.json') });
  const bars = await c.fetchSessionCandles('INFY', '2026-12-16', 'minutes', 3);
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { ts: Date.UTC(2026, 11, 16, 3, 45), o: 10, h: 14, l: 9, c: 13, v: 1600, oi: 0 });
  assert.equal(bars[1].v, 300);
});

test('fetchDailyCandlesByKey: futures daily OI from Kite historical', async () => {
  const dir = tmpDir();
  const fetch = makeFetch([
    ['/instruments/NSE', () => textRes(NSE_CSV)],
    ['/instruments/NFO', () => textRes(NFO_CSV)],
    ['/instruments/historical/111/day', () => jsonRes({ data: { candles: [
      ['2026-12-15T00:00:00+0530', 1, 2, 0.5, 1.5, 100, 9000],
    ] } })],
  ]);
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(dir, 'i.json'), kiteApiKey: 'k', kiteAccessToken: 't' });
  const bars = await c.fetchDailyCandlesByKey('NFO:INFY26DECFUT', '2026-11-24', '2026-12-15');
  assert.equal(bars.length, 1);
  assert.equal(bars[0].oi, 9000);
  assert.match(fetch.calls.at(-1).url, /oi=1/);
});

test('OCE failure reads as disconnected for 30 s, then retries', async () => {
  const fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  const c = new OceClient({ baseUrl: OCE, fetch, instrumentsFile: path.join(tmpDir(), 'i.json') });
  assert.equal(c.isConnected(), true);
  await assert.rejects(c.fetchUniverse(), /OCE unreachable/);
  assert.equal(c.isConnected(), false);
  c.oceFailedAt = Date.now() - 31000;
  assert.equal(c.isConnected(), true);
});

test('service: provider oce without Tredye login polls the OCE universe live (not demo)', async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, '');
  const saved = { e: process.env.TREDYE_EMAIL, p: process.env.TREDYE_PASSWORD, c: process.env.TREDYE_COOKIE };
  delete process.env.TREDYE_EMAIL;
  delete process.env.TREDYE_PASSWORD;
  delete process.env.TREDYE_COOKIE;
  const fetch = makeFetch([
    ['/api/fno-universe', () => jsonRes({ stocks: [
      { symbol: 'NIFTY', tier: 'index' },
      { symbol: 'INFY', tier: 'nifty50' },
      { symbol: 'TCS', tier: 'nifty50' },
    ] })],
    ['/api/live/ticks', () => jsonRes({ ticks: {
      'NSE:INFY': tick('INFY', 408065),
      'NSE:TCS': tick('TCS', 2953217, { last_price: 950, prev_close: 1000 }),
    } })],
    ['/api/candles/', () => jsonRes({ data: [] })],
  ]);
  let svc;
  try {
    svc = new TredyeFlowService({
      dryRun: true,
      dbPath: path.join(dir, 'flow.sqlite'),
      envPath,
      marketProvider: 'oce',
      oce: { baseUrl: OCE, fetch, kiteApiKey: '', kiteAccessToken: '', instrumentsFile: path.join(dir, 'i.json') },
    });
    svc.client.hasCredentials = () => false;
    assert.equal(svc.getBrokerClient(), svc.oce);
    const out = await svc.runPollCycle();
    assert.equal(out.ok, true);
    assert.equal(svc.state.sourceMode, 'OCE_LIVE');
    assert.equal(svc.state.authStatus, 'OCE_NO_TREDYE');
    assert.equal(svc.state.orderflowMeta.asof, 0, 'not a Tredye snapshot');
    assert.deepEqual([...svc.state.stocksBySymbol.keys()].sort(), ['INFY', 'TCS']);
    assert.equal(svc.state.stocksBySymbol.get('TCS').chg_pct, -5);
    assert.equal(svc.isLiveSourceMode(), true, 'market-hours alert gate applies');
    assert.equal(svc.getPublicState().oce.provider, 'oce');

    // Tredye configured but failing (e.g. expired session): falls back to OCE, error kept aside
    svc.client.hasCredentials = () => true;
    svc.client.fetchOrderFlow = async () => {
      throw Object.assign(new Error('Not signed in to Tredye (HTTP 401)'), { status: 401 });
    };
    const fb = await svc.runPollCycle();
    assert.equal(fb.ok, true);
    assert.equal(svc.state.sourceMode, 'OCE_LIVE');
    assert.equal(svc.state.authStatus, 'AUTH_ERROR');
    assert.equal(svc.state.lastError, null);
    assert.match(svc.state.tredyeError, /HTTP 401/);

    // OCE down: the poll fails instead of silently showing demo data
    svc.oce.fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    svc.oce.universe = null;
    const down = await svc.runPollCycle();
    assert.equal(down.ok, false);
    assert.match(down.error, /Tredye.*OCE unreachable/);
  } finally {
    svc?.oce.stopWebSocket();
    svc?.store?.db?.close?.();
    for (const [k, v] of [['TREDYE_EMAIL', saved.e], ['TREDYE_PASSWORD', saved.p], ['TREDYE_COOKIE', saved.c]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
