// Pump.fun 6H Paper Bot Sprint — a deterministic momentum bot for the
// agent-fun/replay/v2 line protocol.
//
// The bot speaks newline-delimited JSON on stdin/stdout in lockstep with the
// harness: it reads one `hello`, then answers every `batch` with exactly one
// `reply` echoing the batch seq, and exits silently on `done`. It uses only
// the Node standard library and keeps no state outside the process.
//
// Strategy in one paragraph: watch every mint created inside the window via
// the TradeEvents the batches carry, and buy a small fixed quote into young
// coins whose recent flow is overwhelmingly net-buy (4:1 buy/sell quote, at
// least 1.5 SOL of net buying, at least 2 SOL of gross buys over 12+ trades)
// while their real SOL reserve is in a healthy early band and the price has
// not already run 2.5x from creation. Selectivity is the whole edge: an
// earlier loose version traded 500+ coins at a 25% win rate and bled fees,
// and a stricter one still lost because a fixed +26% take-profit amputated
// exactly the rare 3-10x runners that must pay for the many small losers.
// So exits are asymmetric now: no fixed take-profit at all — once a
// position is up +30%, its peak proceeds are tracked and the whole
// position is sold when proceeds fall back to 73% of that peak, banking
// whatever the run gives; a +400% ceiling banks a parabolic move outright.
// Losses stay boring: a -12% stop-loss, a 450-slot time stop, or the coin's
// recent flow flipping net-negative all close the position. Positions are tiny next to the 10 SOL bankroll, at
// most five are open at once, and no mint is ever re-bought after a round
// trip, so even the stricter filter comfortably builds the 20-coin
// round-trip count the guardrails ask for while drawdown stays a rounding
// error next to the 50% cap.
//
// Determinism: no clock, no randomness. Every decision is a pure function of
// the lines received so far; iteration order is insertion order or an
// explicit sort, and client ids come from a simple counter.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Tunables (lamports are SOL * 1e9; slots are Solana slots, ~0.4 s each).

/** Fixed buy size before the reserve cap clamps it: 0.05 SOL. Bumped from
 *  0.04: entries are rarer and stricter now, so each one carries a bit more
 *  size to clear curve + tx fees, while the 0.5 SOL exposure cap still
 *  bounds the whole book. */
const TARGET_BUY_LAMPORTS = 50_000_000n;
/** Never let one buy exceed this share of the per-reply reserve cap. */
const CAP_SAFETY_BPS = 9_000n; // 90% of the cap
/** Smallest buy worth sending: below the 0.01 SOL round-trip floor is dust. */
const MIN_BUY_LAMPORTS = 20_000_000n;
/** Real SOL reserve band for entries: 8 SOL .. 80 SOL. The floor was raised
 *  from 5 SOL: sub-8-SOL reserves are dust coins whose flow signal is mostly
 *  fee-churn noise, and they were a steady source of negative-expectancy
 *  round trips. */
const MIN_RESERVE_LAMPORTS = 8_000_000_000n;
const MAX_RESERVE_LAMPORTS = 80_000_000_000n;
/** A mint is only "young" for this many slots after its CreateEvent. */
const MAX_COIN_AGE_SLOTS = 2_000;
/** Flow is judged over the trades of the last this many slots. */
const FLOW_WINDOW_SLOTS = 120;
/** Minimum number of trades inside the flow window before flow means much.
 *  Raised from 10: a handful of trades is too easy for one wallet to fake. */
const MIN_WINDOW_TRADES = 12;
/** Minimum total buy quote inside the flow window: 2 SOL. */
const MIN_WINDOW_BUY_LAMPORTS = 2_000_000_000n;
/** Buy quote must beat sell quote by at least this ratio inside the window.
 *  Raised from 3:1 to 4:1 — only one-sided demand counts as momentum. */
const FLOW_BUY_RATIO_NUM = 4n;
const FLOW_BUY_RATIO_DEN = 1n;
/** Net buy quote (buys minus sells) inside the window must also clear this
 *  absolute floor: 1.5 SOL. A 4:1 ratio on dust volume (0.03 SOL of buys
 *  against 0.01 SOL of sells) is not conviction, and ratio-only gating let
 *  exactly those thin windows through. */
const MIN_WINDOW_NET_BUY_LAMPORTS = 1_500_000_000n;
/** Skip coins whose price already ran past this multiple of the create price.
 *  Lowered from 3x to 2.5x: entries after a big first impulse were the
 *  chronic losers, bought at the top with no room left to ride. Kept as a
 *  NUM/DEN pair so the compare stays exact integer arithmetic. */
const MAX_PRICE_MULTIPLE_NUM = 5n;
const MAX_PRICE_MULTIPLE_DEN = 2n;
/** Runner arm: once estimated proceeds reach entry cost * 130 / 100 the
 *  trailing exit arms and the position's peak proceeds start to matter.
 *  Below +30% a dip is just noise on a young coin, so nothing trails. */
const TRAIL_ARM_NUM = 130n;
/** Trailing exit: once armed, sell when proceeds fall to this share of the
 *  peak proceeds (73 / 100). The give-back band is wide enough to survive
 *  ordinary pullbacks inside a real run, tight enough to bank most of it. */
const TRAIL_KEEP_NUM = 73n;
/** Ceiling exit: proceeds at entry cost * 500 / 100 (+400%) bank outright —
 *  a move that vertical rarely keeps going, and the trailing band would
 *  give back too much of it on the way down. */
const CEILING_NUM = 500n;
/** Stop loss: estimated sell proceeds fall to entry cost * 88 / 100 (-12%).
 *  Slow bleeders give back more than the winners make; cutting early also
 *  frees the slot sooner. The runner exit, not the stop, is what changed
 *  the payoff shape — the stop stays in the same tight band as before. */
const STOP_LOSS_NUM = 88n;
const RATIO_DEN = 100n;
/** Time stop: leave after this many slots in the position. Extended from
 *  300 to 450: the trailing exit now does the profit-taking, so a runner
 *  that is still climbing gets room to climb; the stop only evicts
 *  positions whose momentum stalled without ever arming the trail. */
const TIME_STOP_SLOTS = 450;
/** Total open exposure (cost + pending buys) is kept under 0.5 SOL. */
const MAX_EXPOSURE_LAMPORTS = 500_000_000n;
/** Slippage guard sent on every order: effectively none (fills are priced by
 *  the curve at fill time; a tight guard only earns max_slippage rejects). */
const MAX_SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------------------
// Wire types (only the fields this bot reads; u64s arrive as decimal strings).

interface HelloMsg {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface TradeEventMsg {
  event: 'TradeEvent';
  mint: string;
  is_buy: boolean;
  quote_amount: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves: string;
  real_token_reserves: string;
}

interface CreateEventMsg {
  event: 'CreateEvent';
  mint: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
}

interface CompleteEventMsg {
  event: 'CompleteEvent';
  mint: string;
}

type ChainEventMsg = TradeEventMsg | CreateEventMsg | CompleteEventMsg | { event: string; mint?: string };

interface MarkMsg {
  mint: string;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface FillMsg {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  slot: number;
}

interface PositionMsg {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEventMsg[];
  marks: MarkMsg[];
  fills: FillMsg[];
  account: { cash_lamports: string; positions: PositionMsg[] };
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// Per-mint market state, rebuilt purely from the events the batches carry.

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
}

interface MintState {
  createdSlot: number;
  /** Virtual reserves at creation, for the already-ran-too-far check. */
  createVq: bigint;
  createVt: bigint;
  /** Latest post-trade reserves seen in events (recorded curve, no own flow). */
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  /** Latest reserves from batch marks (own impact included), held mints only. */
  markVq: bigint | null;
  markVt: bigint | null;
  trades: RecentTrade[];
  complete: boolean;
}

/** Book-keeping for a position we opened ourselves. */
interface MyPosition {
  entrySlot: number;
  /** Numerator of the fraction of the position to offer per sell (starts at
   *  100; a max_order_size reject on a sell lowers it so the retry fits). */
  sellPercent: bigint;
  /** Highest estimated sell proceeds seen for this position so far; the
   *  trailing exit measures the current proceeds against this peak. */
  peakProceeds: bigint;
}

const mints = new Map<string, MintState>();
const myPositions = new Map<string, MyPosition>();
/** Mints whose round trip is finished: never bought again. */
const closedMints = new Set<string>();
/** Orders sent but not yet resolved, by client_id. */
const pending = new Map<string, { mint: string; side: 'buy' | 'sell'; quote: bigint }>();

let hello: HelloMsg | null = null;
let orderCounter = 0;

function nextClientId(kind: 'buy' | 'sell'): string {
  orderCounter += 1;
  return `${kind === 'buy' ? 'b' : 's'}${orderCounter}`;
}

// ---------------------------------------------------------------------------
// Small curve helpers (constant product, mirroring sim/curve.ts).

/** SOL the curve would pay for `tokens` against virtual reserves, gross of fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

/** Drop window trades that have aged out; returns the pruned list. */
function windowTrades(st: MintState, slot: number): RecentTrade[] {
  const floor = slot - FLOW_WINDOW_SLOTS;
  st.trades = st.trades.filter((t) => t.slot > floor);
  return st.trades;
}

function windowFlow(st: MintState, slot: number): { buys: bigint; sells: bigint; count: number } {
  let buys = 0n;
  let sells = 0n;
  const list = windowTrades(st, slot);
  for (const t of list) {
    if (t.isBuy) buys += t.quote;
    else sells += t.quote;
  }
  return { buys, sells, count: list.length };
}

// ---------------------------------------------------------------------------
// Event and fill intake.

function applyEvent(ev: ChainEventMsg, slot: number): void {
  if (ev.event === 'CreateEvent') {
    const c = ev as CreateEventMsg;
    if (!mints.has(c.mint)) {
      mints.set(c.mint, {
        createdSlot: slot,
        createVq: BigInt(c.virtual_quote_reserves),
        createVt: BigInt(c.virtual_token_reserves),
        vq: BigInt(c.virtual_quote_reserves),
        vt: BigInt(c.virtual_token_reserves),
        rq: 0n,
        rt: 0n,
        markVq: null,
        markVt: null,
        trades: [],
        complete: false,
      });
    }
    return;
  }
  if (ev.event === 'TradeEvent') {
    const t = ev as TradeEventMsg;
    let st = mints.get(t.mint);
    if (st === undefined) {
      // A trade for a mint whose create we never saw (should not happen for
      // universe mints, which are all created inside the window): adopt it as
      // already-mature so it can never become an entry candidate.
      st = {
        createdSlot: slot - MAX_COIN_AGE_SLOTS - 1,
        createVq: BigInt(t.virtual_quote_reserves),
        createVt: BigInt(t.virtual_token_reserves),
        vq: 0n,
        vt: 0n,
        rq: 0n,
        rt: 0n,
        markVq: null,
        markVt: null,
        trades: [],
        complete: false,
      };
      mints.set(t.mint, st);
    }
    st.vq = BigInt(t.virtual_quote_reserves);
    st.vt = BigInt(t.virtual_token_reserves);
    st.rq = BigInt(t.real_quote_reserves);
    st.rt = BigInt(t.real_token_reserves);
    st.trades.push({ slot, isBuy: t.is_buy, quote: BigInt(t.quote_amount) });
    return;
  }
  if (ev.event === 'CompleteEvent') {
    const st = mints.get((ev as CompleteEventMsg).mint);
    if (st !== undefined) st.complete = true;
  }
}

function applyFill(fill: FillMsg): void {
  const sent = pending.get(fill.client_id);
  if (sent !== undefined) pending.delete(fill.client_id);
  if (fill.client_id.startsWith('_')) {
    // A harness close (complete / flatten / writeoff): the position is gone
    // from the account snapshot that comes with this same batch.
    myPositions.delete(fill.mint);
    closedMints.add(fill.mint);
    return;
  }
  if (fill.status === 'filled' && fill.side === 'buy') {
    const meta = myPositions.get(fill.mint);
    if (meta === undefined) {
      myPositions.set(fill.mint, { entrySlot: fill.slot, sellPercent: 100n, peakProceeds: 0n });
    }
  }
  if (fill.status === 'filled' && fill.side === 'sell') {
    myPositions.delete(fill.mint);
    closedMints.add(fill.mint);
  }
  if (fill.status === 'rejected' && fill.side === 'sell' && fill.reason === 'max_order_size') {
    // The curve could not pay for the whole position at once: offer a
    // smaller slice next time (90% of the previous slice, floor 10%).
    const meta = myPositions.get(fill.mint);
    if (meta !== undefined) {
      const next = (meta.sellPercent * 90n) / 100n;
      meta.sellPercent = next < 10n ? 10n : next;
    }
  }
}

// ---------------------------------------------------------------------------
// Decisions for one batch.

function decide(batch: BatchMsg): OrderOut[] {
  if (hello === null) return [];
  const slot = batch.slot;
  const caps = hello.caps;
  const orders: OrderOut[] = [];

  for (const fill of batch.fills) applyFill(fill);
  for (const ev of batch.events) applyEvent(ev, slot);
  for (const mark of batch.marks) {
    const st = mints.get(mark.mint);
    if (st !== undefined) {
      st.markVq = BigInt(mark.virtual_quote_reserves);
      st.markVt = BigInt(mark.virtual_token_reserves);
    }
  }

  // The account snapshot is authoritative for what we actually hold.
  const held = new Map<string, PositionMsg>();
  for (const p of batch.account.positions) {
    if (BigInt(p.token_amount) > 0n) held.set(p.mint, p);
  }
  // Forget meta for positions the account no longer shows (harness closes
  // arrive as fills, but stay defensive), and adopt any unknown position.
  for (const mint of [...myPositions.keys()]) {
    if (!held.has(mint)) {
      myPositions.delete(mint);
      closedMints.add(mint);
    }
  }
  for (const mint of held.keys()) {
    if (!myPositions.has(mint)) {
      myPositions.set(mint, { entrySlot: slot, sellPercent: 100n, peakProceeds: 0n });
    }
  }

  const pendingBuys = new Map<string, bigint>();
  const pendingSells = new Set<string>();
  for (const p of pending.values()) {
    if (p.side === 'buy') pendingBuys.set(p.mint, (pendingBuys.get(p.mint) ?? 0n) + p.quote);
    else pendingSells.add(p.mint);
  }

  // --- Exits first: they free position slots and bank the round trips. -----
  const exitMints = [...held.keys()].sort();
  for (const mint of exitMints) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pendingSells.has(mint)) continue;
    const st = mints.get(mint);
    if (st === undefined || st.complete) continue; // the harness closes completes itself
    const pos = held.get(mint)!;
    const meta = myPositions.get(mint)!;
    const tokens = BigInt(pos.token_amount);
    const cost = BigInt(pos.cost_lamports);
    const vq = st.markVq ?? st.vq;
    const vt = st.markVt ?? st.vt;
    const proceeds = sellProceeds(tokens, vq, vt);
    if (proceeds > meta.peakProceeds) meta.peakProceeds = proceeds;
    const flow = windowFlow(st, slot);
    const ceiling = cost > 0n && proceeds * RATIO_DEN >= cost * CEILING_NUM;
    const trailArmed = cost > 0n && meta.peakProceeds * RATIO_DEN >= cost * TRAIL_ARM_NUM;
    const trailExit = trailArmed && proceeds * RATIO_DEN <= meta.peakProceeds * TRAIL_KEEP_NUM;
    const stopLoss = cost > 0n && proceeds * RATIO_DEN <= cost * STOP_LOSS_NUM;
    const timeStop = slot - meta.entrySlot >= TIME_STOP_SLOTS;
    const flowFlip = flow.count >= 3 && flow.sells > flow.buys;
    if (ceiling || trailExit || stopLoss || timeStop || flowFlip) {
      const amount = (tokens * meta.sellPercent) / 100n;
      if (amount > 0n) {
        const id = nextClientId('sell');
        orders.push({ side: 'sell', client_id: id, mint, token_amount: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        pending.set(id, { mint, side: 'sell', quote: 0n });
        pendingSells.add(mint);
      }
    }
  }

  // --- Entries: young coins with strong net-buy flow. -----------------------
  let openCount = held.size;
  for (const mint of pendingBuys.keys()) {
    if (!held.has(mint)) openCount += 1;
  }
  let exposure = 0n;
  for (const p of held.values()) exposure += BigInt(p.cost_lamports);
  for (const q of pendingBuys.values()) exposure += q;

  const candidates: { mint: string; buys: bigint }[] = [];
  for (const [mint, st] of mints) {
    if (st.complete || closedMints.has(mint)) continue;
    if (held.has(mint) || pendingBuys.has(mint)) continue;
    if (slot - st.createdSlot > MAX_COIN_AGE_SLOTS) continue;
    if (st.rq < MIN_RESERVE_LAMPORTS || st.rq > MAX_RESERVE_LAMPORTS) continue;
    // Already ran too far from the create price? (cross-multiplied compare)
    if (st.createVt > 0n && st.vt > 0n && st.vq * st.createVt * MAX_PRICE_MULTIPLE_DEN > st.createVq * st.vt * MAX_PRICE_MULTIPLE_NUM) continue;
    const flow = windowFlow(st, slot);
    if (flow.count < MIN_WINDOW_TRADES) continue;
    if (flow.buys < MIN_WINDOW_BUY_LAMPORTS) continue;
    if (flow.buys * FLOW_BUY_RATIO_DEN < flow.sells * FLOW_BUY_RATIO_NUM) continue;
    if (flow.buys - flow.sells < MIN_WINDOW_NET_BUY_LAMPORTS) continue;
    candidates.push({ mint, buys: flow.buys });
  }
  // Strongest flow first; mint name breaks ties so the order is stable.
  candidates.sort((a, b) => (a.buys === b.buys ? (a.mint < b.mint ? -1 : 1) : a.buys > b.buys ? -1 : 1));

  for (const cand of candidates) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (openCount >= caps.max_open_positions) break;
    if (exposure >= MAX_EXPOSURE_LAMPORTS) break;
    const st = mints.get(cand.mint)!;
    // Per-reply cap: buys on one mint may spend at most
    // max_order_bps_of_real_reserve of its decision-time real reserve.
    const cap = (st.rq * BigInt(caps.max_order_bps_of_real_reserve)) / 10_000n;
    let quote = (cap * CAP_SAFETY_BPS) / 10_000n;
    if (quote > TARGET_BUY_LAMPORTS) quote = TARGET_BUY_LAMPORTS;
    if (quote < MIN_BUY_LAMPORTS) continue;
    if (exposure + quote > MAX_EXPOSURE_LAMPORTS) continue;
    if (quote > BigInt(batch.account.cash_lamports)) continue;
    const id = nextClientId('buy');
    orders.push({ side: 'buy', client_id: id, mint: cand.mint, quote_lamports: quote.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    pending.set(id, { mint: cand.mint, side: 'buy', quote });
    openCount += 1;
    exposure += quote;
  }

  return orders;
}

// ---------------------------------------------------------------------------
// Line protocol main loop: hello once, one reply per batch, exit on done.

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let msg: { type?: string };
    try {
      msg = JSON.parse(trimmed) as { type?: string };
    } catch {
      continue;
    }
    if (msg.type === 'hello') {
      hello = msg as unknown as HelloMsg;
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as BatchMsg;
      // Defensive: never emit a client_id from the harness's own "_"
      // namespace. The harness reserves underscore-prefixed ids for its own
      // close fills (see applyFill), so an order carrying one would corrupt
      // fill matching. nextClientId cannot produce such an id today; this
      // filter keeps that invariant true even if the id scheme ever changes.
      const orders = decide(batch).filter((o) => !o.client_id.startsWith('_'));
      const reply = { type: 'reply', seq: batch.seq, orders };
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch(() => {
  // Exit silently: anything on stdout that is not a reply is a violation.
  process.exit(1);
});
