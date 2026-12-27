import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

type Point = { seq: number; close: bigint };
type Candidate = { symbol: string; score: number; history: number };
type Metrics = {
  med1: number;
  med3: number;
  med6: number;
  med12: number;
  breadth3: number;
  breadth12: number;
  downBreadth12: number;
};
type SellIntent = { symbol: string; qty: bigint; emergency: boolean; priority: number };

const BPS = 10_000n;
const MIN_IMPACT_PLUS_FEE_BPS = 80n;
const ROUTINE_DEADBAND_BPS = 400n;
function median(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
}

function logReturn(points: Point[], horizon: number, anchor: number, now: number): number | null {
  const usable = points.filter((point) => point.seq >= anchor && point.seq <= now && point.close > 0n);
  if (usable.length < 2) return null;
  const last = usable[usable.length - 1]!;
  const target = Math.max(anchor, last.seq - horizon);
  let base = usable[0]!;
  for (const point of usable) {
    if (point.seq > target) break;
    base = point;
  }
  if (base.seq === last.seq) base = usable[0]!;
  if (base.seq === last.seq || base.close <= 0n) return null;
  return Math.log(Number(last.close) / Number(base.close));
}

function currentPoint(points: Point[] | undefined, seq: number): Point | null {
  if (points === undefined || points.length === 0) return null;
  const point = points[points.length - 1]!;
  return point.seq === seq ? point : null;
}

function hasPositiveDepth(state: BarsState, symbol: string): boolean {
  const depth = state.depthAt(symbol);
  return depth !== null && depth.length > 0 && depth.every((value) => value > 0n);
}

function ema12(points: Point[], seq: number): number | null {
  const recent = points.filter((point) => point.seq <= seq).slice(-12);
  if (recent.length < 12) return null;
  let ema = Number(recent[0]!.close);
  const alpha = 2 / 13;
  for (let i = 1; i < recent.length; i++) ema += alpha * (Number(recent[i]!.close) - ema);
  return ema;
}

function closeToQuote(equity: bigint, bps: number): bigint {
  const scaledBps = BigInt(Math.max(0, Math.floor(bps * 1_000_000)));
  return (equity * scaledBps) / 10_000_000_000n;
}

function valueAt(state: BarsState, symbol: string, qty: bigint): bigint {
  return state.value(symbol, qty);
}

function qtyForValue(state: BarsState, symbol: string, quoteValue: bigint): bigint {
  const meta = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (meta === undefined || close === null || close <= 0n || quoteValue <= 0n) return 0n;
  const numerator = quoteValue * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const denominator = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return numerator / denominator;
}

function sellQtyToTarget(state: BarsState, symbol: string, heldQty: bigint, targetValue: bigint): bigint {
  if (targetValue <= 0n) return heldQty;
  const wantedQty = qtyForValue(state, symbol, targetValue);
  return wantedQty >= heldQty ? 0n : heldQty - wantedQty;
}

function impactSafeBuy(state: BarsState, symbol: string, amount: bigint): bigint {
  const feeBps = BigInt(state.hello.fees.fee_bps);
  if (amount <= 0n || feeBps >= MIN_IMPACT_PLUS_FEE_BPS || !hasPositiveDepth(state, symbol)) return 0n;
  const impactRoom = MIN_IMPACT_PLUS_FEE_BPS - feeBps;
  let low = 0n;
  let high = amount;
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    const impact = state.impactBps(symbol, middle);
    if (impact !== null && impact <= impactRoom) low = middle;
    else high = middle - 1n;
  }
  return low;
}

function orderSlippage(state: BarsState, emergency: boolean): number {
  const configured = state.hello.fees.slippage_bps;
  const impactAndBuffer = emergency ? 500 : 105;
  return Math.min(10_000, Math.max(0, configured + impactAndBuffer));
}

function collectMetrics(histories: Map<string, Point[]>, seq: number): Metrics {
  const one: number[] = [];
  const three: number[] = [];
  const six: number[] = [];
  const twelve: number[] = [];
  let up3 = 0;
  let down3 = 0;
  let up12 = 0;
  let down12 = 0;
  let observed12 = 0;
  for (const points of histories.values()) {
    if (currentPoint(points, seq) === null) continue;
    const r1 = logReturn(points, 1, 0, seq);
    const r3 = logReturn(points, 3, 0, seq);
    const r6 = logReturn(points, 6, 0, seq);
    const r12 = logReturn(points, 12, 0, seq);
    if (r1 !== null) one.push(r1);
    if (r3 !== null) {
      three.push(r3);
      if (r3 > 0) up3++;
      if (r3 < 0) down3++;
    }
    if (r6 !== null) six.push(r6);
    if (r12 !== null) {
      twelve.push(r12);
      observed12++;
      if (r12 > 0) up12++;
      if (r12 < 0) down12++;
    }
  }
  return {
    med1: median(one),
    med3: median(three),
    med6: median(six),
    med12: median(twelve),
    breadth3: up3 + down3 === 0 ? 0 : up3 / (up3 + down3),
    breadth12: up12 + down12 === 0 ? 0 : up12 / (up12 + down12),
    downBreadth12: observed12 === 0 ? 0 : down12 / observed12,
  };
}

function shouldDeRisk(metrics: Metrics): boolean {
  const sharpHour = metrics.med1 <= -0.025;
  const sharpThree = metrics.med3 <= -0.045 && metrics.med12 < 0;
  const broadSustained = metrics.med6 <= -0.012 && metrics.med12 < 0 && metrics.downBreadth12 >= 0.75;
  return sharpHour || sharpThree || broadSustained;
}

function confirmsRecovery(metrics: Metrics): boolean {
  return metrics.med3 > 0 && metrics.breadth3 >= 0.5 || metrics.med6 > 0.005 && metrics.breadth12 >= 0.5;
}

function buildTargets(
  state: BarsState,
  histories: Map<string, Point[]>,
  rankAnchorSeq: number,
  riskOn: boolean,
  seq: number,
): Map<string, bigint> {
  const candidates: Candidate[] = [];
  for (const meta of state.hello.symbols) {
    const points = histories.get(meta.symbol);
    if (points === undefined || currentPoint(points, seq) === null || !hasPositiveDepth(state, meta.symbol)) continue;
    const recent3 = logReturn(points, 3, 0, seq);
    if (recent3 !== null && (riskOn ? recent3 < -0.025 : recent3 < 0)) continue;
    const r6 = logReturn(points, 6, rankAnchorSeq, seq);
    const r12 = logReturn(points, 12, rankAnchorSeq, seq);
    const r24 = logReturn(points, 24, rankAnchorSeq, seq);
    const terms: Array<[number, number]> = [];
    if (r6 !== null) terms.push([r6, 0.25]);
    if (r12 !== null) terms.push([r12, 0.35]);
    if (r24 !== null) terms.push([r24, 0.40]);
    const weightTotal = terms.reduce((sum, term) => sum + term[1], 0);
    let score = weightTotal === 0 ? 0 : terms.reduce((sum, term) => sum + term[0] * term[1], 0) / weightTotal;
    const current = points[points.length - 1]!.close;
    const pullbackStart = Math.max(rankAnchorSeq, seq - 24);
    let high = current;
    let count = 0;
    for (const point of points) {
      if (point.seq >= pullbackStart && point.seq <= seq) {
        if (point.close > high) high = point.close;
        count++;
      }
    }
    const pullback = count > 1 && high > current ? Math.log(Number(high) / Number(current)) : 0;
    score -= pullback * (riskOn ? 0.25 : 1);
    if (riskOn && state.positions.has(meta.symbol)) score += 0.0015;
    candidates.push({
      symbol: meta.symbol,
      score,
      history: points.filter((point) => point.seq >= rankAnchorSeq && point.seq <= seq).length - 1,
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  const maxPositions = Math.max(0, state.hello.caps.max_open_positions);
  const selected = candidates.slice(0, maxPositions);
  const targets = new Map<string, bigint>();
  if (selected.length === 0) return targets;

  const spread = selected[0]!.score - selected[selected.length - 1]!.score;
  const oneWayCost = (state.hello.fees.fee_bps + state.hello.fees.slippage_bps) / 10_000;
  const equalWeights = selected.some((candidate) => candidate.history < 12) || spread < 4 * oneWayCost;
  const bases = selected.map((candidate) => {
    if (equalWeights) return 1;
    const relative = spread <= 0 ? 0.5 : (candidate.score - selected[selected.length - 1]!.score) / spread;
    return 0.75 + 0.75 * relative;
  });
  const grossBps = riskOn ? 10_000 : 3_000;
  const nameCapBps = state.hello.caps.max_weight_bps * 0.9;
  const allocations = selected.map(() => 0);
  let remaining = grossBps;
  let open = selected.map((_candidate, index) => index);
  for (let pass = 0; pass < selected.length + 1 && remaining > 0.0001 && open.length > 0; pass++) {
    const baseTotal = open.reduce((sum, index) => sum + bases[index]!, 0);
    if (baseTotal <= 0) break;
    const capped: number[] = [];
    for (const index of open) {
      const proposed = remaining * bases[index]! / baseTotal;
      const room = Math.max(0, nameCapBps - allocations[index]!);
      if (proposed >= room) {
        allocations[index] += room;
        remaining -= room;
        capped.push(index);
      }
    }
    if (capped.length === 0) {
      for (const index of open) allocations[index] += remaining * bases[index]! / baseTotal;
      remaining = 0;
    } else {
      open = open.filter((index) => !capped.includes(index));
    }
  }
  for (let i = 0; i < selected.length; i++) {
    const quote = closeToQuote(state.equity, allocations[i]!);
    if (quote > 0n) targets.set(selected[i]!.symbol, quote);
  }
  return targets;
}

const strategy = {
  histories: new Map<string, Point[]>(),
  peaks: new Map<string, bigint>(),
  stopLocked: new Set<string>(),
  exitRetry: new Set<string>(),
  buyFillCount: new Map<string, number>(),
  targets: new Map<string, bigint>(),
  riskOn: true,
  rankAnchorSeq: -1,
  lastRotationIndex: -6,
  highWater: 0n,
  scoredStarted: false,
  halted: false,
  haltJustTriggered: false,
  cooldownUntil: -1,
};

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const histories = strategy.histories;
    for (const bar of batch.bars) {
      const close = BigInt(bar.c);
      if (close <= 0n) continue;
      const points = histories.get(bar.symbol) ?? [];
      if (points.length === 0 || points[points.length - 1]!.seq !== state.seq) points.push({ seq: state.seq, close });
      else points[points.length - 1] = { seq: state.seq, close };
      histories.set(bar.symbol, points);
    }

    for (const fill of batch.fills) {
      if (fill.side === 'sell') {
        if (fill.status === 'rejected') strategy.exitRetry.add(fill.symbol);
        else strategy.exitRetry.delete(fill.symbol);
      }
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        strategy.buyFillCount.set(fill.symbol, (strategy.buyFillCount.get(fill.symbol) ?? 0) + 1);
        const close = state.close(fill.symbol);
        const fillPrice = BigInt(fill.price);
        strategy.peaks.set(fill.symbol, close !== null && close > fillPrice ? close : fillPrice);
      }
    }
    for (const symbol of [...strategy.peaks.keys()]) {
      if (!state.positions.has(symbol)) {
        strategy.peaks.delete(symbol);
        strategy.stopLocked.delete(symbol);
        strategy.exitRetry.delete(symbol);
      }
    }
    for (const [symbol, position] of state.positions) {
      const points = histories.get(symbol);
      const point = points?.[points.length - 1];
      if (point === undefined) continue;
      const priorPeak = strategy.peaks.get(symbol) ?? point.close;
      if (point.close > priorPeak) strategy.peaks.set(symbol, point.close);
      else strategy.peaks.set(symbol, priorPeak);
      const ema = points === undefined ? null : ema12(points, state.seq);
      const peak = strategy.peaks.get(symbol)!;
      if (ema !== null && point.seq === state.seq && point.close * 10n < peak * 9n && Number(point.close) < ema) {
        strategy.stopLocked.add(symbol);
      }
      if (position.qty <= 0n) strategy.stopLocked.delete(symbol);
    }

    const scoredIndex = state.seq - state.warmupBars;
    if (strategy.rankAnchorSeq < 0) strategy.rankAnchorSeq = 0;
    const metrics = collectMetrics(histories, state.seq);
    let regimeChanged = false;
    if (strategy.riskOn && shouldDeRisk(metrics)) {
      strategy.riskOn = false;
      strategy.lastRotationIndex = scoredIndex;
      regimeChanged = true;
    } else if (!strategy.riskOn && (metrics.med1 >= 0.015 || metrics.med3 >= 0.025 || metrics.med3 > 0 && metrics.med6 > 0.005)) {
      strategy.riskOn = true;
      strategy.rankAnchorSeq = state.seq;
      strategy.lastRotationIndex = scoredIndex;
      regimeChanged = true;
    }

    if (state.warmingUp || scoredIndex < 0) return [];
    if (!strategy.scoredStarted) {
      strategy.highWater = state.equity;
      strategy.scoredStarted = true;
    }
    if (!strategy.halted && state.equity > strategy.highWater) strategy.highWater = state.equity;
    if (!strategy.halted && strategy.highWater > 0n && state.equity * 100n <= strategy.highWater * 85n) {
      strategy.halted = true;
      strategy.cooldownUntil = scoredIndex + 12;
      strategy.haltJustTriggered = true;
    }

    const rotation = scoredIndex - strategy.lastRotationIndex >= 6;
    if (rotation) strategy.lastRotationIndex = scoredIndex;
    if (rotation || regimeChanged) {
      strategy.targets = buildTargets(state, histories, strategy.rankAnchorSeq, strategy.riskOn, state.seq);
    }

    if (scoredIndex >= 71) return [];

    if (strategy.halted && !strategy.haltJustTriggered && scoredIndex >= strategy.cooldownUntil && confirmsRecovery(metrics) && strategy.riskOn) {
      strategy.halted = false;
      strategy.highWater = state.equity;
      strategy.rankAnchorSeq = state.seq;
      strategy.lastRotationIndex = scoredIndex;
      strategy.targets = buildTargets(state, histories, strategy.rankAnchorSeq, strategy.riskOn, state.seq);
      regimeChanged = true;
    }

    const sells: SellIntent[] = [];
    const equity = state.equity;
    const hardCap = equity * BigInt(state.hello.caps.max_weight_bps) / BPS;
    const capTrimLine = hardCap * 9_400n / BPS;
    const capTarget = hardCap * 9_000n / BPS;
    const deadband = equity * ROUTINE_DEADBAND_BPS / BPS;
    for (const [symbol, position] of state.positions) {
      const held = position.qty;
      if (held <= 0n) continue;
      const currentValue = valueAt(state, symbol, held);
      const points = histories.get(symbol);
      const point = points?.[points.length - 1];
      const stopped = strategy.stopLocked.has(symbol);
      if (strategy.halted || stopped) {
        sells.push({ symbol, qty: held, emergency: true, priority: 0 });
        continue;
      }
      if (currentValue > capTrimLine) {
        const qty = sellQtyToTarget(state, symbol, held, capTarget);
        if (qty > 0n) sells.push({ symbol, qty, emergency: true, priority: 1 });
        continue;
      }
      if ((rotation || regimeChanged || strategy.exitRetry.has(symbol)) && point !== undefined) {
        const target = strategy.targets.get(symbol) ?? 0n;
        if (currentValue > target && (strategy.exitRetry.has(symbol) || currentValue - target > deadband)) {
          const qty = sellQtyToTarget(state, symbol, held, target);
          if (qty > 0n) sells.push({ symbol, qty, emergency: false, priority: 2 });
        } else strategy.exitRetry.delete(symbol);
      }
    }
    sells.sort((a, b) => a.priority - b.priority || a.symbol.localeCompare(b.symbol));
    const maxOrders = Math.max(0, state.hello.caps.max_orders_per_bar);
    const orders: OrderInput[] = [];
    for (const sell of sells.slice(0, maxOrders)) {
      orders.push({ side: 'sell', symbol: sell.symbol, qty: sell.qty, max_slippage_bps: orderSlippage(state, sell.emergency) });
    }
    if (orders.length >= maxOrders || strategy.halted) {
      strategy.haltJustTriggered = false;
      return orders;
    }

    const lastBuyIndex = 71 - state.hello.latency_bars;
    if (scoredIndex > lastBuyIndex || scoredIndex >= 71) {
      strategy.haltJustTriggered = false;
      return orders;
    }
    const rebalanceBuys = rotation || regimeChanged;
    const earlyStage = scoredIndex < 12;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const candidates = [...strategy.targets.keys()];
    let cash = state.cash;
    let reservedNewPositions = 0;
    const maxPositions = Math.max(0, state.hello.caps.max_open_positions);
    for (const symbol of candidates) {
      if (orders.length >= maxOrders || cash < minNotional) break;
      const currentQty = state.positions.get(symbol)?.qty ?? 0n;
      const currentValue = valueAt(state, symbol, currentQty);
      const target = strategy.targets.get(symbol) ?? 0n;
      if (target <= currentValue || strategy.stopLocked.has(symbol)) continue;
      const fillCount = strategy.buyFillCount.get(symbol) ?? 0;
      const isStageClip = earlyStage && fillCount < 2;
      if (!rebalanceBuys && !isStageClip) continue;
      let amount = target - currentValue;
      if (isStageClip && fillCount === 0) {
        const firstClip = amount / 2n;
        amount = firstClip >= minNotional ? firstClip : amount;
      }
      const weightRoom = state.weightRoom(symbol);
      if (weightRoom < amount) amount = weightRoom;
      if (amount > cash) amount = cash;
      if (amount < minNotional) continue;
      if (!hasPositiveDepth(state, symbol)) continue;
      amount = impactSafeBuy(state, symbol, amount);
      if (amount < minNotional) continue;
      if (!state.positions.has(symbol)) {
        if (state.positions.size + reservedNewPositions >= maxPositions) continue;
        reservedNewPositions++;
      }
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: orderSlippage(state, false) });
      cash -= amount;
    }
    strategy.haltJustTriggered = false;
    return orders;
  },
});
// Revision alpha for makefun-hourly-solana-dec26b. Keep everything else unchanged.
// Revision beta for makefun-hourly-solana-dec26b. Keep everything else unchanged.
// Revision gamma for makefun-hourly-solana-dec26b. Keep everything else unchanged.
// Revision delta for makefun-hourly-solana-dec26b. Keep everything else unchanged.
