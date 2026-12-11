// The compact thresholds table the tuning reference shows at each `<!-- detector:<type> -->`
// marker. Values come from the DETECTORS entries, so the table cannot drift from the code that
// decides a finding; THRESHOLD_LABELS only names each value and its unit, and a test requires one
// label per threshold. Read through detector-catalog.ts, so the HTML export never reaches it.
import { DETECTORS } from './detector-catalog.ts';

type Unit = 'count' | 'minutes' | 'pct' | 'pct100' | 'factor' | 'bytes' | 'ms' | 'seconds' | 'MiB' | 'GiB';
type Label = readonly [label: string, unit: Unit];

/** Readable label and unit for each threshold, keyed by detector type then threshold name. */
export const THRESHOLD_LABELS: Readonly<Record<string, Readonly<Record<string, Label>>>> = {
  skew: {
    ratioWarn: ['Slowest-to-median task time ratio', 'factor'],
    minTasksForP95: ['Minimum tasks to use the P95 tail', 'count'],
    dataShareMin: ['Share of the slow tasks\' extra time that data volume must explain', 'pct'],
    floorPctWarn: ['Minimum recoverable time, share of run', 'pct'],
  },
  stageShape: {
    pRatioMax: ['Tasks per core below', 'factor'],
    oiRatioMax: ['Maximum output-to-input ratio', 'factor'],
    skewWarn: ['Longest-to-median task time ratio', 'factor'],
    stageShareMin: ['Longest task, share of stage time', 'pct'],
    lowParallelismFloorPct: ['Minimum low-parallelism stage time, share of run', 'pct'],
    taskStageSkewFloorPct: ['Minimum task skew stage time, share of run', 'pct'],
  },
  shuffle: {
    minBytes: ['Minimum shuffle size', 'bytes'],
    stageFloorPct: ['Minimum stage time, share of run', 'pct'],
  },
  partitionSizing: {
    skewRatio: ['Largest-to-median partition ratio', 'factor'],
    skewFloorBytes: ['Minimum largest partition', 'bytes'],
    singleKeyShare: ['Single-key share of shuffle read', 'pct'],
    lowParTotalBytes: ['Low parallelism: minimum shuffle read', 'bytes'],
    lowParMaxTasks: ['Low parallelism: maximum tasks', 'count'],
    maxPartBytes: ['Maximum partition size', 'bytes'],
  },
  spill: {
    singleTaskDiskGiB: ['Single-task disk spill', 'GiB'],
    singleTaskMemGiB: ['Single-task memory spill', 'GiB'],
    highDiskGiB: ['High disk spill, largest task', 'GiB'],
    highTaskDiskMB: ['High disk spill, largest task divided by task count', 'MiB'],
    highMemGiB: ['High memory spill, largest task', 'GiB'],
    medDiskMB: ['Medium disk spill, largest task', 'MiB'],
    medMemGiB: ['Medium memory spill, largest task', 'GiB'],
    skewRatio: ['Skewed spill: largest-to-median ratio', 'factor'],
    skewDiskFloorMB: ['Skewed spill: minimum disk spill of the largest task', 'MiB'],
    skewMemFloorMB: ['Skewed spill: minimum memory spill of the largest task', 'MiB'],
    skewMinTasks: ['Skewed spill: minimum tasks', 'count'],
    stageFloorPct: ['Minimum stage time, share of run', 'pct'],
    wideRowRatio: ['Wide rows: spill-to-input ratio', 'factor'],
    wideRowMinInputMB: ['Wide rows: minimum input', 'MiB'],
    peakNearShareRatio: ['Task peak memory, share of slot execution memory', 'pct'],
  },
  gc: {
    warnPct100: ['High GC share of executor run time', 'pct100'],
    lowInfoPct100: ['Low GC share of executor run time', 'pct100'],
    minRunTimeMs: ['Minimum executor run time', 'ms'],
    lowInfoFloorPct: ['Minimum stage time for the low-GC note, share of run', 'pct'],
  },
  slowHost: {
    minHosts: ['Minimum hosts', 'count'],
    minTasks: ['Minimum tasks', 'count'],
    ratioWarn: ['Host mean task time versus peers', 'factor'],
    minShare: ['Minimum host share', 'pct'],
    shareWarn: ['Warning host share', 'pct'],
    taskShareWarn: ['Warning task share', 'pct'],
    ratioTiers: ['Severity tiers, ratio', 'factor'],
    floorMs: ['Minimum time difference', 'ms'],
    floorBytes: ['Minimum data difference', 'bytes'],
    stageFloorPct: ['Minimum stage time, share of run', 'pct'],
    outlierAlpha: ['Outlier false-alarm chance', 'pct'],
  },
  stageSlowness: {
    infoMin: ['Minimum stage duration', 'minutes'],
  },
  failures: {
    minTasks: ['Minimum tasks', 'count'],
    warnRate: ['Warning failed-task share', 'pct'],
    critRate: ['Critical failed-task share', 'pct'],
  },
  straggler: {
    minTasks: ['Minimum tasks', 'count'],
    shareWarn: ['Straggler share', 'pct'],
    shareWarnAtFloor: ['Straggler share with enough recoverable time', 'pct'],
    warnPct: ['Warning speculative share', 'pct'],
    critPct: ['Critical speculative share', 'pct'],
    floorPctWarn: ['Warning minimum recoverable time, share of run', 'pct'],
    floorPctCrit: ['Critical minimum recoverable time, share of run', 'pct'],
  },
  speculationWaste: {
    minWasted: ['Minimum wasted attempts', 'count'],
    minWasteMs: ['Minimum wasted executor time', 'ms'],
  },
  retryWaste: {
    minWasted: ['Minimum wasted attempts', 'count'],
    minWasteMs: ['Minimum wasted executor time', 'ms'],
  },
  tinyTask: {
    minTasks: ['Minimum tasks', 'count'],
    maxP50: ['Maximum median task time', 'ms'],
    maxP95: ['Maximum P95 task time', 'ms'],
    stageFloorPct: ['Minimum stage time, share of run', 'pct'],
  },
  coldStart: {
    gapSeconds: ['Wait for the first executor', 'seconds'],
  },
  utilization: {
    minUtil: ['Warning core utilization below', 'pct'],
    criticalUtil: ['Critical core utilization below', 'pct'],
  },
  rightSizing: {
    tolerancePct: ['Runtime tolerance', 'pct100'],
    maxCoreShare: ['Maximum share of observed peak cores', 'pct'],
    minBaselineCores: ['Minimum observed peak cores', 'count'],
    maxModelErrorPct: ['Maximum model error', 'pct100'],
  },
  memoryUtilization: {
    idleCoreWarn: ['Idle share of allocated core time', 'pct'],
    bandTooHigh: ['Memory use below this reads as over-provisioned', 'pct'],
    wasteBufferMultiplier: ['Wasted memory time versus used', 'factor'],
  },
  cacheUtilization: {
    cachedRatioWarn: ['Warning cached share of partitions below', 'pct'],
    cachedRatioInfo: ['Info cached share of partitions below', 'pct'],
    diskRatioWarn: ['Warning disk share of cached data above', 'pct'],
    diskRatioInfo: ['Info disk share of cached data above', 'pct'],
  },
  coreLocality: {
    minTasks: ['Minimum tasks', 'count'],
    warnRatio: ['Warning non-local task share', 'pct'],
    critRatio: ['Critical non-local task share', 'pct'],
    warnCostShare: ['Warning modeled cost, share of task time', 'pct'],
    critCostShare: ['Critical modeled cost, share of task time', 'pct'],
  },
  autoscalingChurn: {
    shortLivedMs: ['Short-lived executor lifetime', 'ms'],
    warningPct: ['Warning short-lived share of removed executors', 'pct'],
    criticalPct: ['Critical short-lived share of removed executors', 'pct'],
    minExecutors: ['Minimum removed executors', 'count'],
  },
  cachingOpportunity: {
    minExecutions: ['Minimum executions reading the same data', 'count'],
  },
  jobFailureRate: {
    infoRate: ['Info failed-job share', 'pct'],
    warnRate: ['Warning failed-job share', 'pct'],
    critRate: ['Critical failed-job share', 'pct'],
  },
  configAudit: {
    floorMB: ['Memory overhead floor', 'MiB'],
    floorPct: ['Memory overhead share of executor memory', 'pct'],
  },
  duplicatePlanSubtree: {
    minSubtreeSize: ['Minimum operators in the subtree', 'count'],
    minOccurrences: ['Minimum occurrences', 'count'],
    stageFloorPct: ['Minimum stage time, share of run', 'pct'],
  },
  smallFiles: {
    minFiles: ['Minimum files', 'count'],
    maxAvgFileSizeMB: ['Maximum average file size', 'MiB'],
  },
  broadcastSizing: {
    broadcastTiers: ['Broadcast size tiers', 'bytes'],
    comparisonTiers: ['Shuffled-side size tiers', 'bytes'],
    overBroadcastBytes: ['Over-broadcast size', 'bytes'],
    minSmallerSideBytes: ['Minimum smaller join side', 'bytes'],
  },
  pythonUdf: {
    minBytesSent: ['Minimum data sent to Python', 'bytes'],
    minStageMs: ['Minimum stage time', 'ms'],
  },
  nestedLoopJoin: {
    minOutputRows: ['Minimum output rows', 'count'],
    minExpansion: ['Output rows versus the larger input', 'factor'],
  },
  mergeRewrite: {
    minCopiedRows: ['Minimum copied rows', 'count'],
    minCopiedToChangedRatio: ['Copied-to-changed rows ratio', 'factor'],
    minTargetFiles: ['Minimum target files', 'count'],
    minFilesKeptShare: ['Minimum share of files kept', 'pct'],
    maxTouchedPartitionShare: ['Maximum share of partitions touched', 'pct'],
  },
  unprunedScan: {
    minBytesRead: ['Minimum bytes read', 'bytes'],
    minPartitionsRead: ['Minimum partitions read', 'count'],
  },
};

const BYTE_UNITS = [['GiB', 1024 ** 3], ['MiB', 1024 ** 2], ['KiB', 1024]] as const;
const round = (n: number, digits: number) => String(Number(n.toFixed(digits)));

function formatValue(value: number, unit: Unit): string {
  switch (unit) {
    case 'count': return value.toLocaleString('en-US');
    case 'pct': return `${round(value * 100, 2)}%`;
    case 'pct100': return `${round(value, 2)}%`;
    case 'factor': return `${round(value, 2)}×`;
    case 'ms': return value >= 1000 ? `${round(value / 1000, 2)} s` : `${value} ms`;
    case 'minutes': return `${value} min`;
    case 'seconds': return `${value} s`;
    case 'MiB': case 'GiB': return `${round(value, 2)} ${unit}`;
    case 'bytes': {
      const [name, size] = BYTE_UNITS.find(([, size]) => value >= size) ?? ['B', 1];
      return `${round(value / size, 2)} ${name}`;
    }
  }
}

/** The thresholds table for one detector type, or '' when it has none. Throws on an unknown type
 * or a threshold with no label. */
export function renderThresholdTable(detectorType: string): string {
  const entries = DETECTORS.filter((d) => d.type === detectorType);
  if (entries.length === 0) {
    throw new Error(`Unknown detector type "${detectorType}" in a <!-- detector:... --> marker; known types: ${DETECTORS.map((d) => d.type).join(', ')}.`);
  }
  const rows: string[] = [];
  for (const { thresholds } of entries) {
    for (const [name, value] of Object.entries(thresholds)) {
      const label = THRESHOLD_LABELS[detectorType]?.[name];
      if (!label) throw new Error(`Threshold "${detectorType}.${name}" has no label in THRESHOLD_LABELS.`);
      const text = Array.isArray(value) ? value.map((v) => formatValue(v, label[1])).join(', ') : formatValue(value as number, label[1]);
      rows.push(`| ${label[0]} | ${text} |`);
    }
  }
  if (rows.length === 0) return '';
  return ['| Threshold | Value |', '| --- | --- |', ...rows].join('\n');
}

/** Replaces each `<!-- detector:<type> -->` marker line with that detector's thresholds table; a
 * detector without thresholds leaves nothing. Throws on an unknown type. */
export function injectThresholdTables(md: string): string {
  return md.replace(/^<!-- detector:([A-Za-z]+) -->\n?/gm, (_, type: string) => {
    const table = renderThresholdTable(type);
    return table ? `${table}\n` : '';
  });
}
