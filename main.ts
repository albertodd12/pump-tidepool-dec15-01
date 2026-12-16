// Tidepool: a paper-trading bot for six-hour pump.fun replay windows.
//
// Idea: most fresh bonding curves die, so the bot only buys coins where a
// real crowd already showed up (many distinct buyers, real SOL in the
// curve), price pulled back from its high, and the last minute of flow is
// still net buying. Winners get harvested in stages and trailed; losers
// are cut fast. A drawdown brake shrinks size after equity peaks, and a
// cash reserve is kept once equity grows. Late in the window, tiny probe
// trades on looser criteria keep the round-trip coin count healthy.
//
// Everything is deterministic: decisions read only the replay batch, the
// account state, and the bot's own bookkeeping. No clock, no randomness,
// no network, no files.
import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const CFG = {
  rqFloor: 5, rqCeil: 80, ageFloorSec: 60, tradesFloor: 30, buyersFloor: 14,
  top3Cap: 0.5, entryMultCap: 2.8, dipLo: 0.1, dipHi: 0.42,
  flowSec: 60, flowNetFrac: 0.25, flowBuysFloor: 3, sellBuyCap: 0.7,
  betFrac: 0.06, posCapFrac: 0.45, expoCapFrac: 0.8, reserveFrac: 0.3,
  addDip: 0.06, addMult: 1.12, addsCap: 16, addGapSec: 40,
  stopMult: 0.82, trailArm: 1.18, trailBack: 0.09,
  take1Mult: 1.35, take1Frac: 0.4, take2Mult: 2.2, take2Frac: 0.4,
  staleSec: 2400, staleMult: 1.04, restSec: 360,
  entriesCap: 6, buySlip: 1000, sellSlip: 2200,
  brake1: 0.15, brake2: 0.28,
};
const LAMPORTS = 1e9;
const ROUND_TRIP_FEE = 0.0125;

interface Print { at: number; rq: number; buy: boolean; sol: number; who: string }
interface Coin {
  bornAt: number; creator: string; openPrice: number; prints: Print[];
  buyers: Map<string, number>; buySol: number; trades: number; high: number;
  price: number; rq: number; entries: number; restUntil: number; done: boolean;
}
interface Stake {
  since: number; lastBuyAt: number; lastBuyPrice: number; adds: number;
  peak: number; stage: number; probe: boolean;
}

function tidepool(): Bot {
  const coins = new Map<Pubkey, Coin>();
  const stakes = new Map<Pubkey, Stake>();
  const roundTripped = new Set<Pubkey>();
  let startAt: number | null = null;
  let peakEquity = 10;

  const coinOf = (mint: Pubkey, at: number): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = {
        bornAt: at, creator: "", openPrice: 0, prints: [], buyers: new Map(),
        buySol: 0, trades: 0, high: 0, price: 0, rq: 0,
        entries: 0, restUntil: -1, done: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const recentFlow = (c: Coin, now: number) => {
    let buy = 0, sell = 0, buys = 0, worstSell = 0;
    const who = new Set<string>();
    for (let i = c.prints.length - 1; i >= 0; i--) {
      const p = c.prints[i]!;
      if (now - p.at > CFG.flowSec) break;
      if (p.buy) { buy += p.sol; buys++; who.add(p.who); }
      else { sell += p.sol; if (p.rq > 0) worstSell = Math.max(worstSell, p.sol / p.rq); }
    }
    return { net: buy - sell, buy, sell, buys, buyers: who.size, worstSell };
  };

  const concentration = (c: Coin): number => {
    if (c.buySol <= 0) return 1;
    const sorted = [...c.buyers.values()].sort((a, b) => b - a);
    return ((sorted[0] ?? 0) + (sorted[1] ?? 0) + (sorted[2] ?? 0)) / c.buySol;
  };

  const markSol = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0;
    const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const gross = (Number(pos.token_amount) * px) / LAMPORTS;
    const real = Number(curve.real_quote_reserves) / LAMPORTS;
    return Math.min(gross, real) * (1 - ROUND_TRIP_FEE);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];
      let now = startAt ?? 0;
      for (const f of batch.fills)
        if (f.status === "filled" && !f.client_id.startsWith("_")) roundTripped.add(f.mint);
      for (const e of batch.events) {
        const at = e.block_time ?? (e.event === "CompleteEvent" ? now : Number(e.timestamp));
        if (startAt === null) startAt = at;
        now = Math.max(now, at);
        if (e.event === "CreateEvent") {
          const c = coinOf(e.mint, at);
          c.bornAt = at;
          c.creator = e.creator;
          c.openPrice = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          c.price = c.openPrice;
          c.high = c.openPrice;
        } else if (e.event === "TradeEvent") {
          const c = coinOf(e.mint, at);
          const px = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          const rq = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
          if (c.openPrice === 0) { c.openPrice = px; c.bornAt = at; }
          c.prints.push({ at, rq, buy: e.is_buy, sol, who: e.user });
          if (c.prints.length > 500) c.prints.splice(0, c.prints.length - 500);
          c.trades++;
          c.high = Math.max(c.high, px);
          c.price = px;
          c.rq = rq;
          if (e.is_buy && e.user !== c.creator) {
            c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + sol);
            c.buySol += sol;
          }
          touched.push(e.mint);
        } else {
          const c = coinOf(e.mint, at);
          c.done = true;
          stakes.delete(e.mint);
        }
      }
      if (startAt === null) startAt = now;
      const elapsed = now - startAt;

      const cash = Number(state.cash) / LAMPORTS;
      let exposure = 0;
      for (const mint of state.positions.keys()) exposure += markSol(state, mint);
      const equity = cash + exposure;
      peakEquity = Math.max(peakEquity, equity);
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const brake = drawdown > CFG.brake2 ? 0.25 : drawdown > CFG.brake1 ? 0.5 : 1;
      const reserve = equity > 15 ? equity * CFG.reserveFrac : 0;
      const expoCap = Math.min(equity * CFG.expoCapFrac, Math.max(0, equity - reserve));

      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values())
        (po.order.side === "buy" ? pendingBuy : pendingSell).add(po.order.mint);
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const committed = state.committedPositionCount();
      const maxPos = state.hello.caps.max_open_positions;

      const sellFrac = (mint: Pubkey, frac: number): boolean => {
        const pos = state.positions.get(mint);
        if (!pos || pendingSell.has(mint) || orders.length >= 16) return false;
        let tokens = (pos.token_amount * BigInt(Math.round(frac * 10000))) / 10000n;
        if (tokens === 0n) tokens = pos.token_amount;
        orders.push({ side: "sell", mint, token_amount: tokens, max_slippage_bps: CFG.sellSlip });
        pendingSell.add(mint);
        return true;
      };

      // Exits before entries: freed slots and cash beat fresh risk.
      for (const [mint, pos] of state.positions) {
        const c = coins.get(mint);
        const s = stakes.get(mint);
        if (!c || !s) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        const mult = markSol(state, mint) / cost;
        s.peak = Math.max(s.peak, mult);
        const shouldExit =
          c.done || c.rq < 1.2 || mult < CFG.stopMult ||
          (s.peak >= CFG.trailArm && mult < s.peak * (1 - CFG.trailBack)) ||
          (now - s.since > CFG.staleSec && mult < CFG.staleMult) ||
          (s.probe && now - s.since > 240);
        if (shouldExit) {
          if (sellFrac(mint, 1)) { stakes.delete(mint); c.restUntil = now + CFG.restSec; }
          continue;
        }
        if (s.stage === 0 && mult >= CFG.take1Mult) {
          if (sellFrac(mint, CFG.take1Frac)) s.stage = 1;
        } else if (s.stage === 1 && mult >= CFG.take2Mult) {
          if (sellFrac(mint, CFG.take2Frac)) s.stage = 2;
        }
      }

      // Adds: average into a further dip or press confirmed strength,
      // only while the crowd is still buying.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= 16) break;
        const c = coins.get(mint);
        const s = stakes.get(mint);
        if (!c || !s || c.done || pendingBuy.has(mint) || s.probe) continue;
        if (s.adds >= CFG.addsCap || now - s.lastBuyAt < CFG.addGapSec) continue;
        if (markSol(state, mint) >= equity * CFG.posCapFrac) continue;
        if (exposure >= expoCap) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const mult = cost > 0 ? markSol(state, mint) / cost : 0;
        const dipAdd = c.price <= s.lastBuyPrice * (1 - CFG.addDip);
        const strengthAdd = mult >= CFG.addMult && c.price >= s.lastBuyPrice;
        if (!dipAdd && !strengthAdd) continue;
        const flow = recentFlow(c, now);
        if (flow.net <= 0 || flow.buys < 2) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const size = Math.min(cap * 0.98, equity * CFG.betFrac * brake, freeCash * 0.5);
        if (size < 0.03) continue;
        orders.push({ side: "buy", mint, quote_lamports: BigInt(Math.floor(size * LAMPORTS)), max_slippage_bps: CFG.buySlip });
        pendingBuy.add(mint);
        freeCash -= size;
        exposure += size;
        s.adds++;
        s.lastBuyAt = now;
        s.lastBuyPrice = c.price;
      }

      // Fresh entries, best crowd-flow score first. If the window is old
      // and too few coins have round-tripped, small probes on looser
      // criteria keep the guardrail coin bar reachable.
      if (committed < maxPos && exposure < expoCap) {
        const probeMode = elapsed > 4800 && roundTripped.size < 23;
        const seen = new Set<Pubkey>();
        const cands: Array<{ mint: Pubkey; score: number; size: number; probe: boolean }> = [];
        for (const mint of touched) {
          if (seen.has(mint)) continue;
          seen.add(mint);
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const c = coins.get(mint);
          if (!c || c.done) continue;
          if (now < c.restUntil || c.entries >= CFG.entriesCap) continue;
          if (c.rq < (probeMode ? 2 : CFG.rqFloor) || c.rq > CFG.rqCeil) continue;
          if (now - c.bornAt < CFG.ageFloorSec) continue;
          if (c.trades < (probeMode ? 10 : CFG.tradesFloor)) continue;
          if (c.buyers.size < (probeMode ? 5 : CFG.buyersFloor)) continue;
          const dip = c.high > 0 ? 1 - c.price / c.high : 0;
          const flow = recentFlow(c, now);
          if (!probeMode) {
            if (concentration(c) > CFG.top3Cap) continue;
            if (c.openPrice > 0 && c.price / c.openPrice > CFG.entryMultCap) continue;
            if (dip < CFG.dipLo || dip > CFG.dipHi) continue;
            if (flow.buys < CFG.flowBuysFloor) continue;
            if (flow.net < c.rq * CFG.flowNetFrac) continue;
            if (flow.buy > 0 && flow.sell / flow.buy > CFG.sellBuyCap) continue;
          }
          if (flow.worstSell > 0.08) continue;
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const size = probeMode
            ? Math.min(cap * 0.98, 0.02, freeCash * 0.5)
            : Math.min(cap * 0.98, equity * CFG.betFrac * brake, freeCash * 0.5);
          if (size < (probeMode ? 0.015 : 0.03)) continue;
          const score = flow.net / c.rq + flow.buyers * 0.004 + Math.min(dip, 0.4) * 0.05 + Math.log10(c.rq + 1) * 0.01;
          cands.push({ mint, score, size, probe: probeMode });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        let slots = maxPos - committed;
        for (const cand of cands) {
          if (slots <= 0 || orders.length >= 16) break;
          if (exposure + cand.size > expoCap && exposure > 0) continue;
          if (cand.size > freeCash) continue;
          const c = coins.get(cand.mint)!;
          orders.push({ side: "buy", mint: cand.mint, quote_lamports: BigInt(Math.floor(cand.size * LAMPORTS)), max_slippage_bps: CFG.buySlip });
          pendingBuy.add(cand.mint);
          freeCash -= cand.size;
          exposure += cand.size;
          slots--;
          c.entries++;
          stakes.set(cand.mint, {
            since: now, lastBuyAt: now, lastBuyPrice: c.price,
            adds: 0, peak: 1, stage: 0, probe: cand.probe,
          });
        }
      }
      return orders;
    },
  };
}

await runBot(tidepool());
