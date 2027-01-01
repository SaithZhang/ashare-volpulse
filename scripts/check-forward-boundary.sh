#!/bin/bash
# bash scripts/check-forward-boundary.sh /absolute/path/s.db [修复提交]
# 仅离线条件实验。真实分钟线按 :59 同步送达，绝不能据此回填历史前向。
# feat/forward-boundary-check-1231 验收记录：f056f29 对 daed408 三组及类型检查已跑通。
# 主 D 和静默信号恢复，成绩共同分钟仍受重复包 SKIP 影响。下次用修复提交重跑核对。
# 13:00 不注入跨午休包。最后一根只用于估值，不追加 15:00 决策。
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
export INPUT=${1:?请指定只读快照绝对路径}
[[ "$INPUT" = /* && -f "$INPUT" ]]
base=$(git rev-parse --verify f056f29^{commit})
fix=$(git rev-parse --verify --end-of-options "${2:-daed408}^{commit}")
out=$(mktemp -d /private/tmp/vp-boundary.XXXXXXXX)
echo "$out"
printf 'base=%s\nfix=%s\n' "$base" "$fix" | tee "$out/commits"
export HOME="$out/home" TZ=Asia/Shanghai
mkdir "$HOME"
for t in A B C; do
  ref=$base
  if [[ $t = C ]]; then ref=$fix; fi
  dir="$out/$t"
  mkdir -p "$dir/tests/scheduler"
  git archive "$ref" src vitest.config.mts tsconfig.json tsconfig.node.json tsconfig.web.json package.json | tar -xf - -C "$dir"
  ln -s "$PWD/node_modules" "$dir/node_modules"
  # 固定同一套假行情提供器，只替换被测源码。
  {
    echo "import {writeFileSync} from 'node:fs'; import type {SymbolEnergySnapshot} from '../../src/shared/types';"
    echo "import {readStrategyPerformance} from '../../src/main/storage/strategyPerformance';"
    git show "$base:tests/scheduler/pollingScheduler.test.ts" | sed -n '4,5p;7,13p;16,25p;/^function makeSnapshot(/,/^describe(/ { /^describe(/!p; }'
    cat <<'TEST'
// 独立条件实验。分钟样本只用于合成同到齐的测试流，不用于还原或补写历史前向。
it('整日跨分钟重复包', async () => {
  vi.stubGlobal('fetch', () => { throw Error('offline') });
  const day = '2026-12-31', symbol = '588000.SH', prev = '2026-12-30';
  const ids = ['D','V3','V3-BULL','V3-Bear'];
  const src = new DatabaseSync(process.env.INPUT!, {readOnly:true});
  src.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN');
  const codes = [symbol,'000001.SH','399106.SZ','000852.SH','000016.SH'];
  const rows = src.prepare(`SELECT symbol,trade_date tradeDate,minute_index minuteIndex,minute_str minuteStr,
    price,cum_volume cumVolume,cum_turnover cumTurnover,bar_turnover barTurnover,source FROM intraday_bars
    WHERE symbol=? AND trade_date<=? ORDER BY trade_date,minute_index`);
  const bars = codes.flatMap(code=> rows.all(code,day)) as unknown as IntradayBarRow[];
  const days = [...new Set(bars.map(b=>b.tradeDate))].sort();
  const data = new Map(codes.map(code=>[code,bars.filter(b=>b.symbol===code && b.tradeDate===day)]));
  const previous = (code:string)=>bars.filter(b=>b.symbol===code && b.tradeDate===prev);
  const auctions = new Map(src.prepare('select symbol,open_price openPrice,auction_turnover auctionTurnover from auction_snapshots where trade_date=?').all(day).map(r=>[String(r.symbol),{openPrice:Number(r.openPrice),auctionTurnover:Number(r.auctionTurnover)}]));
  const mark = src.prepare('select tick_at,received_at,price,quote_at,volume,turnover from journal_close_quotes where symbol=? and trade_date=? and minute=239 and price>0 order by received_at limit 1').get(symbol,day)!;
  src.exec('ROLLBACK'); src.close();
  const db = new AppDatabase(':memory:'), audit = new DatabaseSync(':memory:');
  const journal = new LiveJournalStore(audit);
  vi.spyOn(db,'journal','get').mockReturnValue(journal);
  db.upsertIntradayBars(bars.filter(b=>b.tradeDate<day));
  db.upsertWatchlistItem({symbol,name:symbol,sortOrder:0,alertEnabled:true,customThresholdsJson:null});
  let now=shanghaiToTimestampMs(day,9,30), quotes=new Map<string,QuoteSnapshot>();
  for(const strategyId of ids.slice(1)) expect(journal.setEnabled({strategyId,version:'d7508da-1',revision:0,enabled:true,tradeDate:day},now-60000).ok).toBe(true);
  const provider=createFakeProvider('tencent',{
    fetchBatchSnapshots:async syms=>new Map(syms.filter(s=>quotes.has(s)).map(s=>[s,quotes.get(s)!])),
    fetchIntradayMinutes:async code=>!data.has(code)?[]:[day,prev].map(date=>({
      symbol:code,tradeDate:date,prevClose:previous(code)[239].price,source:'tencent' as const,
      bars:date===day?[]:previous(code),auction:date===day?auctions.get(code)??null:null
    }))
  });
  const review=vi.spyOn(db,"recordFusionReview");
  const main:AlertEventInput[]=[];
  const scheduler=new PollingScheduler({database:db,primarySnapshotProvider:provider,primaryIntradayProvider:provider,
    secondarySnapshotProvider:createFakeProvider('sina'),secondaryIntradayProvider:createFakeProvider('eastmoney'),
    hithinkProvider:createFakeHithink({configured:true,tradingDays:days,snapshots:async()=>new Map()}),
    fusionStrategy:{enabled:true,etfStrategy:'D',etfReverseEnabled:true},alertConfig:{enabled:true},
    nowFn:()=>now,sleepFn:async()=>{},backfillDelayMs:0,onAlertTriggered:e=>{if(e.fusionMeta)main.push(e)}});
  const start=(m:number)=>shanghaiToTimestampMs(day,9,30)+60000*(m+(m>=120?90:0));
  let repeats=0;
  for(let m=0;m<240;m++){
    if(process.env.DUP==='1' && m && m!==120){
      now=start(m)+1000; await scheduler.tickOnce(); repeats++;
    }
    now=start(m)+59000;
    quotes=new Map(codes.map(code=>{
      const b=data.get(code)![m],prevClose=previous(code)[239].price;
      expect(b.minuteIndex).toBe(m);
      return [code,{...makeSnapshot({symbol:code,tradeDate:day,timestampMs:now,price:b.price,prevClose,
        turnover:b.cumTurnover,changePct:Math.round((b.price/prevClose-1)*10000)/100}),
        volumeShares:b.cumVolume,open:auctions.get(code)!.openPrice,changeAmt:b.price-prevClose}];
    }));
    await scheduler.tickOnce();
  }
  const last=data.get(symbol)![239];
  expect(last.price).toBe(mark.price);
  const board=journal.dashboardSnapshot(day,Number(mark.received_at),{...scheduler.getLatestState()!.status,mode:'IDLE',phase:'POST_MARKET'},
    [{symbol,todaySeries:[last]} as SymbolEnergySnapshot]);
  const signals=(events:AlertEventInput[])=>events.map(e=>[new Date(e.createdAt+28800000).toISOString().slice(11,19),e.minuteIndex,e.eventType,e.fusionMeta!.tradeSide,e.fusionMeta!.triggerPrice]);
  const counts=audit.prepare(`select strategy,sum(kind='SKIP') skipEvents,
    sum(kind='SKIP' and i.observed_at%60000=1000) duplicateSkips,
    count(distinct case when kind='DECISION' then json_extract(details,'$.minute') end) decisions,
    count(distinct case when json_extract(input,'$.liveBar') and json_extract(input,'$.ready') then json_extract(input,'$.closed.minuteIndex') end) ready
    from journal_events e join journal_runs r on e.run=r.id join journal_inputs i on i.id=e.input_id where strategy!='A' group by strategy`).all();
  const summary=ids.map(id=>({id,signals:signals(board.signals.filter(e=>e.strategy===id)),score:board.catalog!.find(c=>c.strategyId===id)!.score}));
  // 只有旁路估值，不向引擎追加尾盘决策。
  journal.recordCloseQuote(day,239,Number(mark.tick_at),Number(mark.received_at),{
    ...quotes.get(symbol)!,timestampMs:Number(mark.quote_at),price:Number(mark.price),
    volumeShares:Number(mark.volume),turnover:Number(mark.turnover)});
  audit.exec("CREATE TABLE trading_days(date TEXT PRIMARY KEY,is_open INTEGER)");
  for(const date of days) audit.prepare('INSERT INTO trading_days VALUES (?,1)').run(date);
  const versions=ids.map(strategyId=>({strategyId,version:strategyId==='D'?'1':'d7508da-1'}));
  const performance=(['native','common'] as const).map(mode=>
    readStrategyPerformance(audit,{symbol,period:'today',mode,versions},day));
  const result={performance,mainValid:new Set(review.mock.calls.map(([e])=>e).filter(e=>e.kind==="DECISION"||e.kind==="SIGNAL").map(e=>e.details.expectedClosedIndex)).size, executions:board.signals.filter(e=>ids.includes(e.strategy)).map(e=>[e.strategy,e.execution]),repeats,mark,main:signals(main),counts,summary,warnings:board.warnings};
  writeFileSync(process.env.OUT!,JSON.stringify(result,null,2));

  db.close();audit.close();vi.unstubAllGlobals();
},60000);
TEST
  } > "$dir/tests/scheduler/boundary.test.ts"
  (cd "$dir"; export DUP=1 OUT="$out/$t.json"
   if [[ $t = A ]]; then export DUP=0; fi
   node_modules/.bin/vitest run tests/scheduler/boundary.test.ts > "$out/$t.log" 2>&1) &
  pids+=("$!")
done
for pid in "${pids[@]}"; do wait "$pid"; done
# 总结只读生产结果。保留 null，不能把缺估值当零或用看板毛额代替。
node - "$out" <<'JS'
const fs = require('node:fs'), dir = process.argv[2];
const results = ['A','B','C'].map(t => {
  const r = JSON.parse(fs.readFileSync(dir+'/'+t+'.json','utf8'));
  const [native, common] = r.performance;
  console.log(t,'主D',r.mainValid,r.main,'共同分钟',common.commonMinutes);
  console.table(r.summary.map(({id,score,signals}) => {
    const row = p => p.rows.find(x=>x.strategyId===id);
    const {skipEvents,duplicateSkips,decisions} = r.counts.find(x=>x.strategy===id);
    return {id,decisions,skipEvents,duplicateSkips,boardGaps:score.gaps,grossFloat:score.floating,
      gaps:row(native).gaps,closed:row(native).closedCount,nativeFloat:row(native).floating,
      commonFloat:row(common).floating,signals:JSON.stringify(signals)};
  }));
  return {main:r.main,mainValid:r.mainValid,summary:r.summary,executions:r.executions,
    performance:r.performance.map(p=>[p.commonMinutes,p.rows.map(x=>[x.strategyId,x.minutes,x.gaps,x.closedCount,x.net,x.floating])])};
});
const [a,,c]=results;
console.log('A/C 差异字段',Object.keys(a).filter(k=>JSON.stringify(a[k])!==JSON.stringify(c[k])));
JS
