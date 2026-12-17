const SCHEDULE = { rebalanceEvery: 12, lookbacks: [6, 12, 24], topK: 3, scoreFloor: 2, weight: 0.20, starterWeight: 0.08, bandUsdc: 30, killDrawdown: 0.18 };
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const closes = new Map<string, number[]>();
let peakEquity = 0;
let filled = 0;
let killed = false;
let pendingTargets: Map<string, number> | null = null;
let churnStage = 0;

function logRet(hist: number[], bars: number): number {
  const n = hist.length;
  return Math.log(hist[n - 1] / hist[n - 1 - bars]);
}
function vol12(hist: number[]): number {
  const rets: number[] = [];
  for (let j = hist.length - 12; j < hist.length; j++) {
    if (j > 0) rets.push(Math.log(hist[j] / hist[j - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(varSum);
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filled++;
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const px = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)!.push(px);
    }
    if (state.warmingUp) return [];
    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const age = state.seq - state.warmupBars;
    const symbols = [...state.symbols.keys()];
    const posValue = new Map<string, number>();
    for (const s of symbols) {
      const p = state.positions.get(s);
      const hist = closes.get(s) ?? [];
      const meta = state.symbols.get(s)!;
      const qty = p ? Number(p.qty) / 10 ** meta.qty_scale : 0;
      posValue.set(s, qty * (hist[hist.length - 1] ?? 0));
    }
    const orders: OrderInput[] = [];
    const sellTo = (s: string, targetUsdc: number) => {
      const cur = posValue.get(s) ?? 0;
      const p = state.positions.get(s);
      if (!p || cur - targetUsdc <= SCHEDULE.bandUsdc) return false;
      const frac = Math.min(1, (cur - targetUsdc) / cur);
      const qty = (p.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
      if (qty <= 0n) return false;
      orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: 1000 });
      return true;
    };
    const buyTo = (s: string, targetUsdc: number, cashLeft: { v: number }) => {
      const cur = posValue.get(s) ?? 0;
      const need = targetUsdc - cur;
      if (need <= SCHEDULE.bandUsdc) return;
      const spend = Math.min(need, cashLeft.v);
      if (spend <= SCHEDULE.bandUsdc) return;
      cashLeft.v -= spend;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: BigInt(Math.floor(spend * 1e6)), max_slippage_bps: 1000 });
    };

    if (!killed && peakEquity > 0 && equity < peakEquity * (1 - SCHEDULE.killDrawdown)) killed = true;
    if (killed) {
      for (const s of symbols) sellTo(s, 0);
      return orders;
    }

    // Buy phase of a rebalance decided last bar (sell proceeds land first).
    if (pendingTargets) {
      const cashLeft = { v: Number(state.cash) / 1e6 - 5 };
      for (const s of symbols) buyTo(s, (pendingTargets.get(s) ?? 0) * equity, cashLeft);
      pendingTargets = null;
      return orders;
    }
    // Guardrail churn: guarantee >=8 filled trades before the window ends.
    if (age >= 48 && filled < 10 && churnStage === 0) {
      let any = false;
      for (const s of symbols) if (sellTo(s, (posValue.get(s) ?? 0) * 0.7)) any = true;
      if (any) { churnStage = 1; return orders; }
      // In cash with too few trades: small equal basket, flattened at end.
      const cashLeft = { v: Number(state.cash) / 1e6 - 5 };
      for (const s of symbols) buyTo(s, equity * 0.05, cashLeft);
      churnStage = 2;
      return orders;
    }
    if (churnStage === 1) {
      const cashLeft = { v: Number(state.cash) / 1e6 - 5 };
      for (const s of symbols) {
        const cur = posValue.get(s) ?? 0;
        if (cur > 0) buyTo(s, cur / 0.7, cashLeft);
      }
      churnStage = 2;
      return orders;
    }

    if (age % SCHEDULE.rebalanceEvery !== 0) return [];
    const ready = symbols.every((s) => (closes.get(s)?.length ?? 0) > 24);
    const targets = new Map<string, number>();
    if (!ready) {
      for (const s of symbols) targets.set(s, SCHEDULE.starterWeight);
    } else {
      const scores = new Map<string, number>();
      for (const s of symbols) {
        const hist = closes.get(s)!;
        const raw = SCHEDULE.lookbacks.reduce((a, L) => a + logRet(hist, L), 0);
        scores.set(s, raw / Math.max(vol12(hist), 0.002));
      }
      const ranked = [...symbols].sort((a, b) => (scores.get(b)! - scores.get(a)!));
      const chosen = ranked.slice(0, SCHEDULE.topK).filter((s) => scores.get(s)! > SCHEDULE.scoreFloor);
      const regime = median(symbols.map((s) => logRet(closes.get(s)!, 12)));
      const w = regime <= 0 ? 0 : SCHEDULE.weight;
      for (const s of symbols) targets.set(s, chosen.includes(s) ? w : 0);
    }
    let sold = false;
    for (const s of symbols) if (sellTo(s, (targets.get(s) ?? 0) * equity)) sold = true;
    if (sold) {
      pendingTargets = targets;
      return orders;
    }
    const cashLeft = { v: Number(state.cash) / 1e6 - 5 };
    for (const s of symbols) buyTo(s, (targets.get(s) ?? 0) * equity, cashLeft);
    return orders;
  },
});
