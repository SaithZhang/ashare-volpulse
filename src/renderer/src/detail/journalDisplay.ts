import { getShanghaiParts, minuteIndexToLabel } from '../../../core/tradingClock';
import type { JournalPosition, JournalSignal } from '../../../shared/liveStrategyJournal';
import type { ReplayFusionSignal } from '../../../shared/types';
import { formatReplaySignal } from '../utils/format';

export function unknownBasis(p: JournalPosition) {
  return p.basisUnknown === true;
}

export function basisLabel(p: JournalPosition) {
  if (p.syncBasis !== undefined) return '（同步主 D · 计分基准 ' + (p.basisUnknown ? '待核' : p.syncBasis.toFixed(3)) + '）';
  if (!p.basisDate || p.basisDate === getShanghaiParts(p.entryAt).dateStr) return '';
  return p.basisUnknown ? '（前期基准）' : '（折算）';
}

// 分时横轴使用分钟索引，V3 提示使用相应分钟的闭合时刻。
function closeTime(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 239) return '—';
  if (index === 119) return '11:30';
  if (index === 239) return '15:00';
  return minuteIndexToLabel(index + 1);
}

export function journalLabel(s: ReplayFusionSignal & Pick<JournalSignal, 'execution'>) {
  const label = formatReplaySignal(s);
  const fill = s.execution;
  if (!fill) return { ...label, minute: s.minuteIndex, source: '' };
  const source = fill.source === 'A' ? 'A 普通' : fill.source === 'B' ? 'B 低开' :
    fill.source === 'C' ? 'C 急跌' : fill.source;
  const day = fill.signalDate === s.tradeDate ? '' : fill.signalDate + ' ';
  return { ...label, minute: fill.minuteIndex, source: fill.source,
    time: source + ' · 信号 ' + day + closeTime(fill.signalMinuteIndex) + ' → 模拟执行 ' + closeTime(fill.minuteIndex),
    reason: (fill.reason || '未记录原因') + ' · 到达 ' + label.time };
}
