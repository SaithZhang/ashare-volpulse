/** 东财行业板块的日内累计净额，单位为人民币元。 */
export const FLOW_GROUPS = [
  { key: 'superNet', name: '超大单', glyph: '●', symbol: 'circle' },
  { key: 'largeNet', name: '大单', glyph: '◆', symbol: 'diamond' },
  { key: 'mediumNet', name: '中单', glyph: '■', symbol: 'rect' },
  { key: 'smallNet', name: '小单', glyph: '▲', symbol: 'triangle' },
] as const;

export interface SectorInfo {
  code: string;
  name: string;
}

export interface SectorSample extends SectorInfo {
  tradeDate: string;
  minuteIndex: number;
  observedAt: number;
  quoteTime: number;
  price: number;
  changePct: number;
  turnover: number;
  superNet: number;
  largeNet: number;
  mediumNet: number;
  smallNet: number;
}

export interface SectorView {
  sectors: SectorInfo[];
  samples: SectorSample[];
  error: string | null;
}

/** 只比较同一连续交易时段的相邻分钟。行情时间不能当作资金结算时间。 */
export function sectorDelta(previous: SectorSample | undefined, current: SectorSample) {
  if (
    !previous ||
    previous.code !== current.code ||
    previous.tradeDate !== current.tradeDate ||
    current.minuteIndex !== previous.minuteIndex + 1 ||
    current.minuteIndex === 120 ||
    current.turnover < previous.turnover ||
    current.quoteTime <= previous.quoteTime
  )
    return null;
  const seconds = (current.observedAt - previous.observedAt) / 1000;
  if (seconds < 40 || seconds > 85) return null;
  const amounts = FLOW_GROUPS.map((group) => current[group.key] - previous[group.key]);
  const largest = Math.max(...amounts.map(Math.abs));
  // 并列时按图例顺序优先，四档都没有变化时不画标记。
  const index = amounts.findIndex((value) => Math.abs(value) === largest);
  const group = FLOW_GROUPS[index];
  const amount = amounts[index];
  const marker =
    largest > 0
      ? {
          group,
          amount,
          text: group.name[0] + (amount > 0 ? '净入' : '净出'),
        }
      : null;
  return { amounts, seconds, marker, mainNet: amounts[0] + amounts[1] };
}

/** 新分钟的首笔快照往往只相距 30 秒。数值卡暂留上一组并显示原起止时刻。 */
export function latestSectorInterval(samples: readonly SectorSample[]) {
  const current = samples.at(-1);
  const prior = samples.at(-2);
  if (!current || !prior) return null;
  const pending =
    current.minuteIndex === prior.minuteIndex + 1 &&
    current.minuteIndex !== 120 &&
    current.tradeDate === prior.tradeDate &&
    current.code === prior.code &&
    current.observedAt - prior.observedAt < 40_000;
  const start = pending ? samples.at(-3) : prior;
  const end = pending ? prior : current;
  const delta = sectorDelta(start, end);
  return start && delta ? { start, end, delta, pending } : null;
}
