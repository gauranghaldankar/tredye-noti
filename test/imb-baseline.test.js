'use strict';

/**
 * Book imbalance relative to the market. NSE total buy/sell quantities lean to the sell side for
 * most stocks regardless of direction (measured 2026-12-16: 77% of rising and 78% of falling F&O
 * stocks had imb < -2%), so the raw sign voted BEAR for ~80% of the universe. The check now
 * compares each stock with the universe median imbalance of the same poll.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateConfluence, scoreAndRankUniverse, universeImbBaseline } = require('../src/engine/flow');

const imbCheck = conf => conf.checks.find(c => c.key === 'imb');

/** 33 stocks with book imbalance spread evenly over -18..-8% (median -13, the sell-side lean). */
function universe(extra = []) {
  const base = Array.from({ length: 33 }, (_, i) => ({
    symbol: `S${i}`,
    ltp: 100,
    vwap: 100,
    poc: 100,
    buy_pct: 50,
    cvd: 0,
    chg_pct: 0,
    imb: -18 + (i % 11), // -18 .. -8, median -13
  }));
  return [...base, ...extra];
}

test('universeImbBaseline: median of normalized imbalance, only with enough stocks', () => {
  assert.equal(universeImbBaseline(universe()), -13);
  // fractions (-1..1) are normalized to percent first
  const frac = Array.from({ length: 25 }, (_, i) => ({ imb: -0.1 }));
  assert.equal(universeImbBaseline(frac), -10);
  // too few stocks with imbalance: no baseline (plain sign, as before)
  assert.equal(universeImbBaseline(universe().slice(0, 19)), 0);
  assert.equal(universeImbBaseline(universe().slice(0, 22)), -13); // even count: mean of the middle two
  assert.equal(universeImbBaseline([{ imb: null }, {}]), 0);
});

test('evaluateConfluence: imbalance is judged against the baseline', () => {
  const s = { ltp: 100, imb: -3 };
  // raw: -3% is bearish
  assert.equal(imbCheck(evaluateConfluence(s)).state, 'BEAR');
  // vs a -13% market lean it is 10 points more buy-heavy than usual: bullish
  const rel = evaluateConfluence(s, undefined, { imbBaseline: -13 });
  assert.equal(imbCheck(rel).state, 'BULL');
  assert.equal(imbCheck(rel).label, 'Book Imb > market');
  assert.equal(rel.imb, -3, 'raw imbalance kept for display');
  assert.equal(rel.imbRel, 10);
  // within the neutral band of the baseline
  assert.equal(imbCheck(evaluateConfluence({ ltp: 100, imb: -14 }, undefined, { imbBaseline: -13 })).state, 'NEUTRAL');
  assert.equal(imbCheck(evaluateConfluence({ ltp: 100, imb: -30 }, undefined, { imbBaseline: -13 })).state, 'BEAR');
});

test('scoreAndRankUniverse: the typical sell-side lean no longer votes BEAR', () => {
  const ranked = scoreAndRankUniverse(universe([
    // -2, not -1: |imb| <= 1 is read as a fraction (normalizeImbPct)
    { symbol: 'BUYHEAVY', ltp: 100, vwap: 100, poc: 100, buy_pct: 50, cvd: 0, imb: -2 },
    { symbol: 'SELLHEAVY', ltp: 100, vwap: 100, poc: 100, buy_pct: 50, cvd: 0, imb: -40 },
  ]));
  const state = sym => ranked.bySymbol[sym].checks.find(c => c.key === 'imb').state;
  assert.equal(state('BUYHEAVY'), 'BULL');
  assert.equal(state('SELLHEAVY'), 'BEAR');
  // a stock at the market's usual lean is neutral, not bearish
  assert.equal(state('S5'), 'NEUTRAL'); // imb -13
  const bearVotes = Object.values(ranked.bySymbol).filter(f => f.checks.find(c => c.key === 'imb')?.state === 'BEAR').length;
  assert.ok(bearVotes < 17, `imbalance BEAR votes ${bearVotes} of 35 (raw sign would give 35)`);
  assert.equal(ranked.bySymbol.BUYHEAVY.imb, -2, 'raw imb still reported');
  assert.equal(ranked.bySymbol.BUYHEAVY.imbRel, 11);
});

test('scoreAndRankUniverse: imbRelative:false keeps the raw sign', () => {
  const ranked = scoreAndRankUniverse(universe(), { imbRelative: false });
  assert.ok(Object.values(ranked.bySymbol).every(f => f.checks.find(c => c.key === 'imb').state === 'BEAR'));
});
