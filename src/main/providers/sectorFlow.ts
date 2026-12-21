import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import type { SectorSample } from '../../shared/sectorFlow';
import { fetchBufferWithTimeout, parseStrictFiniteNumber } from './http';

const query = new URLSearchParams({
  key: 'f6,f1,f2,f3,f5,f8,f15,f16,f17,f18,f62,f66,f72,f78,f84,f124,f297',
  code: 'm:90 t:2',
});

export function parseSectorSnapshot(payload: unknown, observedAt: number): SectorSample[] {
  const { rc, data } = (payload ?? {}) as {
    rc?: number;
    data?: { total?: number; diff?: Record<string, unknown>[] };
  };
  if (rc !== 0 || !Array.isArray(data?.diff) || data.diff.length !== data.total) {
    throw new Error('东财行业列表不完整');
  }
  const tradeDate = getShanghaiParts(observedAt).dateStr;
  const minuteIndex = timestampToMinuteIndex(observedAt);
  if (minuteIndex === null) return [];
  const rows: SectorSample[] = [];
  const seen = new Set<string>();
  for (const row of data.diff) {
    const { f12: code, f14: name } = row;
    if (
      typeof code !== 'string' ||
      !/^BK\d{4,8}$/.test(code) ||
      typeof name !== 'string' ||
      !name.trim() ||
      Number(row.f13) !== 90 ||
      Number(row.f1) !== 2 ||
      String(row.f297) !== tradeDate.replaceAll('-', '')
    )
      continue;
    if (seen.has(code)) throw new Error('板块代码重复');
    seen.add(code);
    const values = [row.f124, row.f2, row.f3, row.f6, row.f66, row.f72, row.f78, row.f84, row.f62].map(
      parseStrictFiniteNumber
    );
    if (!values.every(Number.isFinite)) continue;
    const [timestamp, price, pct, turnover, superNet, largeNet, mediumNet, smallNet, main] = values;
    const quoteTime = timestamp * 1000;
    if (
      price <= 0 ||
      turnover < 0 ||
      Math.abs(superNet + largeNet - main) > 1 ||
      quoteTime > observedAt + 3000 ||
      observedAt - quoteTime > 60_000 ||
      timestampToMinuteIndex(quoteTime) === null
    )
      continue;
    rows.push({
      code,
      name,
      tradeDate,
      minuteIndex,
      observedAt,
      quoteTime,
      price: price / 100,
      changePct: pct / 100,
      turnover,
      superNet,
      largeNet,
      mediumNet,
      smallNet,
    });
  }
  return rows;
}

export async function fetchSectorSnapshot(): Promise<SectorSample[]> {
  const { buffer } = await fetchBufferWithTimeout({
    provider: 'eastmoney',
    timeoutMs: 8000,
    url: 'https://data.eastmoney.com/dataapi/bkzj/getbkzj?' + query,
    headers: { Referer: 'https://data.eastmoney.com/bkzj/' },
  });
  return parseSectorSnapshot(JSON.parse(buffer.toString('utf8')), Date.now());
}
