// The interpretation layer of a run as plain data: the verdict, which checks could not run and
// why, every finding's formatted savings, and the run-shape figures. Everything here can change
// the conclusion about a run, so it is computed once, by the core that ran the detectors, and
// handed to the renderer as data. `analyzeRun` calls `interpretRun` for every surface, and `redactRun`
// calls it again over the redacted findings; the exported bundle only renders what it carries, so an
// exported file shows the conclusions of the core that wrote it, not of the core that opens it.
import {
  hasFinishedStage, partitionChecks, verdictGaps, type CheckEntry, type NotRunCheck,
} from './check-coverage.ts';
import { computeCoreLocalityRatio } from './core-locality-ratio.ts';
import { buildLocalityChart, type LocalityChart } from './core-usage-locality.ts';
import { detectorInfoByType, type DetectorInfo } from './detector-docs.ts';
import type { ThresholdOverrides } from './detectors.ts';
import { computeEfficiencyModel } from './efficiency-model.ts';
import { attributeEtlPhases } from './etl-phases.ts';
import { bandRank, worstImpactBand } from './impact-band-order.ts';
import {
  estimateProvenance, impactEstimateCompact, impactEstimateFigure, impactFigure, savingsMeaning,
} from './impact-format.ts';
import { intentGuards, intentSavings, rankedByIntent, rightSizingTimeCostMs, type IntentGuard } from './intent.ts';
import { isEligible } from './recommendation-rollup.ts';
import { buildConfigPatch } from './config-patch.ts';
import type { ConfigPatch } from './config-patch-format.ts';
import { quotesReasonOf } from './run-outcome.ts';
import { computeRunShape, type RunShape, type ScorecardFlag } from './run-shape.ts';
import { findingsOfType } from './findings-of-type.ts';
import { runTiming, type RunTiming } from './run-timing.ts';
import {
  buildNextSteps, buildRunVerdict, FINDING_DISPLAY_ORDER, quotedReasonText, rankBySavings, stepCopyText,
} from './run-verdict.ts';
import { extractWriteTargets, notRunWriteFigures } from './write-targets.ts';
import { recommendationText } from './finding-names.ts';
import { getScorecardEstimates } from './scorecard-estimates.ts';
import { singleStageId, stagesOfFinding } from './finding-filter-predicate.ts';
import { checkConcurrentJobGroups } from './job-groups.ts';
import { computeWallClock } from './wall-clock.ts';
import { computeWastedCoreHours, type WastedCoreHoursResult } from './wasted-core-hours.ts';
import type { AppModel, Finding } from './types.ts';

/** A finding's savings figures, formatted with their units, so a widget shows the figure
 * without formatting it. */
export interface FindingSavings {
  /** The one-line figure the verdict and the findings list lead with: the wall-clock range, or
   * the raw resource figure for a cost-only finding. */
  figure: string | null;
  /** What `figure` counts ("of run time", "of core time"). */
  meaning: string | null;
  /** The widget board's "Potential savings" figure (the range, or raw waste only without one). */
  board: string | null;
  /** High-end-only form for dense lists. */
  compact: string | null;
  /** Advanced view's one-sentence account of how the figure was derived. */
  provenance: string | null;
}

/** One verdict step, fully worded. `leadId` names the finding the step routes to. */
export interface InterpretedStep {
  key: string;
  leadId: string;
  stageId: number | null;
  /** The other finding types flagged at the same location. */
  relatedTypes: string[];
  /** "What to try": Spark's recorded reason pointer when the step quotes it, else the
   * finding's recommendation. */
  recommendation: string;
  /** The step as pasteable text. */
  copyText: string;
}

/** One cost-lane entry: a finding ranked by the busy core time its fix removes.
 * `leadId` names the finding. */
export interface InterpretedCostStep {
  leadId: string;
  stageId: number | null;
  /** The core time as printed ("2.3 core-h"). */
  figure: string;
}

export interface RunVerdictData {
  title: string;
  summary: string[];
  failed: boolean;
  clean: boolean;
  /** Spark's recorded failure reason, first line only. */
  failureReason: string | null;
  /** Ranked by stage task time or idle core time, then potential savings (the time lane, `rankBySavings`). */
  steps: InterpretedStep[];
  /** Ranked by busy core time (the cost lane); only findings with such a figure. */
  costSteps: InterpretedCostStep[];
  /** The run's idle capacity line ("14.8 core-h (22%) of the allocation ran no task."), or null. */
  idleLine: string | null;
  /** How many more places the full findings list holds. */
  remaining: number;
  /** The "Copy next steps" checklist, or null with no step. */
  copyText: string | null;
}

export interface CoverageData {
  noFinishedStages: boolean;
  /** The checks that ran and found nothing, in detector order (`partitionChecks`, the split the
   * CLI/MCP report lists too). */
  clean: CheckEntry[];
  /** The checks the log lacked the data to run, each with why. */
  notRun: NotRunCheck[];
  /** The log-wide reasons checks could not run, each naming what to turn on next time. */
  gaps: string[];
}

export type { ScorecardFlag };

/** The Scorecard's three headline figures (the ones the report's runShape also states) and how
 * each is graded. `wallClockMs` is null without a complete application timing interval. */
export interface RunShapeData extends Pick<RunShape, 'wallClockMs' | 'efficiencyPct' | 'unusedCoreTimePct' | 'efficiencyFlag' | 'unusedCoreTimeFlag'> {
  /** What the log's application start and end say about the run (`runTiming`). */
  timing: RunTiming;
  /** The cold-start finding's seconds, read from the whole catalog so a board filter never changes it. */
  coldStartSeconds: number | null;
  unusedCoreTimeUnavailableReason: 'application-timing' | 'core-usage-summary' | 'executor-capacity' | null;
}

export type WallClockData = ReturnType<typeof computeWallClock>;

export type EfficiencyData = ReturnType<typeof computeEfficiencyModel>;

export type EtlPhasesData = ReturnType<typeof attributeEtlPhases>;

export interface CoreLocalityData {
  /** The Core Usage by Locality chart. */
  chart: LocalityChart;
  /** Non-local task share, with every stage's breakdown (no top-N cut). */
  ratio: ReturnType<typeof computeCoreLocalityRatio>;
}

/** A stage's findings as the stage dialog lists them, in the verdict's step order. */
export interface StageFindingsData {
  findingIds: string[];
  /** Finding types in "start with the first" order; types the verdict cannot route follow. */
  typeOrder: string[];
}

/** What one intent changes on the Findings board: each finding's figure on its axis, the order of
 * the findings that have one, and the fixes it guards. The viewer's choice only picks which of
 * these the board reads. */
export interface IntentData {
  /** Each finding's figure on the intent's axis, in ms (core ms under cost), by id; a finding
   * without one is absent. */
  figures: Record<string, number>;
  /** Eligible finding ids with a figure on the intent's axis, largest first. */
  rank: string[];
  /** Fixes that move the other metric the wrong way, by finding id; a finding with none is absent. */
  guards: Record<string, IntentGuard[]>;
}

/** The unfiltered Findings board: which findings it lists. The board ranks them into groups with
 * `rankedRollup`. */
export interface RollupData {
  eligibleIds: string[];
}

/** Findings are referred to by their `id`, which is unique across a run's catalog and config
 * findings, so the order the findings are held in never matters to a reader. */
export interface RunInterpretation {
  /** Each finding's formatted savings, keyed by finding id. */
  savings: Record<string, FindingSavings>;
  verdict: RunVerdictData;
  coverage: CoverageData;
  runShape: RunShapeData;
  /** How the run's wall-clock time splits across startup, active stages, gaps and idle. */
  wallClock: WallClockData;
  /** Allocated vs. used core-hours. */
  wastedCoreHours: WastedCoreHoursResult;
  /** The driver- vs. executor-bound waste model, or null without run aggregates. */
  efficiency: EfficiencyData | null;
  /** No two job groups overlapped, so wall-clock-based splits and predictions are exact. */
  wallClockReliable: boolean;
  /** Stage time summed by ETL phase. */
  etlPhases: EtlPhasesData;
  coreLocality: CoreLocalityData;
  /** Per finding type: widget order, doc anchor and clean-check criterion. */
  detectors: Record<string, DetectorInfo>;
  /** Every rankable finding's id, in `rankBySavings` order. */
  savingsRank: string[];
  /** Keyed by stage id, for stages with at least one finding. */
  stages: Record<string, StageFindingsData>;
  rollup: RollupData;
  /** The Spark properties the remediations set; the dashboard renders it for the platform the viewer picks. */
  configPatch: ConfigPatch;
  intent: { cost: IntentData; performance: IntentData };
}

export function findingSavings(finding: Finding): FindingSavings {
  return {
    figure: impactFigure(finding),
    meaning: savingsMeaning(finding),
    board: impactEstimateFigure(finding.impactEstimate)?.text ?? null,
    compact: impactEstimateCompact(finding.impactEstimate),
    provenance: estimateProvenance(finding),
  };
}

function interpretRunShape(appModel: AppModel, catalog: Finding[], thresholds: ThresholdOverrides | undefined): RunShapeData {
  const { wallClockMs, efficiencyPct, unusedCoreTimePct, efficiencyFlag, unusedCoreTimeFlag } = computeRunShape(appModel, thresholds);
  const estimates = getScorecardEstimates(appModel);
  return {
    timing: runTiming(appModel.app, appModel.stages),
    coldStartSeconds: findingsOfType(catalog, 'coldStart')[0]?.value ?? null,
    wallClockMs,
    efficiencyPct,
    unusedCoreTimePct,
    efficiencyFlag,
    unusedCoreTimeFlag,
    unusedCoreTimeUnavailableReason: estimates.wastage.unavailableReason,
  };
}

function interpretEfficiency(appModel: AppModel): EfficiencyData | null {
  if (!appModel.runAggregates) return null;
  return computeEfficiencyModel({
    app: appModel.app,
    stages: appModel.stages,
    executorsAdded: appModel.executors.added,
    executorsRemoved: appModel.executors.removed,
    runAggregates: appModel.runAggregates,
  });
}

function interpretCoverage(appModel: AppModel, allFindings: Finding[]): CoverageData {
  const noFinishedStages = !hasFinishedStage(appModel.stages);
  const writeTargets = extractWriteTargets(appModel.sql ?? new Map(), {
    stages: appModel.stages, skippedLines: appModel.skippedLines, unreadableSqlExecutions: appModel.unreadableSqlExecutions,
  });
  const unfiguredWrites = notRunWriteFigures(writeTargets);
  const { clean, notRun } = partitionChecks(appModel.stages, allFindings, unfiguredWrites ? [unfiguredWrites] : []);
  return { noFinishedStages, clean, notRun, gaps: verdictGaps(allFindings, noFinishedStages) };
}

// The stage dialog's grouping: every finding about the stage (`stagesOfFinding`), ordered by the
// stage's own verdict step, then by worst band.
function interpretStages(
  catalog: Finding[], failedJobStageIds: ReadonlySet<number> | null,
): Record<string, StageFindingsData> {
  const byStage = new Map<number, Finding[]>();
  for (const finding of catalog) {
    for (const stageId of stagesOfFinding(finding)) {
      const list = byStage.get(stageId) ?? [];
      list.push(finding);
      byStage.set(stageId, list);
    }
  }
  const stages: Record<string, StageFindingsData> = {};
  for (const [stageId, findings] of byStage) {
    const [step] = buildNextSteps(findings, failedJobStageIds ? { failedJobStageIds } : {});
    const stepTypes = step ? [step.lead.type, ...step.related.map((f) => f.type)] : [];
    const worstBand = (type: string) => bandRank(worstImpactBand(findings.filter((f) => f.type === type)));
    const otherTypes = [...new Set(findings.map((f) => f.type))]
      .filter((type) => !stepTypes.includes(type))
      .sort((a, b) => worstBand(a) - worstBand(b));
    stages[String(stageId)] = { findingIds: findings.map(idOf), typeOrder: [...stepTypes, ...otherTypes] };
  }
  return stages;
}

const DISPLAY_TYPES: ReadonlySet<string> = new Set(FINDING_DISPLAY_ORDER);

function idOf(finding: Finding): string {
  if (finding.id == null) throw new Error(`A ${finding.type} finding has no id; interpretRun needs the findings analyze() and auditConfig() return.`);
  return finding.id;
}

function interpretIntent(allFindings: Finding[], eligible: Finding[], intent: 'cost' | 'performance'): IntentData {
  const figureOf = (finding: Finding) => intentSavings(finding.impactEstimate, intent)?.value ?? null;
  return {
    figures: Object.fromEntries(allFindings.flatMap((finding) => {
      const figure = figureOf(finding);
      return figure === null ? [] : [[idOf(finding), figure]];
    })),
    rank: rankedByIntent(eligible.filter((finding) => figureOf(finding) !== null), figureOf).map(idOf),
    guards: Object.fromEntries(eligible.flatMap((finding) => {
      const timeCostMs = finding.type === 'rightSizing' ? rightSizingTimeCostMs(finding) : undefined;
      const guards = intentGuards(finding.remediation ?? [], intent, timeCostMs);
      return guards.length > 0 ? [[idOf(finding), guards]] : [];
    })),
  };
}

/** Every conclusion the dashboard shows about a run whose detectors already ran. */
export function interpretRun(
  appModel: AppModel, catalog: Finding[], configFindings: Finding[], thresholds?: ThresholdOverrides,
): RunInterpretation {
  const allFindings = [...catalog, ...configFindings];
  const verdict = buildRunVerdict(appModel, allFindings, thresholds);
  const { outcome } = verdict;
  const failed = outcome.failedJobs > 0;
  // A board row needs a widget to route to, and every display type has one.
  const eligible = allFindings.filter((finding) => isEligible(finding) && DISPLAY_TYPES.has(finding.type));
  const steps: InterpretedStep[] = verdict.shown.map((step) => {
    const quoted = quotesReasonOf(step.lead, outcome) && outcome.reason ? quotedReasonText(outcome.reason) : null;
    return {
      key: step.key,
      leadId: idOf(step.lead),
      stageId: step.stageId,
      relatedTypes: step.related.map((f) => f.type),
      recommendation: quoted?.shown ?? recommendationText(step.lead),
      copyText: stepCopyText(step.lead, quoted?.copied ?? recommendationText(step.lead)),
    };
  });
  return {
    savings: Object.fromEntries(allFindings.map((finding) => [idOf(finding), findingSavings(finding)])),
    verdict: {
      title: verdict.title,
      summary: verdict.summary,
      failed,
      clean: verdict.facts.clean,
      failureReason: outcome.reason,
      steps,
      costSteps: verdict.costLane.map(({ finding, figure }) => ({
        leadId: idOf(finding),
        stageId: singleStageId(finding),
        figure,
      })),
      idleLine: verdict.idle?.text ?? null,
      remaining: verdict.remaining,
      copyText: verdict.copyText,
    },
    coverage: interpretCoverage(appModel, allFindings),
    runShape: interpretRunShape(appModel, catalog, thresholds),
    wallClock: computeWallClock(appModel.app, appModel.stages),
    wastedCoreHours: computeWastedCoreHours(appModel.app, appModel.executors.added, appModel.runAggregates, appModel.executors.removed),
    efficiency: interpretEfficiency(appModel),
    wallClockReliable: checkConcurrentJobGroups(appModel.jobs).wallClockReliable,
    etlPhases: attributeEtlPhases(appModel.stages),
    coreLocality: {
      chart: buildLocalityChart([...appModel.stages.values()], appModel.app),
      ratio: computeCoreLocalityRatio([...appModel.stages.values()], { topN: Infinity }),
    },
    detectors: detectorInfoByType(),
    savingsRank: rankBySavings(allFindings).map(idOf),
    stages: interpretStages(catalog, failed ? outcome.failedJobStageIds : null),
    rollup: { eligibleIds: eligible.map(idOf) },
    configPatch: buildConfigPatch(allFindings),
    intent: { cost: interpretIntent(allFindings, eligible, 'cost'), performance: interpretIntent(allFindings, eligible, 'performance') },
  };
}
