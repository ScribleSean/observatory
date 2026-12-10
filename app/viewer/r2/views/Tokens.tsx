// Tokens: follows the device chips and the range. A sum across computers is labeled "not deduplicated" and
// shown next to its per-device parts. Unknown is never drawn as 0.
import type { Frame, TokensVM } from '../../../../lib/view-r2.mjs';
import type { Scope, Range } from '../../../../lib/scope.mjs';
import { useContext } from 'react';
import { R2Context } from '../data';
import { buildTokens } from '../../../../lib/view-r2.mjs';
import { Block, BarList, Columns, Tail, Empty, StateView, Strip, UNKNOWN, bucketWord, clock, dateIn, dayColumns, drillUnit, labelSteps, money, names, partBars, share, tokenAxis, tokens, type Cell } from './parts';
import './more.css';

/** `open` moves the range, so a click on a bar opens the range under it. Without it a bar only shows its numbers. */
export type TokensData = { vm: TokensVM; now: number; open?: (range: Range) => void };

// The kinds come from the view model (lib/view-r2.mjs buildTokens), which leaves out computers that are off and
// makes a kind Unknown when a day was not read, as the All tokens total does.
export function TokensBody({ vm, now, open }: TokensData) {
  const frame = vm.frame as Frame, { period } = frame;
  const timeZone = frame.timeZone, today = dateIn(now, timeZone);
  const selected = frame.devices.filter(device => device.selected);
  const staleToday = period.unit === 'day' && period.current && selected.length === 1 && selected[0].state === 'stale';
  if (staleToday || (vm.total.value === null && selected.length === 1))
    return <StateView title={UNKNOWN} line={`${selected[0]?.name ?? 'This computer'} has not been read since ${selected[0]?.since ? clock(selected[0].since, timeZone, now) : 'it was set up'}.`} />;
  if (vm.total.value === 0) return <StateView title="No tokens" line={`Nothing ran in ${period.label}.`} />;
  const total = vm.total.value;
  const cells: Cell[] = [
    { label: 'All tokens', value: tokens(total), context: vm.total.atLeast ? vm.total.atLeast.text : `${vm.total.deltaText ?? `in ${period.label}`}${vm.total.sumLabel ? `, ${vm.total.sumLabel}` : ''}` },
    ...vm.byKind.map(part => ({ label: part.label, value: tokens(part.value), context: part.value === null ? 'a day was not read' : `${share(part.value, total)} of tokens` })),
    { label: 'Spend per 1M tokens', mark: true, value: vm.spend.value === null || !total ? UNKNOWN : money(vm.spend.value / (total / 1e6)), context: 'API equivalent' },
  ];
  const devices = vm.total.breakdowns.device ?? [];
  const tools = vm.total.breakdowns.tool ?? [];
  const unknownDevices = devices.filter(part => part.value === null).map(part => part.label);
  const foot = vm.total.sumLabel && devices.length > 1
    ? <>{devices.map(part => `${part.label} ${part.text}`).join(', ')}. Summed across computers, {vm.total.sumLabel}.</>
    : unknownDevices.length ? <><span className="dot stale" />{names(unknownDevices)} could not be read for a day in this range.</> : undefined;
  const drill = drillUnit(period.unit);
  const columns = dayColumns(period, new Map(vm.days.map(day => [day.date, day.tokens.value])), today);
  return (
    <div className="grid more">
      <Strip cells={cells} foot={foot} />
      <Block span={8} title="Tokens over time" sub={`per ${bucketWord(period.unit)}, all token kinds`}>
        {period.unit === 'day'
          ? <Empty title="Kept per day" line="Tokens are recorded per day, so one day has no hourly chart. Pick Week or Month to see the days." />
          : <Columns columns={columns} format={tokens} axis={tokenAxis} steps={labelSteps(period.unit)} 
              drill={drill} onOpen={open && drill ? key => open({ unit: drill, anchor: key }) : undefined} />}
      </Block>
      <Block title="Spend by model" sub="API equivalent">
        <div className="bb"><BarList items={partBars(vm.spend.breakdowns.model)} format={money} accent limit={6} /></div>
      </Block>
      <Tail rows>
      {tools.length > 1 && <Block title="Tokens by tool" sub="all token kinds">
        <div className="bb"><BarList items={partBars(tools)} format={tokens} limit={6} /></div>
      </Block>}
      <Block title="Tokens by model" sub="all token kinds">
        <div className="bb"><BarList items={partBars(vm.total.breakdowns.model).map((bar, index) => {
          const part = vm.total.breakdowns.model![index];
          return part.atLeast === null ? bar : { ...bar, text: part.text };
        })} format={tokens} limit={8} /></div>
      </Block>
      <Block title="Tokens by kind">
        <div className="bb"><BarList items={vm.byKind.map(part => ({ key: part.key, label: part.label, value: part.value }))} format={tokens} /></div>
      </Block>
      <Block title="Spend by repo">
        <div className="bb">{(vm.spend.breakdowns.repo ?? []).length ? <BarList items={partBars(vm.spend.breakdowns.repo)} format={money} accent limit={8} /> : <Empty title="No repositories" line="No session in this range ran in a repository." />}</div>
      </Block>
      <Block title="Spend by kind of work" foot={<>Is the top model doing small jobs? See Drift.</>}>
        <div className="bb"><BarList items={partBars(vm.spend.breakdowns.kind)} format={money} accent limit={8} /></div>
      </Block>
      </Tail>
    </div>
  );
}

export function Tokens({ snapshot, scope, now }: { snapshot: object; scope: Scope; now: number }) {
  const ui = useContext(R2Context);
  return <TokensBody vm={buildTokens(snapshot, scope, { now })} now={now} open={ui ? range => ui.setScope({ ...scope, range }) : undefined} />;
}
