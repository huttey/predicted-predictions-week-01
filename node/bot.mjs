// Island Calm Probability — live bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Scoring is annualized MPPM(gamma=10): variance is punished hard and only a
// score above 0 is paid. So this bot trades small and steady instead of
// chasing longshots:
//   * YES favorites only, mid price 0.55–0.88, spread <= 0.03, ending >= 8
//     days out, most traded first, at most 10 contracts.
//   * Default size 0.8% of equity per contract (gross cap ~8% of equity).
//   * Fast start for short cron runs: poll every 20s, signal from 8 prices
//     (fast 3 vs slow 8, threshold 0.003) instead of 12 prices at 60s.
//   * Calm entry: with no position, an in-band favorite with a tight spread
//     is bought at half size even on a flat signal (favorite carry); full
//     size only when momentum is positive. Flat with a position = hold.
//   * Exits: negative momentum, price >= 0.95 (take profit), or price
//     0.08 below the tracked entry (stop).
//   * Deadband: ignore target changes under 0.3% of equity, no churn.
// Every order is tagged client_order_id "mf1.<commit8>.<n>",
// asset_class "prediction", type "market", time_in_force "gtc".
//
// Prices come from Polymarket's public API (no key) unless PRICE_FEED_URL,
// REFERENCE_PRICES or REFERENCE_PRICE is set; predicted.gg sends no quotes.
// Required env (never commit keys): CT_API_KEY, RACE_COMMIT8.
// Optional env: PREDICTED_API_URL / CT_API_URL (default
// https://api.predicted.gg), TRADE_SYMBOLS, PRICE_FEED_URL,
// REFERENCE_PRICES, REFERENCE_PRICE, POLL_INTERVAL_SEC (default 20),
// MAX_POSITION_FRAC (default 0.008), ONCE=1 for a single cycle.

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CALM = Object.freeze({
  minPrice: 0.55,
  maxPrice: 0.88,
  maxSpread: 0.03,
  minDaysToEnd: 8,
  maxContracts: 10,
  defaultMaxPosFrac: 0.008,
  grossCapFrac: 0.08,
  historyLen: 8,
  fastLen: 3,
  signalThreshold: 0.003,
  takeProfit: 0.95,
  stopDrop: 0.08,
  deadbandFrac: 0.003,
  calmEntryFracOfFull: 0.5,
});

const DAY_MS = 86_400_000;
const MARKETS_READ = 500;
const LOOKUP_MS = 900_000;
const TRADED_SUFFIX = '_YES.POLYMARKET';
const QTY_DECIMALS = 2;

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const inBand = (price) => price >= CALM.minPrice && price <= CALM.maxPrice;
const tightSpread = (spread) => spread == null || spread <= CALM.maxSpread;

/** Momentum from the last 8 prices: fast 3 vs slow 8. Null until 8 prices. */
export function computeSignal(prices) {
  if (!Array.isArray(prices) || prices.length < CALM.historyLen) return null;
  const slowWindow = prices.slice(-CALM.historyLen);
  const slow = mean(slowWindow);
  if (!(slow > 0)) return null;
  const diff = (mean(slowWindow.slice(-CALM.fastLen)) - slow) / slow;
  if (diff > CALM.signalThreshold) return 1;
  if (diff < -CALM.signalThreshold) return -1;
  return 0;
}

/**
 * Target notional (USD) for one contract, or null to leave it alone.
 * Pure function: signal/sizing/exit rules live here so tests can pin them.
 */
export function decideTarget({ price, spread = null, signal, qty = 0, entryPrice = null, equity, maxPosFrac = CALM.defaultMaxPosFrac }) {
  if (!(price > 0) || !(equity > 0) || signal === null || signal === undefined) return null;
  const heldValue = qty * price;
  const full = equity * maxPosFrac;

  if (qty > 0) {
    if (price >= CALM.takeProfit) return { targetNotional: 0, reason: 'take-profit' };
    if (entryPrice > 0 && price <= entryPrice - CALM.stopDrop) return { targetNotional: 0, reason: 'stop' };
    if (signal < 0) return { targetNotional: 0, reason: 'negative-momentum' };
    if (signal > 0 && inBand(price) && tightSpread(spread)) {
      return { targetNotional: full, reason: 'momentum-full' };
    }
    // Flat, or momentum but price ran out of the band: hold what we have.
    return { targetNotional: heldValue, reason: 'hold' };
  }

  if (!inBand(price) || !tightSpread(spread)) return { targetNotional: 0, reason: 'outside-calm-band' };
  if (signal > 0) return { targetNotional: full, reason: 'momentum-full' };
  if (signal === 0) return { targetNotional: full * CALM.calmEntryFracOfFull, reason: 'calm-entry-half' };
  return { targetNotional: 0, reason: 'negative-momentum' };
}

/**
 * True when a target change is big enough to trade (anti-churn deadband).
 * A full exit (target 0, selling) always passes: a crashed position can be
 * worth less than the deadband, and the stop must still be able to close it.
 */
export function passesDeadband(deltaNotional, equity, decision = null) {
  if (deltaNotional < 0 && decision?.targetNotional === 0) return true;
  return Math.abs(deltaNotional) >= equity * CALM.deadbandFrac;
}

/** Trim a buy so gross exposure stays under the ~8% cap. */
export function capBuyNotional(deltaNotional, grossValue, equity) {
  if (deltaNotional <= 0) return deltaNotional;
  const room = equity * CALM.grossCapFrac - grossValue;
  return Math.max(0, Math.min(deltaNotional, room));
}

export function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

// ---- predicted.gg / Polymarket plumbing (concepts from the kit starter) ----

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Caller-supplied price; spread unknown, so calm-entry spread check passes. */
async function ownQuote(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return { mid: candidate, spread: null };
  }
  const ref = state.referencePrices.get(symbol) ?? state.referencePrice;
  return ref ? { mid: ref, spread: null } : null;
}

/** predicted.gg symbol for one side of a Polymarket market, from its slug. */
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Find wanted symbols among Polymarket markets, most traded (24h) first. */
async function findContracts(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < MARKETS_READ && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, { symbol, token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
        }
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

/** Best bid/ask per token in one call; one-sided books are dropped. */
async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid) {
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
    }
  }
  return books;
}

async function fetchPublicQuotes(state, symbols) {
  const unknown = symbols.filter((s) => !state.tokens.has(s));
  if (unknown.length > 0 && Date.now() >= state.nextLookup) {
    for (const [symbol, c] of await findContracts(unknown)) state.tokens.set(symbol, c.token);
    state.nextLookup = Date.now() + LOOKUP_MS;
  }
  const known = symbols.filter((s) => state.tokens.has(s));
  const books = await fetchBooks(known.map((s) => state.tokens.get(s)));
  const quotes = new Map();
  for (const symbol of known) {
    const book = books.get(state.tokens.get(symbol));
    if (book) quotes.set(symbol, book);
  }
  return quotes;
}

/** Calm picks: open YES favorites 0.55–0.88, spread <= 0.03, ending >= 8 days out, most traded first, max 10. */
async function pickContracts(state) {
  const listed = [];
  let cursor = '';
  do {
    const page = await apiJson(
      state.baseUrl,
      state.apiKey,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only && i.symbol.endsWith(TRADED_SUFFIX)) listed.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  if (listed.length === 0) return [];

  const contracts = [...(await findContracts(listed)).values()]
    .filter((c) => c.endsAt > Date.now() + CALM.minDaysToEnd * DAY_MS)
    .sort((a, b) => b.volume - a.volume);
  const books = await fetchBooks(contracts.map((c) => c.token));
  const picks = contracts
    .filter(({ token }) => {
      const book = books.get(token);
      return book && inBand(book.mid) && book.spread <= CALM.maxSpread;
    })
    .slice(0, CALM.maxContracts);
  for (const c of picks) state.tokens.set(c.symbol, c.token);
  return picks.map((c) => c.symbol);
}

async function currentSymbols(state, positions) {
  if (state.symbols.length > 0) return state.symbols;
  if (Date.now() >= state.nextPick) {
    try {
      const picks = await pickContracts(state);
      if (picks.length > 0) {
        state.picks = picks;
        state.nextPick = Date.now() + DAY_MS;
        console.log(`[${new Date().toISOString()}] calm picks (${picks.length}): ${picks.join(', ')}`);
      } else {
        console.warn(`[${new Date().toISOString()}] no calm favorite to pick yet; retry next cycle`);
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] picking failed, retry next cycle: ${err.message}`);
    }
  }
  const held = [...positions].filter(([s, p]) => p.qty > 0 && s.endsWith(TRADED_SUFFIX)).map(([s]) => s);
  return [...new Set([...held, ...state.picks])];
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');

  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
        avgPrice: Number(p.avg_price ?? p.average_price ?? p.avg_cost ?? 0) || null,
      },
    ]),
  );

  const symbols = await currentSymbols(state, positions);
  let publicQuotes = null;
  if (state.usePublicPrices) {
    try {
      publicQuotes = await fetchPublicQuotes(state, symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  // Gross exposure across everything held, for the ~8% cap on new buys.
  // Positions without a quote this cycle are valued at their entry price.
  let grossValue = 0;
  for (const [symbol, pos] of positions) {
    if (pos.qty <= 0) continue;
    const mark = publicQuotes?.get(symbol)?.mid ?? state.entryPrice.get(symbol) ?? pos.avgPrice ?? 0;
    grossValue += pos.qty * mark;
  }

  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', avgPrice: null };
    let quote = null;
    try {
      quote = publicQuotes ? publicQuotes.get(symbol) ?? null : await ownQuote(state, symbol);
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] ${symbol} price failed: ${err.message}`);
    }
    if (!quote || !(quote.mid > 0)) continue;
    const price = quote.mid;

    // Stale history (missed > 4 polls) is discarded and gathered again.
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > CALM.historyLen * 2) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    // Track entry for the stop: average cost if the API sends it, else the
    // price at our accepted buy, else first price seen while holding.
    if (pos.qty > 0 && !state.entryPrice.has(symbol)) {
      state.entryPrice.set(symbol, pos.avgPrice ?? price);
    }
    if (pos.qty <= 0) state.entryPrice.delete(symbol);

    const signal = computeSignal(hist);
    const decision = decideTarget({
      price,
      spread: quote.spread,
      signal,
      qty: pos.qty,
      entryPrice: state.entryPrice.get(symbol) ?? null,
      equity,
      maxPosFrac: state.maxPosFrac,
    });
    if (!decision) continue; // Fewer than 8 prices yet: hold, gather more.

    const currentValue = pos.qty * price;
    let delta = decision.targetNotional - currentValue;
    if (delta > 0) delta = capBuyNotional(delta, grossValue, equity);
    if (!passesDeadband(delta, equity, decision)) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (delta > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'prediction',
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: 'gtc',
      };
    } else {
      const sellQty = decision.targetNotional === 0
        ? pos.qtyText
        : floorQty(Math.min(pos.qty, Math.abs(delta) / price));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'prediction',
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: 'gtc',
      };
    }

    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    if (orderRequest.side === 'buy') {
      grossValue += delta;
      if (!state.entryPrice.has(symbol)) state.entryPrice.set(symbol, price);
    } else if (decision.targetNotional === 0) {
      grossValue = Math.max(0, grossValue - currentValue);
      state.entryPrice.delete(symbol);
    }
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const status = accepted.order?.status ?? 'accepted';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(
      `[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} @~${price.toFixed(3)} (${decision.reason}) id=${clientOrderId} order=${orderId} status=${status}`,
    );
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  const symbols = (process.env.TRADE_SYMBOLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const pollSec = Math.max(5, Number(process.env.POLL_INTERVAL_SEC) || 20);
  const maxPosFrac = Math.min(0.05, Math.max(0.001, Number(process.env.MAX_POSITION_FRAC ?? CALM.defaultMaxPosFrac) || CALM.defaultMaxPosFrac));
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    seq: Math.floor(Date.now() / 1000), // restart-safe: never reuse a client_order_id
    history: new Map(),
    entryPrice: new Map(),
    picks: [],
    nextPick: 0,
    tokens: new Map(),
    nextLookup: 0,
  };
  console.log(
    `Island Calm Probability starting (prediction/gtc, symbols=${symbols.join(',') || 'calm picks daily'}, commit8=${commit8}, poll=${pollSec}s, maxPosFrac=${maxPosFrac})`,
  );
  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
