// Selective momentum bot for the pump.fun 6h paper sprint.
//
// Idea: most fresh pump.fun curves bleed to zero, and every round trip pays
// curve fees on both sides plus a tx fee, so churn is a slow way to lose.
// This bot therefore trades rarely and deliberately:
//   - it watches every mint's price/activity history across batches,
//   - it only buys a mint that is already in a clear short-term uptrend
//     (price up strongly over the lookback, still rising recently, with
//     rising trade activity and buy-side dominance) and has real liquidity,
//   - position size is small and fixed, spread over at most 8 mints,
//   - every position has a hard stop-loss and take-profit,
//   - a portfolio drawdown cap stops all new buys,
//   - no new buys late in the run, and no re-buying a mint after exiting it.
//
// Deterministic: no clock, no randomness, no environment reads. All timing
// is measured in slots taken from the batches themselves.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

// ---- tuning constants (conservative: fees must not eat the edge) ----
const MAX_POSITIONS = 8;
const POSITION_LAMPORTS = (LAMPORTS_PER_SOL * 40n) / 100n; // 0.40 SOL per entry
const MIN_BUY_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 100n; // skip dust-sized caps
const LOOKBACK_SLOTS = 360; // ~2.4 minutes of chain time
const RECENT_SLOTS = 90;
const MIN_HISTORY_SLOTS = 150; // need some track record before trusting a trend
const MIN_TREND_GAIN = 0.14; // +14% over the lookback
const MAX_TREND_GAIN = 1.60; // already vertical: too late, skip
const MIN_RECENT_GAIN = 0.03; // still rising in the recent window
const MIN_REAL_RESERVE_SOL = 4; // real SOL in the curve: some depth
const MAX_REAL_RESERVE_SOL = 70; // near migration the easy move is gone
const MIN_RECENT_TRADES = 6;
const MIN_BUY_SHARE = 0.62; // buys must dominate recent flow
const STOP_LOSS = 0.80; // exit at -20% vs cost
const TAKE_PROFIT = 1.45; // exit at +45% vs cost
const TRAIL_ARM = 1.25; // once +25%, trail the peak...
const TRAIL_DROP = 0.88; // ...and exit on a 12% pullback from that peak
const DRAWDOWN_FLOOR = 0.92; // equity below 92% of capital: no new buys
const BUY_CUTOFF_ELAPSED = 40_000; // slots after first batch: stop opening
const FORCE_EXIT_ELAPSED = 52_000; // flatten ourselves before the window ends
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1500;
const MAX_HOLD_SLOTS = 9_000; // ~1h: a trend that went nowhere frees its slot

interface Snap {
  slot: number;
  price: number; // virtual quote per virtual token, scaled
  realSol: number;
}

interface Flow {
  slot: number;
  buys: number;
  sells: number;
}

const history = new Map<string, Snap[]>();
const flow = new Map<string, Flow[]>();
const peakValue = new Map<string, number>(); // best mark/cost ratio seen per held mint
const exited = new Set<string>(); // mints we already traded: never re-enter
const heldSince = new Map<string, number>(); // first slot a position was seen
let firstSlot = -1;
let capital = 0n;

// Price as a float: scale the bigint ratio so small reserves keep precision.
function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number((vQuote * 1_000_000_000n) / vToken) / 1e9;
}

// Approximate SOL received for selling `tokens` into the curve, before fees.
function sellProceeds(vQuote: bigint, vToken: bigint, tokens: bigint): bigint {
  if (tokens === 0n || vToken === 0n) return 0n;
  return (vQuote * tokens) / (vToken + tokens);
}

function recordBatch(state: BotState, batch: Batch): void {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      touched.add(e.mint);
      let f = flow.get(e.mint);
      if (!f) flow.set(e.mint, (f = []));
      const last = f[f.length - 1];
      if (last && last.slot === batch.slot) {
        if (e.is_buy) last.buys++;
        else last.sells++;
      } else {
        f.push({ slot: batch.slot, buys: e.is_buy ? 1 : 0, sells: e.is_buy ? 0 : 1 });
      }
      while (f.length > 0 && f[0].slot < batch.slot - LOOKBACK_SLOTS) f.shift();
    } else if (e.event === 'CreateEvent') {
      touched.add(e.mint);
    }
  }
  for (const mint of touched) {
    const c = state.curves.get(mint);
    if (!c || c.complete) continue;
    let h = history.get(mint);
    if (!h) history.set(mint, (h = []));
    const snap: Snap = {
      slot: batch.slot,
      price: priceOf(c.virtual_quote_reserves, c.virtual_token_reserves),
      realSol: Number(c.real_quote_reserves) / 1e9,
    };
    const last = h[h.length - 1];
    if (last && last.slot === batch.slot) h[h.length - 1] = snap;
    else h.push(snap);
    while (h.length > 2 && h[0].slot < batch.slot - LOOKBACK_SLOTS - 60) h.shift();
  }
}

// Snapshot closest to (but not after) a target slot, or null if history is short.
function snapAt(h: Snap[], targetSlot: number): Snap | null {
  let best: Snap | null = null;
  for (const s of h) {
    if (s.slot <= targetSlot) best = s;
    else break;
  }
  return best;
}

function recentFlow(mint: string, nowSlot: number): { trades: number; buyShare: number } {
  const f = flow.get(mint);
  if (!f) return { trades: 0, buyShare: 0 };
  let buys = 0;
  let sells = 0;
  for (const x of f) {
    if (x.slot >= nowSlot - RECENT_SLOTS) {
      buys += x.buys;
      sells += x.sells;
    }
  }
  const trades = buys + sells;
  return { trades, buyShare: trades === 0 ? 0 : buys / trades };
}

function equityLamports(state: BotState): bigint {
  let eq = state.cash;
  for (const [mint, pos] of state.positions) {
    const c = state.curves.get(mint);
    if (c) eq += sellProceeds(c.virtual_quote_reserves, c.virtual_token_reserves, pos.token_amount);
  }
  return eq;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  recordBatch(state, batch);
  const elapsed = batch.slot - firstSlot;
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;

  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // ---- exits first: stop-loss, take-profit, trailing stop, end of window ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (pendingSell.has(mint)) continue;
    const c = state.curves.get(mint);
    if (!c || c.complete || pos.cost_lamports === 0n) continue;
    const value = sellProceeds(c.virtual_quote_reserves, c.virtual_token_reserves, pos.token_amount);
    const ratio = Number(value) / Number(pos.cost_lamports);
    const peak = Math.max(peakValue.get(mint) ?? ratio, ratio);
    peakValue.set(mint, peak);
    if (!heldSince.has(mint)) heldSince.set(mint, batch.slot);
    const stop = ratio <= STOP_LOSS;
    const take = ratio >= TAKE_PROFIT;
    const trail = peak >= TRAIL_ARM && ratio <= peak * TRAIL_DROP;
    const stale = batch.slot - (heldSince.get(mint) ?? batch.slot) >= MAX_HOLD_SLOTS && ratio < 1.1;
    if (stop || take || trail || stale || elapsed >= FORCE_EXIT_ELAPSED) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      exited.add(mint);
      peakValue.delete(mint);
      heldSince.delete(mint);
    }
  }

  // ---- entries: selective momentum, small size, hard portfolio guards ----
  if (elapsed >= BUY_CUTOFF_ELAPSED) return orders;
  if (capital > 0n && equityLamports(state) * 100n < capital * BigInt(Math.round(DRAWDOWN_FLOOR * 100))) {
    return orders;
  }
  let open = state.committedPositionCount();
  let free = state.freeCashLamports();
  if (open >= MAX_POSITIONS) return orders;

  interface Candidate { mint: string; score: number; size: bigint }
  const candidates: Candidate[] = [];
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const mint = e.mint;
    if (exited.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
    if (candidates.some((x) => x.mint === mint)) continue;
    const c = state.curves.get(mint);
    if (!c || c.complete) continue;
    const h = history.get(mint);
    if (!h || h.length < 3) continue;
    const now = h[h.length - 1];
    if (now.slot !== batch.slot || now.price <= 0) continue;
    if (now.realSol < MIN_REAL_RESERVE_SOL || now.realSol > MAX_REAL_RESERVE_SOL) continue;
    if (now.slot - h[0].slot < MIN_HISTORY_SLOTS) continue;
    const base = snapAt(h, batch.slot - LOOKBACK_SLOTS) ?? h[0];
    const recent = snapAt(h, batch.slot - RECENT_SLOTS);
    if (!recent || base.price <= 0 || recent.price <= 0) continue;
    const trendGain = now.price / base.price - 1;
    const recentGain = now.price / recent.price - 1;
    if (trendGain < MIN_TREND_GAIN || trendGain > MAX_TREND_GAIN) continue;
    if (recentGain < MIN_RECENT_GAIN) continue;
    const { trades, buyShare } = recentFlow(mint, batch.slot);
    if (trades < MIN_RECENT_TRADES || buyShare < MIN_BUY_SHARE) continue;
    const sizeCap = (state.maxBuyLamports(mint) * 90n) / 100n;
    const size = POSITION_LAMPORTS < sizeCap ? POSITION_LAMPORTS : sizeCap;
    if (size < MIN_BUY_LAMPORTS) continue;
    candidates.push({ mint, score: trendGain * buyShare, size });
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    if (orders.length >= cap || open >= MAX_POSITIONS) break;
    if (free < cand.size + state.txFeeLamports()) break;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.size, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= cand.size + state.txFeeLamports();
    open++;
  }
  return orders;
}

await runBot({
  onHello(state) {
    capital = BigInt(state.hello.capital.lamports);
  },
  onBatch: decide,
});
