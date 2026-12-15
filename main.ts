// Pump.fun 6H Paper Sprint (Dec 15) — selective dip-buy trend rider.
//
// The wire is agent-fun/replay/v2: a hello line fixes the caps (10 SOL paper
// capital, at most 5 open positions, one batch of orders per slot), then each
// batch carries that slot's events and the fills of earlier orders. This bot
// answers every batch with at most a handful of orders and never reads the
// clock or a random source, so two executions produce identical action logs.
//
// Why selective: a round trip pays roughly 1.25% in curve fees on each side
// plus a fixed transaction fee per order, so scalping small wiggles bleeds.
// Instead this bot waits for a pullback inside an established uptrend with
// real money behind it, rides the resumption with a trailing stop, and
// leaves quickly when wrong.
// The one concession to activity is the guardrail (a >=0.01 SOL round trip
// on >=20 coins): if the distinct-coin pace falls behind the 6-hour clock,
// small probe buys on liquid, actively traded coins top the count up.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters (a coin must clear all of them, then score well) ----
const MIN_REAL_SOL = 8; // real SOL reserve: enough depth for a real stake
const MAX_REAL_SOL = 60; // past this the easy part of the curve is gone
const MIN_TRADES = 25; // seen trades before the coin is even considered
// Full-size entries buy a pullback inside an uptrend, never the vertical
// leg itself: chasing a coin that just pumped is buying someone else's exit.
const DIP_MIN = -0.2; // deepest short pullback still counted as a dip
const DIP_MAX = 0.03; // shallowest: roughly flat over the short lookback
const MOM_LONG_MIN = 0.25; // price gain over the long lookback
const MOM_LONG_MAX = 2.5;
const BUY_SHARE_MIN = 0.42; // dip selling is expected; capitulation is not
const UNIQUE_BUYERS_MIN = 6; // distinct buyers in the recent window
const SCORE_MIN = 0.85; // composite score needed for a full-size entry

// ---- sizing and pacing ----
const STAKE_MIN_SOL = 0.05;
const STAKE_MAX_SOL = 0.16;
const PROBE_SOL = 0.016; // guardrail probe stake (still > 0.01 SOL)
const MAX_POSITIONS = 4; // one slot of headroom under the cap of 5
const BUY_COOLDOWN_SEC = 90; // minimum gap between two buys
const SLIPPAGE_BPS = 700; // entries chase momentum, so allow some drift
const SELL_SLIPPAGE_BPS = 1500; // exits matter more than the last percent

// ---- exits ----
const HARD_STOP = 0.9; // sell at -10% from entry price
const TRAIL_ARM = 1.14; // trailing stop arms once up 14%
const TRAIL_GAP = 0.11; // then sell on an 11% pullback from the peak
const MOON_ARM = 2.0; // a coin that doubled gets a wider leash...
const MOON_GAP = 0.24; // ...but still locks in most of the move
const STALE_SEC = 2700; // 45 minutes sideways is a dead position
const STALE_GAIN = 1.06;
const MAX_HOLD_SEC = 9000; // 2.5 hours: take the money unless still flying

interface Sample {
  t: number; // event timestamp, seconds
  price: number; // virtual quote / virtual token reserves
}

interface TradeMark {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  samples: Sample[];
  recent: TradeMark[];
  trades: number;
  createdT: number | null;
  lastT: number;
  everBought: boolean;
}

interface Held {
  entryPrice: number;
  entryT: number;
  peak: number; // best price ratio since entry
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, { price: number; t: number; probe: boolean }>();
const pendingSell = new Set<string>();
const roundTripped = new Set<string>();
let firstT: number | null = null;
let lastBuyT = -Infinity;
let nowT = 0;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { samples: [], recent: [], trades: 0, createdT: null, lastT: 0, everBought: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Price closest to `secondsAgo` in the past, or null if history is short. */
function priceAgo(c: Coin, secondsAgo: number): number | null {
  const target = nowT - secondsAgo;
  let best: Sample | null = null;
  for (let i = c.samples.length - 1; i >= 0; i--) {
    const s = c.samples[i];
    if (s.t <= target) {
      best = s;
      break;
    }
  }
  if (best === null) return null;
  // A sample far older than asked for says little about that horizon.
  if (target - best.t > secondsAgo * 0.9 + 300) return null;
  return best.price;
}

function windowHigh(c: Coin, seconds: number): number {
  let hi = 0;
  for (let i = c.samples.length - 1; i >= 0; i--) {
    const s = c.samples[i];
    if (nowT - s.t > seconds) break;
    if (s.price > hi) hi = s.price;
  }
  return hi;
}

interface Flow {
  buyShare: number;
  uniqueBuyers: number;
  netSol: number;
  volumeSol: number;
}

function recentFlow(c: Coin, seconds: number): Flow {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const r = c.recent[i];
    if (nowT - r.t > seconds) break;
    if (r.buy) {
      buy += r.sol;
      buyers.add(r.user);
    } else {
      sell += r.sol;
    }
  }
  const total = buy + sell;
  return {
    buyShare: total > 0 ? buy / total : 0,
    uniqueBuyers: buyers.size,
    netSol: buy - sell,
    volumeSol: total,
  };
}

/**
 * Score a candidate coin, or return -1 when a hard filter rejects it.
 * Higher is a cleaner, better-funded trend.
 */
function scoreCoin(state: BotState, mint: string, relaxed: boolean): number {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (c === undefined || curve === undefined || curve.complete) return -1;
  if (c.everBought || held.has(mint) || pendingBuy.has(mint)) return -1;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  const minReal = relaxed ? 2 : MIN_REAL_SOL;
  if (realSol < minReal || realSol > MAX_REAL_SOL) return -1;
  if (c.trades < (relaxed ? 10 : MIN_TRADES)) return -1;
  if (c.createdT !== null && nowT - c.createdT < 180) return -1; // too fresh

  const price = priceOf(state, mint);
  if (price <= 0) return -1;
  const shortAgo = priceAgo(c, 360);
  if (shortAgo === null) return -1;
  const momShort = price / shortAgo - 1;
  if (momShort > 0.7) return -1; // a vertical leg is never an entry

  const flow = recentFlow(c, 900);
  if (relaxed) {
    // A probe only needs a liquid, actively traded coin that is not in
    // freefall; its job is the guardrail count, at minimum size.
    if (momShort < -0.06) return -1;
    if (flow.buyShare < 0.45 || flow.uniqueBuyers < 3) return -1;
    if (flow.volumeSol < 0.8) return -1;
    return 0.4 + Math.min(realSol, 30) / 30 * 0.3 + flow.buyShare * 0.2;
  }

  const longAgo = priceAgo(c, 1800);
  if (longAgo === null) return -1;
  const momLong = price / longAgo - 1;
  if (momShort < DIP_MIN || momShort > DIP_MAX) return -1;
  if (momLong < MOM_LONG_MIN || momLong > MOM_LONG_MAX) return -1;

  const hi = windowHigh(c, 1800);
  if (hi > 0 && (price < hi * 0.72 || price > hi * 0.97)) return -1;

  if (flow.buyShare < BUY_SHARE_MIN) return -1;
  if (flow.uniqueBuyers < UNIQUE_BUYERS_MIN) return -1;
  if (flow.volumeSol < 2) return -1;

  // Composite: trend strength, dip depth, breadth, and depth of reserve.
  let score = 0;
  score += Math.min(momLong, 1.2) * 0.6;
  score += Math.min(-momShort, 0.18) * 1.8;
  score += (flow.buyShare - 0.4) * 0.9;
  score += Math.min(flow.uniqueBuyers, 24) / 24 * 0.4;
  score += Math.min(realSol, 40) / 40 * 0.3;
  return score;
}

function stakeFor(state: BotState, mint: string, score: number, probe: boolean): bigint {
  const cap = state.maxBuyLamports(mint);
  const wanted = probe
    ? PROBE_SOL
    : STAKE_MIN_SOL + Math.min(1, Math.max(0, score - SCORE_MIN)) * (STAKE_MAX_SOL - STAKE_MIN_SOL);
  const wantedLamports = BigInt(Math.floor(wanted * SOL));
  const capped = (cap * 92n) / 100n;
  return wantedLamports < capped ? wantedLamports : capped;
}

/** Distinct coins already round-tripped or on their way there. */
function guardrailCount(): number {
  const seen = new Set<string>(roundTripped);
  for (const mint of held.keys()) seen.add(mint);
  for (const mint of pendingBuy.keys()) seen.add(mint);
  return seen.size;
}

function probeDue(): boolean {
  if (firstT === null) return false;
  const elapsed = nowT - firstT;
  if (elapsed < 1200) return false; // let real entries do the work first
  // Pace against a 6-hour window: 20 coins by the end, with slack of two.
  const expected = Math.min(20, (elapsed / 21600) * 20);
  return guardrailCount() < expected - 1;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const tradedNow = new Set<string>();

    // Fold fills first: a filled buy becomes a held position, a filled sell
    // completes a round trip, a refused order frees its mint again.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const pending = pendingBuy.get(fill.client_id);
        pendingBuy.delete(fill.client_id);
        if (fill.status === 'filled' && pending !== undefined) {
          held.set(fill.mint, {
            entryPrice: pending.price,
            entryT: pending.t,
            peak: 1,
            probe: pending.probe,
          });
        } else if (fill.status !== 'filled') {
          const c = coins.get(fill.mint);
          if (c !== undefined) c.everBought = false;
        }
      } else {
        pendingSell.delete(fill.mint);
        if (fill.status === 'filled') {
          held.delete(fill.mint);
          roundTripped.add(fill.mint);
        }
      }
    }

    // Ingest this slot's events into per-coin history.
    for (const e of batch.events) {
      const t = e.block_time ?? (e.event === 'TradeEvent' ? Number(e.timestamp) : nowT);
      if (t > nowT) nowT = t;
      if (firstT === null && t > 0) firstT = t;
      const c = coinOf(e.mint);
      c.lastT = Math.max(c.lastT, t);
      if (e.event === 'CreateEvent') {
        c.createdT = t;
      } else if (e.event === 'TradeEvent') {
        c.trades += 1;
        tradedNow.add(e.mint);
        c.recent.push({
          t,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        if (c.recent.length > 240) c.recent.splice(0, c.recent.length - 240);
        const price = priceOf(state, e.mint);
        if (price > 0) {
          // Thin to one sample per 15 seconds (updating the latest in
          // place) so the retained history always spans the lookbacks,
          // even on a coin trading many times per second.
          const last = c.samples[c.samples.length - 1];
          if (last === undefined || t - last.t >= 15) {
            c.samples.push({ t, price });
          } else {
            last.price = price;
          }
          if (c.samples.length > 600) c.samples.splice(0, c.samples.length - 600);
        }
      }
    }
    if (nowT === 0) return orders;

    // ---- exits: check every held coin against its stop rules ----
    for (const [mint, pos] of held) {
      if (pendingSell.has(mint)) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount === 0n) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || pos.entryPrice <= 0) continue;
      const ratio = price / pos.entryPrice;
      if (ratio > pos.peak) pos.peak = ratio;
      const age = nowT - pos.entryT;

      let exit = false;
      if (ratio <= HARD_STOP) exit = true;
      else if (pos.peak >= MOON_ARM && ratio <= pos.peak * (1 - MOON_GAP)) exit = true;
      else if (pos.peak >= TRAIL_ARM && ratio <= pos.peak * (1 - TRAIL_GAP)) exit = true;
      else if (age > (pos.probe ? 1800 : STALE_SEC) && ratio < STALE_GAIN) exit = true;
      else if (age > MAX_HOLD_SEC && ratio < 1.6) exit = true;
      else if (age > 1500 && ratio < 0.97) {
        // Momentum flipped against a losing position: do not wait for -13%.
        const c = coins.get(mint);
        if (c !== undefined) {
          const flow = recentFlow(c, 600);
          if (flow.volumeSol > 1 && flow.buyShare < 0.38) exit = true;
        }
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
      }
    }

    // ---- entries: at most one buy per batch, the best-scoring candidate ----
    const slotsFree = Math.min(
      MAX_POSITIONS - state.committedPositionCount(),
      state.hello.caps.max_open_positions - state.committedPositionCount(),
    );
    if (slotsFree > 0 && nowT - lastBuyT >= BUY_COOLDOWN_SEC) {
      const probe = probeDue();
      let bestMint: string | null = null;
      let bestScore = probe ? 0.35 : SCORE_MIN;
      for (const mint of tradedNow) {
        const score = scoreCoin(state, mint, probe);
        if (score > bestScore) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const isProbe = probe && bestScore < SCORE_MIN;
        const stake = stakeFor(state, bestMint, bestScore, isProbe);
        const tx = state.txFeeLamports();
        if (stake >= LAMPORTS_PER_SOL / 80n && state.freeCashLamports() > stake + tx) {
          const clientId = state.clientId();
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: stake,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: clientId,
          });
          pendingBuy.set(clientId, {
            price: priceOf(state, bestMint),
            t: nowT,
            probe: isProbe,
          });
          coinOf(bestMint).everBought = true;
          lastBuyT = nowT;
        }
      }
    }

    // Prune history of coins that went quiet and are not held, so a long
    // window cannot grow memory without bound.
    if (batch.seq % 4000 === 3999) {
      for (const [mint, c] of coins) {
        if (!held.has(mint) && nowT - c.lastT > 7200) coins.delete(mint);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
