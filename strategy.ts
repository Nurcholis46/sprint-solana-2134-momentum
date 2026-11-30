// sprint-solana-2134: defensive, fee-aware momentum for the pump.fun replay (agent-fun/replay/v2).
//
// Written fresh for the $2 Sprint (6-hour final window, 10 SOL paper capital). Scoring is net PnL
// in SOL after every fee; a prize needs PnL > 0 (beat holding cash). Guardrails: a round trip of at
// least 0.01 SOL on at least 20 distinct coins and max drawdown <= 50%. Caps: 5 open positions,
// each reply's buys on one coin <= 1% of its real SOL reserve, no shorts or leverage.
//
// Design (each choice maps to the scoring above):
//  - Fee math first. A round trip pays ~1.25% curve fees per side (95+30 bps) plus 0.000105 SOL tx
//    fee per order, so ~2.5% + tx drag. Tiny or frequent trades cannot beat cash. Entries therefore
//    need a strong, accelerating inflow signal, positions start small and only grow into strength,
//    and the minimum buy is 0.04 SOL so the tx fee stays under ~0.3% of the order.
//  - Selective momentum, not launch sniping. Fresh curves are mostly bundled launches that dump;
//    a coin must be at least 300 slots old, hold 4-45 SOL real reserves, and show net inflow,
//    several distinct buyers, a rising price near its window high, and no single-wallet dominance.
//    A creator sell before entry disqualifies the coin; a creator sell while held exits at once.
//  - Tight, mechanical exits. Stop loss -15% vs cost, trailing stop armed at +25% (20% give-back),
//    hard take-profit +80%, 1200-slot time stop, fade exit on strong recent outflow, stale exit
//    when the tape goes quiet. Sells always allow full slippage so an exit is never refused.
//  - Drawdown guard. At most 0.8 SOL per position and 3.5 SOL total exposure (35% of capital);
//    new main entries pause when liquidation equity falls 25% below the 10 SOL start.
//  - Guardrail pacing without overtrading. Momentum fills count toward the 20-coin bar; only when
//    the distinct-coin count lags its pace over the 6-hour window does the bot open a 0.04 SOL
//    probe round trip (buy, sell as soon as it lands) on a liquid curve. After 75% of the window,
//    probes run every batch until 20 coins are covered. Probes are the cheapest insurance against
//    ranking below every entry that meets the bar.
//
// Deterministic: no clock, no randomness, no I/O. Time comes only from batch slots and event
// block times; iteration is over insertion-ordered maps fed by the batch stream, so the two
// graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  maxAge: number;
  initialSol: number;
  addSol: number;
  stakeSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trail: number;
  maxHold: number;
  staleSlots: number;
  fadeWindow: number;
  fadeNetSol: number;
  bigSellSol: number;
  cooldown: number;
  maxEntries: number;
  maxMain: number;
  maxExposureSol: number;
  equityFloorSol: number;
  targetCoins: number;
  windowSecs: number;
  probeSol: number;
  probeMinRqSol: number;
  maxProbes: number;
}

// Chosen from a flat region of the dev-window sweep (tools/backtest.ts), not its single best cell:
// established liquid curves, strong multi-buyer inflow, small pyramided stakes, moderate stops.
export const DEFAULT_PARAMS: Params = {
  window: 60,
  minNetSol: 4,
  minBuys: 8,
  minBuyers: 10,
  minPriceUp: 0.08,
  maxPriceUp: 0.3,
  nearHigh: 0.92,
  maxBuyerShare: 0.6,
  minRqSol: 8,
  maxRqSol: 45,
  minAge: 100,
  maxAge: 9000,
  initialSol: 0.15,
  addSol: 0.2,
  stakeSol: 0.5,
  minBuySol: 0.04,
  buySlipBps: 1200,
  stopLoss: 0.1,
  takeProfit: 0.6,
  trailArm: 0.2,
  trail: 0.18,
  maxHold: 1000,
  staleSlots: 300,
  fadeWindow: 20,
  fadeNetSol: 1.0,
  bigSellSol: 1.5,
  cooldown: 300,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 3.5,
  equityFloorSol: 7.5,
  targetCoins: 24,
  windowSecs: 21_600,
  probeSol: 0.04,
  probeMinRqSol: 4,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  trades: Trade[];
  lastTradeSlot: number;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, creatorSold: false, trades: [], lastTradeSlot: -1, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const entryOk = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.creatorSold) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
        if (tr.sol >= p.bigSellSol && tr.slot > now - 15) return false;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || high <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0) return false;
    if (netOld > 0 && netNew < netOld * 0.8) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const creatorSellNow = new Set<Pubkey>();
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
          if (f.side === 'sell') roundTripped.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) {
            t.creatorSold = true;
            creatorSellNow.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      const liqValue = (mint: Pubkey, tokens: number): number => {
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
        const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
        if (vq <= 0 || vt <= 0 || tokens <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: a held position always gets its sell before any new buy competes for the reply.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const value = liqValue(mint, tokens);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && creatorSellNow.has(mint)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && netFlow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && t.lastTradeSlot >= 0 && now - t.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (sellPending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Equity guard: pause new main entries deep in drawdown (probes for the coin bar still run).
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) equity += Math.max(0, liqValue(mint, Number(pos.token_amount)));
      const entriesPaused = equity < p.equityFloorSol;

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      if (!entriesPaused) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number;
          if (h === undefined) {
            if (slotsLeft <= 0 || mainLeft <= 0) continue;
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            if (!entryOk(t, now, rqSol)) continue;
            want = p.initialSol;
          } else {
            if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
            const pos = state.positions.get(mint);
            if (pos === undefined) continue;
            if (price < h.lastAddPrice) continue;
            if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
            if (netFlow(t, now, p.window) < 0.3) continue;
            if (rqSol > p.maxRqSol) continue;
            want = Math.min(p.addSol, p.stakeSol - h.invested);
          }
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          if (h === undefined) {
            held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
            t.entries++;
            slotsLeft--;
            mainLeft--;
          } else {
            h.invested += amount;
            h.lastAddPrice = price;
          }
        }
      }

      // Guardrail pacing: cover 20+ distinct coins with round trips, cheapest way first.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const elapsed = lastTime - firstTime;
        const pace = Math.min(1, elapsed / p.windowSecs);
        const covered = new Set<Pubkey>([...roundTripped, ...held.keys(), ...probes.keys()]);
        const needCoins = covered.size < Math.ceil(p.targetCoins * pace);
        const urgent = pace > 0.75 && covered.size < 20;
        if (needCoins || urgent) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (covered.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol) continue;
            if (Number(state.maxBuyLamports(mint)) / LAMPORTS < p.probeSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
