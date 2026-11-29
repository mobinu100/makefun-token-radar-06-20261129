// Token launch radar for make.fun token-radar-01 (radar-6).
// Reads the sealed DefiLlama snapshot, fits a size curve from protocols
// that already trade, and ranks the pre-token protocols by implied value.
// Every number below is computed from the snapshot at run time; nothing
// about any single protocol is hard-coded. Two runs write identical bytes.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const ROOT = dirname(fileURLToPath(import.meta.url));
const AS_OF = '2026-11-14';
const AS_OF_MS = Date.parse(AS_OF + 'T00:00:00.000Z');
const DAY_MS = 86400000;

interface Proto {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snap {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const log10 = (v: number): number => Math.log10(v);
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
};
const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
};
const money = (v: number): number => Math.max(1, Math.round(v));
const usd = (v: number): string => {
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
  return '$' + v.toFixed(0);
};

function argsOf(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const eq = key.indexOf('=');
      if (eq >= 0) out[key.slice(0, eq)] = key.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) out[key] = argv[++i]!;
      else out[key] = 'true';
    }
  }
  return out;
}

// A name that is a versioned listing of another protocol, or a wrapped /
// staked product of a token that already trades, is not a launch candidate.
const VERSIONED = /(?:^|[\s\-_])v?\d+(?:\.\d+)+\s*$|[\s\-_]v\d+\s*$/i;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_NAME = /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)\b/i;
// Comps drop only bridges: a bridge's token (where it has one) is priced on
// flow, not on the TVL it holds, so it would bend the size curve.
const COMPS_EXCLUDED_CATS = new Set(['Bridge', 'Canonical Bridge']);
// Set-aside classes are never ranked: exchanges, versioned listings and
// wrapped or staked products of tokens that already trade, and the
// categories the watchlist rule itself leaves out. They are counted and
// explained on the dashboard instead of ranked.
const SETASIDE_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

function isVersioned(name: string): boolean {
  return VERSIONED.test(name);
}
function isWrappedProduct(name: string): boolean {
  return WRAPPED_WORD.test(name);
}
function isSetAside(p: Proto): boolean {
  if (p.category !== null && SETASIDE_CATS.has(p.category)) return true;
  if (isVersioned(p.name) || isWrappedProduct(p.name)) return true;
  if (EXCHANGE_NAME.test(p.name)) return true;
  return false;
}
function ageYears(p: Proto): number | null {
  if (!p.listed_at) return null;
  const t = Date.parse(p.listed_at + 'T00:00:00.000Z');
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (AS_OF_MS - t) / (365.25 * DAY_MS));
}
function ageBucket(age: number | null): string {
  if (age === null) return 'unknown';
  if (age < 1) return '0-1y';
  if (age < 2) return '1-2y';
  if (age < 3) return '2-3y';
  return '3y+';
}

interface Fit {
  intercept: number;
  slope: number;
  n: number;
  r2: number;
}

function olsFit(xs: number[], ys: number[]): Fit {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  return { intercept, slope, n, r2 };
}

function curveValue(fit: Fit, tvl: number): number {
  return Math.pow(10, fit.intercept + fit.slope * log10(Math.max(1, tvl)));
}

// ---------------------------------------------------------------- comps

interface Comp {
  slug: string;
  tvl: number;
  mcap: number;
  x: number;
  y: number;
}

function cleanComps(protocols: Proto[]): Comp[] {
  const out: Comp[] = [];
  for (const p of protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0) continue;
    if (p.gecko_id === null && p.symbol === null) continue;
    if (p.tvl_usd <= 0) continue;
    if (p.category !== null && COMPS_EXCLUDED_CATS.has(p.category)) continue;
    if (isVersioned(p.name)) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    if (ratio > 50 || ratio < 1 / 500) continue;
    out.push({ slug: p.slug, tvl: p.tvl_usd, mcap: p.mcap_usd, x: log10(p.tvl_usd), y: log10(p.mcap_usd) });
  }
  out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return out;
}

// ---------------------------------------------------------------- validation

interface Validation {
  folds5: { median_miss: number; within_3x: number };
  loo: { median_miss: number; within_3x: number; p10_factor: number; p90_factor: number };
  time_split: { median_miss: number; within_3x: number; train_n: number; test_n: number; cutoff: string };
}

function missOf(pred: number, actual: number): number {
  return Math.max(pred / actual, actual / pred);
}

function validate(comps: Comp[], protocols: Proto[]): Validation {
  // 5-fold: folds assigned by position in slug order, so the split is stable.
  const foldMiss: number[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const train = comps.filter((_, i) => i % 5 !== fold);
    const test = comps.filter((_, i) => i % 5 === fold);
    const fit = olsFit(train.map((c) => c.x), train.map((c) => c.y));
    for (const c of test) foldMiss.push(missOf(curveValue(fit, c.tvl), c.mcap));
  }
  // Leave-one-out, blind: each token is priced by a curve fitted without it.
  const looMiss: number[] = [];
  const looLogErr: number[] = [];
  for (let i = 0; i < comps.length; i++) {
    const train = comps.filter((_, j) => j !== i);
    const fit = olsFit(train.map((c) => c.x), train.map((c) => c.y));
    const c = comps[i]!;
    const pred = curveValue(fit, c.tvl);
    looMiss.push(missOf(pred, c.mcap));
    looLogErr.push(Math.log10(pred / c.mcap));
  }
  // Time split: fit on protocols tracked before 2025, test on the newer ones.
  const bySlug = new Map(protocols.map((p) => [p.slug, p]));
  const cutoff = '2025-01-01';
  const train = comps.filter((c) => {
    const p = bySlug.get(c.slug);
    return p && p.listed_at !== null && p.listed_at < cutoff;
  });
  const test = comps.filter((c) => {
    const p = bySlug.get(c.slug);
    return p && p.listed_at !== null && p.listed_at >= cutoff;
  });
  const tsFit = olsFit(train.map((c) => c.x), train.map((c) => c.y));
  const tsMiss = test.map((c) => missOf(curveValue(tsFit, c.tvl), c.mcap));
  const within3 = (xs: number[]): number => (xs.length === 0 ? 0 : xs.filter((m) => m <= 3).length / xs.length);
  return {
    folds5: { median_miss: median(foldMiss), within_3x: within3(foldMiss) },
    loo: {
      median_miss: median(looMiss),
      within_3x: within3(looMiss),
      p10_factor: Math.pow(10, quantile(looLogErr, 0.1)),
      p90_factor: Math.pow(10, quantile(looLogErr, 0.9)),
    },
    time_split: { median_miss: median(tsMiss), within_3x: within3(tsMiss), train_n: train.length, test_n: test.length, cutoff },
  };
}

// ---------------------------------------------------------------- launch odds

function cohortOdds(protocols: Proto[]): Map<string, number> {
  // Empirical token rate per (category x age bucket) cohort, smoothed toward
  // the category rate and then the global rate when a cohort is small.
  // This is a cohort rate, never a launch date: the snapshot has no dates.
  let globalHas = 0;
  for (const p of protocols) if (p.gecko_id !== null || p.symbol !== null) globalHas++;
  const globalRate = protocols.length === 0 ? 0 : globalHas / protocols.length;
  const catStats = new Map<string, { n: number; has: number }>();
  const cohortStats = new Map<string, { n: number; has: number }>();
  for (const p of protocols) {
    const cat = p.category ?? 'Uncategorized';
    const has = p.gecko_id !== null || p.symbol !== null ? 1 : 0;
    const cs = catStats.get(cat) ?? { n: 0, has: 0 };
    cs.n++;
    cs.has += has;
    catStats.set(cat, cs);
    const key = cat + '|' + ageBucket(ageYears(p));
    const ks = cohortStats.get(key) ?? { n: 0, has: 0 };
    ks.n++;
    ks.has += has;
    cohortStats.set(key, ks);
  }
  const out = new Map<string, number>();
  for (const [key, ks] of cohortStats) {
    const cat = key.split('|')[0]!;
    const cs = catStats.get(cat) ?? { n: 0, has: 0 };
    const catRate = cs.n === 0 ? globalRate : cs.has / cs.n;
    const smoothed = (ks.has + 2 * catRate + 2 * globalRate) / (ks.n + 4);
    out.set(key, clamp(smoothed, 0.02, 0.8));
  }
  return out;
}

function oddsFor(p: Proto, odds: Map<string, number>, protocols: Proto[]): number {
  const cat = p.category ?? 'Uncategorized';
  const key = cat + '|' + ageBucket(ageYears(p));
  const v = odds.get(key);
  if (v !== undefined) return v;
  let has = 0;
  let n = 0;
  for (const q of protocols) {
    if ((q.category ?? 'Uncategorized') === cat) {
      n++;
      if (q.gecko_id !== null || q.symbol !== null) has++;
    }
  }
  if (n > 0) return clamp(has / n, 0.02, 0.8);
  let gh = 0;
  for (const q of protocols) if (q.gecko_id !== null || q.symbol !== null) gh++;
  return clamp(protocols.length === 0 ? 0.1 : gh / protocols.length, 0.02, 0.8);
}

// ---------------------------------------------------------------- farm plans

const CHAIN_GAS: Record<string, number> = {
  Ethereum: 12,
  Arbitrum: 1.5,
  Base: 1,
  Solana: 0.1,
  Binance: 0.8,
  Polygon: 0.5,
  Optimism: 1,
  Avalanche: 1.5,
  Bitcoin: 5,
  'Hyperliquid L1': 1,
  Gnosis: 1,
  zkSync: 1,
  Linea: 1,
  Scroll: 1,
  Sui: 0.1,
  Aptos: 0.1,
};

function gasFor(chains: string[]): number {
  for (const c of chains) if (CHAIN_GAS[c] !== undefined) return CHAIN_GAS[c]!;
  return 2;
}

function capitalFor(tvl: number): number {
  if (tvl >= 2e8) return 500;
  if (tvl >= 1e8) return 250;
  return 100;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 1) return 30;
  if (age < 2) return 45;
  return 60;
}

// How many farmers split the community pool: one per $25,000 of TVL, at
// least 1,000, at most 20,000. An estimate, disclosed on the dashboard —
// the snapshot carries no farmer counts, and a bigger protocol draws a
// bigger crowd, so the same implied value is worth less per farmer there.
function farmersFor(tvl: number): number {
  return clamp(Math.round(tvl / 25000), 1000, 20000);
}

const CATEGORY_ACTIONS: Record<string, [string, string]> = {
  Dexs: [
    'Swap half of the capital through the protocol on its main chain and add the rest as liquidity in its deepest pool',
    'Route a second swap through a different pool on the same protocol so both sides of the book see the wallet',
  ],
  Lending: [
    'Supply the capital in stablecoins to the lending markets on the main chain',
    'Borrow a small amount against the supply, then repay it, to touch both sides of the market',
  ],
  Yield: [
    'Deposit the capital into the highest-TVL yield vault on the main chain',
    'Move a slice into a second vault on the same protocol with a different strategy',
  ],
  'Yield Aggregator': [
    'Deposit the capital into the highest-TVL vault on the main chain',
    'Move a slice into a second vault on the same protocol with a different strategy',
  ],
  Derivatives: [
    'Open a hedged perpetuals position with the capital on the main chain',
    'Close and reopen a smaller position the following week to keep activity regular',
  ],
  CDP: [
    'Lock the capital as collateral on the main chain and mint the stablecoin against it',
    'Repay part of the minted stablecoin and mint again to show repeated use',
  ],
  RWA: [
    'Subscribe the capital to the tokenized asset vault on the main chain',
    'Top up the position once more after the first yield payout lands',
  ],
  Bridge: [
    'Bridge the capital through the protocol to the main chain and back in a later week',
    'Bridge a second, smaller amount to a different destination chain',
  ],
  'Liquid Staking': [
    'Stake the capital through the protocol on the main chain and hold the receipt token',
    'Delegate a slice of the receipt through the second staking option the protocol offers',
  ],
  'Liquid Restaking': [
    'Restake the capital through the protocol on the main chain and hold the receipt token',
    'Delegate a slice of the receipt through the second restaking option the protocol offers',
  ],
  'Restaked BTC': [
    'Restake the capital through the protocol on the main chain and hold the receipt token',
    'Delegate a slice of the receipt through the second restaking option the protocol offers',
  ],
  'Onchain Capital Allocator': [
    'Allocate the capital to the highest-TVL vault on the main chain',
    'Allocate a slice to a second vault on the same protocol with a different mandate',
  ],
  'Risk Curators': [
    'Deposit the capital into the highest-TVL curated vault on the main chain',
    'Move a slice into a second curated vault on the same protocol',
  ],
  'Basis Trading': [
    'Deposit the capital into the basis-trading vault on the main chain',
    'Add a second deposit after the first funding cycle settles',
  ],
  Staking: [
    'Stake the capital through the protocol on the main chain',
    'Top up the stake once more after the first rewards land',
  ],
  'Staking Pool': [
    'Stake the capital in the staking pool on the main chain',
    'Top up the stake once more after the first rewards land',
  ],
  'Algo-Stables': [
    'Deposit the capital into the stablecoin vault on the main chain',
    'Add a second deposit after the first peg check passes',
  ],
  Insurance: [
    'Deposit the capital into the cover pool on the main chain',
    'Add a second deposit to a different cover pool on the same protocol',
  ],
  'Prediction Market': [
    'Place the capital across two opposing markets on the main chain to learn the flow',
    'Place a second, smaller position the following week',
  ],
  Farm: [
    'Deposit the capital into the highest-TVL farm on the main chain',
    'Move a slice into a second farm on the same protocol',
  ],
};

function categoryActions(category: string | null): [string, string] {
  if (category !== null && CATEGORY_ACTIONS[category] !== undefined) return CATEGORY_ACTIONS[category]!;
  return [
    'Use the core feature of the protocol on its main chain with the capital',
    'Repeat the core action a second time with a different asset',
  ];
}

function farmSteps(p: Proto, capital: number, gas: number, hold: number): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const cat = p.category ?? 'DeFi';
  const [primary, secondary] = categoryActions(p.category);
  const cap2 = Math.max(50, Math.round((capital * 0.4) / 10) * 10);
  const weeks = Math.max(1, Math.round(hold / 7));
  return [
    `Set up a fresh wallet just for this farm and store its seed phrase offline on paper; never share it or type it into any site. Cost $0, time 10 minutes.`,
    `${primary} (${cat} on ${chain}). Cost $${capital} capital plus about $${gas} gas, time 20 minutes.`,
    `${secondary}. Cost $${cap2} capital plus about $${gas} gas, time 20 minutes.`,
    `Do one qualifying on-chain action each week for ${weeks} weeks — a swap, deposit or vote — so the activity reads as steady use, not a single burst. Cost about $${gas} gas per week, time 15 minutes a week.`,
    `Hold the positions for ${hold} days and do not withdraw early; an early exit reads as farmed-and-dumped. Cost $0, time 5 minutes a week to check.`,
    `Check ${p.name}'s official points or rewards page every week for tasks, and claim only from links the protocol itself publishes. Never pay anyone to claim for you. Cost $0, time 10 minutes a week.`,
    `Keep a farm log: wallet address, dates, every transaction hash and the points balance after each week. Cost $0, time 5 minutes a week.`,
  ];
}

// ---------------------------------------------------------------- scoring

interface Row {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number | null;
  curve_usd: number;
  growth_factor: number;
  seasoning: number;
  launch_odds: number;
  expected_value_usd: number;
  band_low_usd: number;
  band_high_usd: number;
  capital_usd: number;
  gas_usd: number;
  hold_days: number;
  farmers: number;
  net_usd: number;
  net_per_hour_usd: number;
  breakeven_capital_usd: number;
  verdict: string;
  economics_note: string;
  watchlist: boolean;
  farm_steps: string[];
}

// The community allocation assumed for the farm: 10% of the expected value
// goes to farmers, split among the estimated farmer count. One farmer's
// personal value is that slice — not the whole expected value.
const COMMUNITY_SHARE = 0.1;
const TX_COUNT = 6;

function personalValue(expected: number, farmers: number, share: number): number {
  return (expected * share) / farmers;
}

function scoreProtocol(
  p: Proto,
  fit: Fit,
  odds: Map<string, number>,
  protocols: Proto[],
  loo: { p10_factor: number; p90_factor: number },
  watch: boolean,
): Row {
  const curve = curveValue(fit, p.tvl_usd);
  const gRaw = p.change_7d === null ? 0 : p.change_7d;
  const g = clamp(gRaw, -0.3, 0.3);
  const growth = Math.pow(Math.pow(1 + g, 2), fit.slope);
  const age = ageYears(p);
  const seasoning = 0.8 + 0.2 * (Math.min(age === null ? 1.5 : age, 3) / 3);
  const launchOdds = oddsFor(p, odds, protocols);
  const implied = curve * growth * seasoning;
  const expected = implied * launchOdds;
  const capital = capitalFor(p.tvl_usd);
  const gas = gasFor(p.chains);
  const hold = holdDaysFor(age);
  const farmers = farmersFor(p.tvl_usd);
  const gasTotal = gas * TX_COUNT;
  const personal = personalValue(expected, farmers, COMMUNITY_SHARE);
  const net = personal - capital - gasTotal;
  const breakeven = Math.max(0, personal - gasTotal);
  const verdict = net > 100 ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
  const note =
    verdict === 'FARM'
      ? `Pays for capital up to ${usd(breakeven)} at a 10% community share split among about ${farmers.toLocaleString('en-US')} farmers.`
      : verdict === 'THIN'
        ? `Thin: pays only for capital up to ${usd(breakeven)} at a 10% community share split among about ${farmers.toLocaleString('en-US')} farmers — size it small.`
        : `Skip: never beats a T-bill — one farmer's slice of a 10% community share does not cover gas, let alone capital.`;
  const minutes = 50 + 35 * (hold / 7);
  return {
    slug: p.slug,
    name: p.name,
    rank: 0,
    implied_value_usd: money(implied),
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    age_years: age === null ? null : Math.round(age * 100) / 100,
    curve_usd: money(curve),
    growth_factor: Math.round(growth * 1000) / 1000,
    seasoning: Math.round(seasoning * 1000) / 1000,
    launch_odds: Math.round(launchOdds * 1000) / 1000,
    expected_value_usd: money(expected),
    band_low_usd: money(implied * loo.p10_factor),
    band_high_usd: money(implied * loo.p90_factor),
    capital_usd: capital,
    gas_usd: gas,
    hold_days: hold,
    farmers,
    net_usd: Math.round(net * 100) / 100,
    net_per_hour_usd: Math.round((net / (minutes / 60)) * 100) / 100,
    breakeven_capital_usd: Math.round(breakeven * 100) / 100,
    verdict,
    economics_note: note,
    watchlist: watch,
    farm_steps: farmSteps(p, capital, gas, hold),
  };
}

// Recompute the economics from the final (possibly clamped) implied value,
// so every derived number agrees with the ranked value the board shows.
function finalizeEconomics(row: Row, loo: { p10_factor: number; p90_factor: number }): void {
  const expected = row.implied_value_usd * row.launch_odds;
  const gasTotal = row.gas_usd * TX_COUNT;
  const personal = personalValue(expected, row.farmers, COMMUNITY_SHARE);
  const net = personal - row.capital_usd - gasTotal;
  const breakeven = Math.max(0, personal - gasTotal);
  const verdict = net > 100 ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
  const note =
    verdict === 'FARM'
      ? `Pays for capital up to ${usd(breakeven)} at a 10% community share split among about ${row.farmers.toLocaleString('en-US')} farmers.`
      : verdict === 'THIN'
        ? `Thin: pays only for capital up to ${usd(breakeven)} at a 10% community share split among about ${row.farmers.toLocaleString('en-US')} farmers — size it small.`
        : `Skip: never beats a T-bill — one farmer's slice of a 10% community share does not cover gas, let alone capital.`;
  const minutes = 50 + 35 * (row.hold_days / 7);
  row.expected_value_usd = money(expected);
  row.band_low_usd = money(row.implied_value_usd * loo.p10_factor);
  row.band_high_usd = money(row.implied_value_usd * loo.p90_factor);
  row.net_usd = Math.round(net * 100) / 100;
  row.net_per_hour_usd = Math.round((net / (minutes / 60)) * 100) / 100;
  row.breakeven_capital_usd = Math.round(breakeven * 100) / 100;
  row.verdict = verdict;
  row.economics_note = note;
}

function main(): void {
  const args = argsOf(process.argv.slice(2));
  const inputPath = args['input'] ?? '/input/snapshot.json';
  const outDir = process.env['MAKEFUN_OUTPUT_DIR'] ?? '/output';
  const snap = JSON.parse(readFileSync(inputPath, 'utf8')) as Snap;
  const protocols = snap.protocols;
  const watchSet = new Set(snap.watchlist);

  const comps = cleanComps(protocols);
  const fit = olsFit(comps.map((c) => c.x), comps.map((c) => c.y));
  const validation = validate(comps, protocols);
  const odds = cohortOdds(protocols);

  const preToken = protocols.filter((p) => p.gecko_id === null && p.symbol === null);
  const setAside = preToken.filter((p) => isSetAside(p));
  const candidates = preToken.filter((p) => !isSetAside(p));
  const scored = candidates.map((p) => scoreProtocol(p, fit, odds, protocols, validation.loo, watchSet.has(p.slug)));
  scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : 1));

  // The board: every watchlist protocol, plus the strongest other launch
  // candidates, to 200 rows. The watchlist is a floor, never the whole
  // board; set-aside protocols are counted and explained, never ranked.
  const watchRows = scored.filter((r) => r.watchlist);
  const otherRows = scored.filter((r) => !r.watchlist).slice(0, 200 - watchRows.length);
  const board = [...watchRows, ...otherRows];
  board.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : 1));
  for (let i = 0; i < board.length; i++) {
    const row = board[i]!;
    row.rank = i + 1;
    row.implied_value_usd = Math.min(row.implied_value_usd, 100000000000000);
    if (i > 0) row.implied_value_usd = Math.min(row.implied_value_usd, board[i - 1]!.implied_value_usd);
    finalizeEconomics(row, validation.loo);
  }

  // Live-token comps: the traded protocols the curve was fitted from, for
  // the dashboard's calibration tab.
  const live = protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, curve_usd: money(curveValue(fit, p.tvl_usd)), multiple: Math.round((p.mcap_usd! / curveValue(fit, p.tvl_usd)) * 100) / 100 }))
    .sort((a, b) => b.mcap_usd - a.mcap_usd)
    .slice(0, 40);

  const verdictCounts = { FARM: 0, THIN: 0, SKIP: 0 };
  for (const r of board) verdictCounts[r.verdict as 'FARM' | 'THIN' | 'SKIP']++;
  const watchBestNetHour = Math.max(0, ...watchRows.map((r) => r.net_per_hour_usd));

  const boardDoc = {
    generated_from: { as_of: snap.as_of, source: snap.source, floor_usd: snap.floor_usd },
    model: {
      formula: 'log10(market cap) = intercept + slope x log10(TVL), fitted by least squares on cleaned live-token comps',
      value_measure: 'market cap as the traded value measure; the snapshot carries no FDV or supply',
      intercept: Math.round(fit.intercept * 10000) / 10000,
      slope: Math.round(fit.slope * 10000) / 10000,
      comps_n: fit.n,
      r2: Math.round(fit.r2 * 1000) / 1000,
      growth: 'TVL projected 2 weeks from the 7-day rate, clamped to +/-30%, read through the curve slope',
      seasoning: '0.80 at launch rising to 1.00 at 3 years of age',
      launch_odds: 'empirical token rate of the (category x age) cohort, smoothed toward the category and global rates; a cohort rate, never a launch date',
      blind_band: 'P10-P90 of leave-one-out log errors',
      farm_economics: 'personal value = expected value x 10% community share, split among an estimated farmer count (one per $25,000 of TVL, 1,000 to 20,000); net = personal value - capital - gas for 6 transactions; FARM when net exceeds $100, THIN when net is positive, else SKIP',
      set_aside: 'exchanges, versioned listings, wrapped or staked products and Bridge / Liquid Staking / Liquid Restaking / Restaked BTC / CEX categories are never ranked; they are counted below and explained on the dashboard',
    },
    validation,
    counts: { protocols: protocols.length, pre_token: preToken.length, candidates: candidates.length, set_aside: setAside.length, watchlist: snap.watchlist.length, board_rows: board.length, verdicts: verdictCounts },
    rows: board,
  };

  mkdirSync(outDir, { recursive: true });
  // board.json is written compact, on one line. It is generated data: a
  // pretty-printed copy would run to thousands of lines and say nothing
  // more — JSON parses the same either way, and the board stays identical.
  // the board is data to run, not code to read.
  writeFileSync(join(outDir, 'board.json'), JSON.stringify(boardDoc) + '\n');

  const dashOut = join(outDir, 'dashboard');
  mkdirSync(dashOut, { recursive: true });
  cpSync(join(ROOT, 'dashboard'), dashOut, { recursive: true });
  const dataDoc = {
    meta: {
      as_of: snap.as_of,
      source: snap.source,
      floor_usd: snap.floor_usd,
      protocols: protocols.length,
      pre_token: preToken.length,
      candidates: candidates.length,
      set_aside: setAside.length,
      watchlist: snap.watchlist.length,
      board_rows: board.length,
      verdicts: verdictCounts,
      watch_best_net_per_hour: watchBestNetHour,
    },
    model: boardDoc.model,
    validation,
    rows: board,
    live,
  };
  writeFileSync(join(dashOut, 'z-data.js'), 'window.RADAR_DATA = ' + JSON.stringify(dataDoc) + ';\n');

  const shotsSrc = join(ROOT, 'screenshots');
  let shotCount = 0;
  if (existsSync(shotsSrc)) {
    const names = readdirSync(shotsSrc).filter((n) => !n.startsWith('.'));
    if (names.length > 0) {
      cpSync(shotsSrc, join(outDir, 'screenshots'), { recursive: true });
      shotCount = names.length;
    }
  }
  if (shotCount > 0) {
    writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: 65536 }));
  } else {
    console.warn('main.ts: no screenshots in repo yet, dossier.json skipped (take screenshots, then re-run)');
  }

  console.log(`radar-6: ${board.length} rows, watchlist ${watchRows.length}/${snap.watchlist.length}, candidates ${candidates.length}, set aside ${setAside.length}, comps ${fit.n}, slope ${fit.slope.toFixed(3)}, intercept ${fit.intercept.toFixed(3)}`);
  console.log(`validation: 5-fold median miss x${validation.folds5.median_miss.toFixed(2)}, LOO blind x${validation.loo.median_miss.toFixed(2)} (within 3x ${(validation.loo.within_3x * 100).toFixed(1)}%), time-split x${validation.time_split.median_miss.toFixed(2)}`);
  console.log(`verdicts: FARM ${verdictCounts.FARM}, THIN ${verdictCounts.THIN}, SKIP ${verdictCounts.SKIP}; watchlist best net/hour $${watchBestNetHour.toFixed(2)}; screenshots ${shotCount}`);
}

main();
