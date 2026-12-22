import { useEffect, useState } from 'react';
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts';

import { formatDuration } from '@sparkforensics/core/view-model';
import type { AppModel, TaskData } from '@sparkforensics/core/types';
import { loadCoreUsageHistogram } from '@/view/core-usage-histogram-data';
import { useLiveTaskData } from '@/view/useLiveTaskData';
import { useStore } from '@/store/store';
import { CHART_COLORS, ChartFrame } from '../charts/ChartTheme';
import { downsample } from '../charts/downsample';
import { DocsLink } from '../DocsContext';
import { WidgetCard } from '../WidgetCard';
import { useCardDisclosure } from '../WidgetGrid';
import { WidgetLeadSummary } from '../WidgetLeadSummary';

const HEIGHT = 220;

interface HistogramRow {
  cores: string;
  coreCount: number;
  ms: number;
}

export interface CoreUsageHistogramProps {
  appModel: AppModel;
  getTaskData: (id: number) => Promise<TaskData>;
}

/** Whether the run has stages to chart; the grid mounts the tile only then. */
export function hasCoreUsageHistogram(appModel: AppModel): boolean {
  return appModel.stages.size > 0;
}

export function CoreUsageHistogram({ appModel, getTaskData }: CoreUsageHistogramProps) {
  const { unavailable, getTaskData: sourceGetTaskData } = useLiveTaskData(getTaskData);
  // This card needs every stage's tasks, and an export holds only the flagged ones.
  const exportMode = useStore((s) => s.exportMode);
  const noTaskData = unavailable || exportMode;
  const liveGetTaskData = exportMode ? undefined : sourceGetTaskData;
  const [histogram, setHistogram] = useState<number[] | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  // The card's disclosure is the board's; the task-data fetch below is gated on it being open.
  const { open, setOpen } = useCardDisclosure(false);
  const hasStages = hasCoreUsageHistogram(appModel);

  useEffect(() => {
    if (!hasStages || !open || histogram !== null || !liveGetTaskData) return;
    let cancelled = false;
    loadCoreUsageHistogram(appModel, liveGetTaskData).then(({ histogram: hist, incomplete: inc }) => {
      if (cancelled) return;
      setHistogram(hist);
      setIncomplete(inc);
    });
    return () => {
      cancelled = true;
    };
  }, [appModel, liveGetTaskData, hasStages, open, histogram]);

  if (!hasStages) return null;

  const rows: HistogramRow[] = (histogram ?? []).map((ms, coreCount) => ({
    cores: String(coreCount),
    coreCount,
    ms,
  }));
  const sampled = downsample(rows);
  const busiest = rows.reduce((a, b) => (b.ms > a.ms ? b : a), rows[0]);

  return (
    <WidgetCard
      title="Core-Usage Distribution"
      id="core-usage-histogram"
      open={open}
      onOpenChange={setOpen}
      summary={
        histogram !== null && busiest ? (
          <WidgetLeadSummary
            value={formatDuration(busiest.ms)}
            context={`at ${busiest.coreCount} concurrent core${busiest.coreCount === 1 ? '' : 's'}`}
          />
        ) : undefined
      }
    >
      {histogram === null ? (
        noTaskData ? (
          <p className="text-muted-foreground text-xs">Core-usage detail isn&rsquo;t available for this run.</p>
        ) : (
          <p className="text-muted-foreground text-xs">Loading core usage…</p>
        )
      ) : (
        <>
          <ChartFrame
            ariaLabel="Wall-clock time spent at each concurrent-core count across the run. See the table below for exact values."
            height={HEIGHT}
            table={{
              caption: 'Wall-clock time by concurrent-core count',
              columns: ['Concurrent cores', 'Time'],
              rows: histogram.map((ms, coreCount) => [coreCount, formatDuration(ms)]),
              align: ['right', 'right'],
            }}
          >
            <BarChart data={sampled}>
              <CartesianGrid vertical={false} stroke={CHART_COLORS.muted} strokeOpacity={0.2} />
              <XAxis
                dataKey="cores"
                tick={{ fontSize: 11 }}
                label={{ value: 'Concurrent busy cores', position: 'insideBottom', offset: -5, fontSize: 12 }}
              />
              <YAxis
                tick={{ fontSize: 11 }}
                width={48}
                tickFormatter={(value: number) => formatDuration(value)}
              />
              <Bar dataKey="ms" name="Time" fill={CHART_COLORS.stage} />
            </BarChart>
          </ChartFrame>
          {incomplete ? (
            <p className="text-muted-foreground text-xs">
              Reopen this file to compute full core usage because some task data was released.
            </p>
          ) : null}
          <p className="text-muted-foreground text-xs">
            See <DocsLink anchor="#bottleneck-utilization">how to read concurrent-core utilization</DocsLink>.
          </p>
        </>
      )}
    </WidgetCard>
  );
}
