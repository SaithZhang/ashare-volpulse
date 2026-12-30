import type { EtfStrategy, FusionStrategyConfig, StockStrategy } from './types';

/** 预览快照只用作并发校验。保存仅修改所选版本，时间戳仍由原仓库生成。 */
export type ApplyMainStrategyRequest = {
  tradeDate: string;
  expectedFusion: FusionStrategyConfig;
} & (
  | { scope: 'stock'; choice: StockStrategy; expectedInheritedSymbols: string[] }
  | { scope: 'etf'; choice: EtfStrategy; expectedInheritedSymbols: string[] }
  | { scope: 'symbol'; symbol: string; expectedThresholdsJson: string | null; choice: EtfStrategy | null }
);
