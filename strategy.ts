// Fresh-coin momentum bot for the pump.fun 6h paper sprint.
//
// Idea: on pump.fun bonding curves, the only edge available to a 2-slot-latency
// taker paying ~1.25% per side is short-lived continuation: a young coin that
// suddenly attracts many distinct buyers, with buy volume dominating sell
// volume and price rising steadily (not vertically), tends to keep rising for
// a few minutes while attention piles in. Most coins die, so the bot is built
// around fast, mechanical exits: a hard stop, a partial take-profit, a
// trailing exit off the peak, a momentum-flip exit, and a time exit. Winners
// that keep attracting flow get pyramided once or twice (the per-order cap of
// 1% of real reserves keeps single clips small, so adding to strength is how
// size gets deployed). Creator sells blacklist a coin immediately.
//
// Guardrails: at least 20 distinct coins with a >=0.01 SOL round trip and max
// drawdown <= 50%. Clips are 0.03-0.6 SOL (well above the round-trip floor,
// small versus 10 SOL capital, so drawdown stays shallow). Entry thresholds
// relax as the window progresses, and a late-window filler track buys tiny
// clips on new coins only when the distinct-coin count is behind schedule
// and a spare slot exists, so a quiet window still clears the guardrail
// without filler trades blocking full-size signals.
//
// Everything is deterministic: decisions depend only on batch contents and
// slot numbers. No clock, no randomness, no network.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Tunable parameters. Slots are ~0.4s, so 100 slots ~ 40s, 750 ~ 5min.
const P = {
  // Entry filters (flow measured over flowWindow slots).
  flowWindow: 100,
  minRealSol: 2.5, // liquidity floor: also makes the 1%-of-reserve cap >= 0.025 SOL
  maxRealSol: 82, // stay away from curve completion / migration
  maxAgeSlots: 3600, // ~24min since creation (or first sighting)
  minBuyVol: 1.1, // SOL of buys in the flow window
  minBuys: 5,
  minBuyers: 5, // distinct buyer wallets in the flow window
  minBuyRatio: 2.1, // buyVol / (sellVol + epsilon)
  maxSingleSellShare: 0.5, // largest single sell vs window buy volume
  minMomentum: 0.03, // price change over the flow window
  maxMomentum: 0.5, // above this it is a vertical pump; do not chase
  maxBurst25: 0.3, // price change over last 25 slots; avoid buying the top tick
  maxDrawdownFromPeak: 0.22, // price vs recent peak
  maxIdleSlots: 20, // coin must have traded very recently
  maxEntriesPerMint: 2,
  reentryCooldownSlots: 700,
  // Sizing.
  maxClipSol: 0.6,
  minClipSol: 0.03,
  capUseShare: 0.92, // share of the 1%-of-reserve order cap to use
  maxCashSharePerClip: 0.25,
  buySlippageBps: 450,
  // Pyramiding into strength.
  addMinGain: 0.07,
  addMaxCount: 2,
  addCooldownSlots: 220,
  addMaxCostSol: 1.4,
  addMaxClipSol: 0.4,
  // Exits.
  stopLoss: -0.14,
  takeProfitPartial: 0.35,
  partialShare: 0.4,
  takeProfitFull: 1.2,
  trailArmGain: 0.18,
  trailGiveBack: 0.14,
  timeExitSlots: 1200,
  timeExitMinGain: 0.04,
  maxHoldSlots: 2600,
  flipWindow: 50,
  flipSellVol: 0.8,
  flipRatio: 2.0,
  minRealSolHold: 1.1,
  sellSlippageBps: 1200,
  stopSellSlippageBps: 2500,
  // Window pacing (6h ~ 54000 slots).
  windowSlots: 54000,
  noNewBuysAfter: 50500,
  flattenAfter: 53200,
  distinctTarget: 30,
};

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintState {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  trades: TradeRec[];
  hist: { slot: number; price: number }[];
  lastPrice: number;
  realSol: number;
  entries: number;
  lastExitSlot: number;
  blacklistUntil: number;
}

interface PosState {
  entrySlot: number;
  peakGain: number;
  partialDone: boolean;
  adds: number;
  lastAddSlot: number;
  filler: boolean;
}

interface Flow {
  buyVol: number;
  sellVol: number;
  buys: number;
  sells: number;
  buyers: number;
  maxSell: number;
  momentum: number;
  burst: number;
}

export class Strategy {
  private mints = new Map<string, MintState>();
  private positions = new Map<string, PosState>();
  private orderKind = new Map<string, { mint: string; kind: string }>();
  private distinctBought = new Set<string>();
  private startSlot: number | null = null;
  private orderSeq = 0;
  private batchesSeen = 0;

  private mintState(mint: string, slot: number): MintState {
    let m = this.mints.get(mint);
    if (m === undefined) {
      m = {
        mint,
        createdSlot: null,
        firstSlot: slot,
        lastSlot: slot,
        creator: null,
        creatorSold: false,
        complete: false,
        trades: [],
        hist: [],
        lastPrice: 0,
        realSol: 0,
        entries: 0,
        lastExitSlot: -1_000_000,
        blacklistUntil: -1,
      };
      this.mints.set(mint, m);
    }
    return m;
  }

  private priceAgo(m: MintState, slot: number, back: number): number {
    // Last sparse-history price at or before slot-back; 0 if none.
    let found = 0;
    for (let i = m.hist.length - 1; i >= 0; i--) {
      if (m.hist[i].slot <= slot - back) {
        found = m.hist[i].price;
        break;
      }
    }
    return found;
  }

  private recentPeak(m: MintState, slot: number, back: number): number {
    let peak = m.lastPrice;
    for (let i = m.hist.length - 1; i >= 0; i--) {
      if (m.hist[i].slot < slot - back) break;
      if (m.hist[i].price > peak) peak = m.hist[i].price;
    }
    return peak;
  }

  private flow(m: MintState, slot: number, window: number): Flow {
    let buyVol = 0;
    let sellVol = 0;
    let buys = 0;
    let sells = 0;
    let maxSell = 0;
    const buyers = new Set<string>();
    for (let i = m.trades.length - 1; i >= 0; i--) {
      const t = m.trades[i];
      if (t.slot <= slot - window) break;
      if (t.buy) {
        buyVol += t.sol;
        buys++;
        buyers.add(t.user);
      } else {
        sellVol += t.sol;
        sells++;
        if (t.sol > maxSell) maxSell = t.sol;
      }
    }
    const past = this.priceAgo(m, slot, window);
    const past25 = this.priceAgo(m, slot, 25);
    return {
      buyVol,
      sellVol,
      buys,
      sells,
      buyers: buyers.size,
      maxSell,
      momentum: past > 0 ? m.lastPrice / past - 1 : 0,
      burst: past25 > 0 ? m.lastPrice / past25 - 1 : 0,
    };
  }

  // 1 = full-strength filters; smaller when the distinct-coin pace lags, so
  // the 20-coin guardrail is cleared even in a quiet window.
  private relaxation(elapsed: number): number {
    const expected = P.distinctTarget * Math.min(1, elapsed / (P.windowSlots * 0.85));
    const deficit = expected - this.distinctBought.size;
    if (elapsed > P.windowSlots * 0.66 && this.distinctBought.size < 24) return 0.4;
    if (deficit > 12) return 0.5;
    if (deficit > 6) return 0.7;
    if (deficit > 3) return 0.85;
    return 1;
  }

  private nextId(kind: string, mint: string): string {
    const id = `${kind}${++this.orderSeq}`;
    this.orderKind.set(id, { mint, kind });
    return id;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.startSlot === null) this.startSlot = slot;
    const elapsed = slot - this.startSlot;
    this.batchesSeen++;

    // --- ingest events into per-mint state, note which mints traded ---
    const dirty = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = this.mintState(e.mint, slot);
        m.createdSlot = e.slot;
        m.creator = e.creator;
        m.lastSlot = slot;
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        if (vt > 0) m.lastPrice = vq / vt;
        m.realSol = 0;
      } else if (e.event === 'TradeEvent') {
        const m = this.mintState(e.mint, slot);
        m.lastSlot = slot;
        if (m.creator === null) m.creator = e.creator;
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : m.lastPrice;
        m.lastPrice = price;
        m.realSol = Number(e.real_quote_reserves) / LAMPORTS;
        const sol = Number(e.quote_amount) / LAMPORTS;
        m.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        if (!e.is_buy && e.user === e.creator) m.creatorSold = true;
        // Keep the trade deque bounded to a bit beyond the flow window.
        if (m.trades.length > 600) {
          const cutoff = slot - P.flowWindow - 50;
          let drop = 0;
          while (drop < m.trades.length && m.trades[drop].slot <= cutoff) drop++;
          if (drop > 0) m.trades.splice(0, drop);
        }
        const lastHist = m.hist.length > 0 ? m.hist[m.hist.length - 1].slot : -1_000_000;
        if (slot - lastHist >= 20) {
          m.hist.push({ slot, price });
          if (m.hist.length > 160) m.hist.splice(0, m.hist.length - 160);
        }
        dirty.add(e.mint);
      } else {
        const m = this.mintState(e.mint, slot);
        m.complete = true;
        m.lastSlot = slot;
      }
    }

    // --- reconcile fills ---
    for (const f of batch.fills) {
      const meta = this.orderKind.get(f.client_id);
      if (meta !== undefined) this.orderKind.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const m = this.mintState(f.mint, slot);
      if (f.side === 'buy') {
        this.distinctBought.add(f.mint);
        if (!this.positions.has(f.mint)) {
          m.entries++;
          this.positions.set(f.mint, {
            entrySlot: f.slot,
            peakGain: 0,
            partialDone: false,
            adds: 0,
            lastAddSlot: f.slot,
            filler: meta !== undefined && meta.kind === 'fill',
          });
        }
      } else if (!state.positions.has(f.mint)) {
        // Position fully closed by this sell.
        this.positions.delete(f.mint);
        m.lastExitSlot = slot;
        if (meta !== undefined && (meta.kind === 'stop' || meta.kind === 'flip')) {
          m.blacklistUntil = slot + 12000;
        }
      }
    }
    // Drop position state for anything the account no longer holds
    // (harness closes on completion / flatten).
    for (const mint of [...this.positions.keys()]) {
      if (!state.positions.has(mint)) {
        this.positions.delete(mint);
        const m = this.mints.get(mint);
        if (m !== undefined && m.lastExitSlot < slot - 1) m.lastExitSlot = slot;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // --- exits first: freeing a slot matters more than a new entry ---
    const flatten = elapsed >= P.flattenAfter;
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const m = this.mints.get(mint);
      const pos = this.positions.get(mint);
      if (m === undefined || pos === undefined || m.lastPrice <= 0) {
        if (flatten) {
          orders.push({
            side: 'sell',
            client_id: this.nextId('flat', mint),
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: P.stopSellSlippageBps,
          });
        }
        continue;
      }
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
      const gain = avgCost > 0 ? m.lastPrice / avgCost - 1 : 0;
      if (gain > pos.peakGain) pos.peakGain = gain;
      const held = slot - pos.entrySlot;
      // Filler positions (tiny late-window guardrail-breadth trades) exit
      // sooner so they never block a full-size signal for long.
      const stopAt = pos.filler ? -0.08 : P.stopLoss;
      const tpFullAt = pos.filler ? 0.14 : P.takeProfitFull;
      const timeExitAt = pos.filler ? 300 : P.timeExitSlots;
      let kind: string | null = null;
      let share = 1;
      if (flatten || m.complete) kind = 'flat';
      else if (gain <= stopAt) kind = 'stop';
      else if (m.creatorSold && gain < 0.1) kind = 'flip';
      else if (gain >= tpFullAt) kind = 'tp';
      else if (pos.peakGain >= P.trailArmGain && gain <= pos.peakGain - P.trailGiveBack) kind = 'trail';
      else if (held >= P.maxHoldSlots) kind = 'time';
      else if (held >= timeExitAt && gain < P.timeExitMinGain) kind = 'time';
      else if (m.realSol > 0 && m.realSol < P.minRealSolHold && held > 60) kind = 'liq';
      else {
        const f = this.flow(m, slot, P.flipWindow);
        if (f.sellVol >= P.flipSellVol && f.sellVol >= P.flipRatio * (f.buyVol + 0.02) && gain < 0.08) {
          kind = 'flip';
        } else if (gain >= P.takeProfitPartial && !pos.partialDone) {
          kind = 'tp1';
          share = P.partialShare;
        }
      }
      if (kind !== null) {
        if (kind === 'tp1') pos.partialDone = true;
        const amount =
          share >= 1
            ? holding.token_amount
            : BigInt(Math.floor(Number(holding.token_amount) * share));
        if (amount > 0n) {
          orders.push({
            side: 'sell',
            client_id: this.nextId(kind, mint),
            mint,
            token_amount: amount,
            max_slippage_bps: kind === 'stop' || kind === 'flip' ? P.stopSellSlippageBps : P.sellSlippageBps,
          });
          pendingMints.add(mint);
        }
      }
    }

    // --- pyramiding: add to a winner whose flow is still strong ---
    const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
    if (!flatten && elapsed < P.noNewBuysAfter) {
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingMints.has(mint)) continue;
        const m = this.mints.get(mint);
        const pos = this.positions.get(mint);
        if (m === undefined || pos === undefined || m.complete || m.creatorSold) continue;
        if (pos.filler) continue;
        if (pos.adds >= P.addMaxCount || slot - pos.lastAddSlot < P.addCooldownSlots) continue;
        const costSol = Number(holding.cost_lamports) / LAMPORTS;
        if (costSol >= P.addMaxCostSol) continue;
        const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
        const gain = avgCost > 0 && m.lastPrice > 0 ? m.lastPrice / avgCost - 1 : 0;
        if (gain < P.addMinGain) continue;
        const f = this.flow(m, slot, P.flowWindow);
        if (f.buyVol < 0.8 || f.buyers < 4 || f.buyVol < 2 * (f.sellVol + 0.02)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const clip = Math.min(P.addMaxClipSol, P.capUseShare * capSol, P.maxCashSharePerClip * freeCashSol);
        if (clip < P.minClipSol) continue;
        pos.adds++;
        pos.lastAddSlot = slot;
        orders.push({
          side: 'buy',
          client_id: this.nextId('add', mint),
          mint,
          quote_lamports: BigInt(Math.floor(clip * LAMPORTS)),
          max_slippage_bps: P.buySlippageBps,
        });
        pendingMints.add(mint);
      }
    }

    // --- new entries from mints that traded this batch ---
    const committed = state.committedPositionCount();
    let slotsFree = state.hello.caps.max_open_positions - committed;
    // A sell decided this batch does not free its slot until it fills, so do
    // not count on it.
    if (!flatten && elapsed < P.noNewBuysAfter && slotsFree > 0 && orders.length < maxOrders) {
      const relax = this.relaxation(elapsed);
      const candidates: { mint: string; score: number; clip: number; filler: boolean }[] = [];
      for (const mint of dirty) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const m = this.mints.get(mint);
        if (m === undefined || m.complete || m.creatorSold) continue;
        if (m.entries >= P.maxEntriesPerMint) continue;
        if (slot < m.blacklistUntil) continue;
        if (slot - m.lastExitSlot < P.reentryCooldownSlots) continue;
        const age = slot - (m.createdSlot ?? m.firstSlot);
        if (age > P.maxAgeSlots / relax) continue;
        if (slot - m.lastSlot > P.maxIdleSlots) continue;
        if (m.realSol < P.minRealSol * relax || m.realSol > P.maxRealSol) continue;
        const f = this.flow(m, slot, P.flowWindow);
        if (f.buyVol < P.minBuyVol * relax) continue;
        if (f.buys < Math.max(3, Math.floor(P.minBuys * relax))) continue;
        if (f.buyers < Math.max(3, Math.floor(P.minBuyers * relax))) continue;
        if (f.buyVol < P.minBuyRatio * (f.sellVol + 0.02)) continue;
        if (f.maxSell > P.maxSingleSellShare * f.buyVol) continue;
        if (f.momentum < P.minMomentum * relax || f.momentum > P.maxMomentum) continue;
        if (f.burst > P.maxBurst25) continue;
        const peak = this.recentPeak(m, slot, 600);
        if (peak > 0 && m.lastPrice < peak * (1 - P.maxDrawdownFromPeak)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let clip = Math.min(P.maxClipSol, P.capUseShare * capSol, P.maxCashSharePerClip * freeCashSol);
        if (relax < 0.6) clip = Math.min(clip, 0.1); // guardrail-mode clips stay small
        if (clip < P.minClipSol) continue;
        // Rank: flow strength and breadth first, momentum second; prefer
        // coins liquid enough to take a meaningful clip.
        const score =
          Math.log(1 + f.buyVol) * 2 +
          f.buyers * 0.35 +
          Math.min(f.momentum, 0.35) * 6 +
          Math.min(clip, 0.45) * 1.5 -
          Math.max(0, f.burst - 0.12) * 4;
        candidates.push({ mint, score, clip, filler: false });
      }
      // Late-window filler track: only when the distinct-coin count is
      // behind the guardrail schedule, a spare slot exists beyond this
      // batch's strict candidates, and the coin is new to us. Tiny clip,
      // quick exit; breadth is bought cheaply without blocking signals.
      const fillerNeeded =
        elapsed > P.windowSlots * 0.62 &&
        this.distinctBought.size < 24 &&
        slotsFree - candidates.length >= 2;
      if (fillerNeeded) {
        for (const mint of dirty) {
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if (this.distinctBought.has(mint)) continue;
          if (candidates.some((c) => c.mint === mint)) continue;
          const m = this.mints.get(mint);
          if (m === undefined || m.complete || m.creatorSold) continue;
          if (m.entries >= P.maxEntriesPerMint) continue;
          if (slot < m.blacklistUntil) continue;
          const age = slot - (m.createdSlot ?? m.firstSlot);
          if (age > 9000 || slot - m.lastSlot > P.maxIdleSlots) continue;
          if (m.realSol < 1.2 || m.realSol > P.maxRealSol) continue;
          const f = this.flow(m, slot, P.flowWindow);
          if (f.buyVol < 0.35 || f.buyers < 3) continue;
          if (f.buyVol < 1.15 * (f.sellVol + 0.02)) continue;
          if (f.momentum < -0.03 || f.momentum > P.maxMomentum) continue;
          if (f.burst > P.maxBurst25) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const clip = Math.min(0.04, P.capUseShare * capSol);
          if (clip < 0.02) continue;
          const score = -10 + Math.log(1 + f.buyVol) + f.buyers * 0.2;
          candidates.push({ mint, score, clip, filler: true });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        orders.push({
          side: 'buy',
          client_id: this.nextId(c.filler ? 'fill' : 'buy', c.mint),
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.clip * LAMPORTS)),
          max_slippage_bps: P.buySlippageBps,
        });
        pendingMints.add(c.mint);
        slotsFree--;
      }
    }

    // --- prune stale mint state so memory stays bounded over 6h ---
    if (this.batchesSeen % 3000 === 0) {
      for (const [mint, m] of this.mints) {
        if (slot - m.lastSlot > 9000 && !state.positions.has(mint)) this.mints.delete(mint);
      }
    }

    return orders;
  }
}
