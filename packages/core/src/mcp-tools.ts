import { resolve as resolvePath, join, dirname } from 'node:path';
import { existsSync, statSync, readFileSync, readdirSync, type Stats } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { collectRun } from './cli/collect-run.ts';
import { analyzeRun, runFindings, type AnalyzedRun } from './analyzed-run.ts';
import { resolveFromShs, isShsAttemptsError, DEFAULT_MAX_ARCHIVE_BYTES, DEFAULT_IDLE_TIMEOUT_MS } from './shs-load.ts';
import { mcpError } from './mcp-error.ts';
import { findShsBaseline, redactBaselineSelection, type BaselineSelection } from './baseline-lookup.ts';
import {
  buildEvidenceReport, toFindingsFilter,
  type FindingRow, type RecommendationRow, type CleanCheckEntry, type NotRunCheckEntry, type EvidenceReportJson, type RunOutcomeSummary, type VerdictJson, type VerdictStepRow,
} from './evidence-report.ts';
import { runTiming } from './run-timing.ts';
import { renderComparisonMarkdown, type CompareOptions, type CompareRunsResult } from './run-comparison.ts';
import { comparedFindings, type ComparedRunInput } from './compared-run.ts';
import { buildComparisonOutput, type ComparisonOutput } from './comparison-output.ts';
import { compileNormalizePatterns } from './stage-alignment.ts';
import { compileConfIgnorePatterns } from './comparability.ts';
import { runOutputBlocks, type ReportGenerator } from './run-output.ts';
import type { RunMetrics } from './run-metrics.ts';
import { evaluateBudgets, regressionPairingError, type BudgetsConfig, type BudgetResult } from './cli/budgets.ts';
import { assertStageBudgetMetric, combineRegressionBudgets } from './cli/regression-budgets.ts';
import { findingName, titleCase } from './finding-names.ts';
import { FINDING_TYPES } from './cli/flag-values.ts';
import { docAnchorForType } from './detector-docs.ts';
import { DETECTORS } from './detector-catalog.ts';
import { injectThresholdTables } from './threshold-table.ts';
import type { ThresholdOverrides } from './detectors.ts';
import { tunedDetectors } from './threshold-overrides.ts';
import { tuningDocSlugForAnchor, pageForAnchor } from './docs-config.ts';
import { presentationOf, typeTag } from './finding-presentation.ts';
import type { AppModel, ImpactBand, TunedThresholds } from './types.ts';
import type { RunShape } from './run-shape.ts';
import { detailModel, stageDetail, stageFailedTasks, sqlPlanDetail, type StageDetail, type StageFailedTasks, type SqlPlanDetail } from './run-detail.ts';
import type { ConfigPatchPlatform } from './config-patch-format.ts';
import type { Intent, IntentNote } from './intent.ts';

export type RunSource = { path: string } | { shsBaseUrl: string; appId: string; attemptId?: string };
// RunRef uses a nested `source` key, matching every real call site (resolveOrCreateRun's
// destructuring, both mcp-server-factory.ts sites, and the tests all pass a nested `source`,
// never flattened path/shsBaseUrl).
export type RunRef = { runId?: string; source?: RunSource };
export interface RunSummary extends RunOutcomeSummary {
  runId: string;
  // string | null (not undefined): getRunSummary always sets these via `?? null`, never omits them.
  app: { id: string | null; attemptId: string | null; name: string | null; sparkVersion: string | null };
  stageCount: number; jobCount: number; sqlExecutionCount: number;
  executorCount: { added: number; removed: number };
  durationMs: number | null;
  // Log lines the parser skipped as malformed or invalid; above 0 the totals can be understated.
  skippedLines: number;
  // True only when the log recorded a SparkListenerApplicationEnd (app.endTime != null). A caller
  // checking only durationMs:null couldn't tell an incomplete capture from a zero-length run; this
  // is the explicit signal (mirrors the incompleteRun finding).
  runComplete: boolean;
  // How the run ended: the evidence report's summary.outcome, flattened into this object.
  // Efficiency, unused core time, ETL phases and peak busy cores, as the dashboard shows them.
  runShape: RunShape;
}
// compareRuns returns the shared comparison projection (comparison-output.ts, the CLI's `comparison`
// object), not the full raw shape (no baselineLabel/stageSkew/baseStages/candStages/jobOutcomes).
// `verdict` is the dashboard comparison page's headline.
export interface McpCompareRunsResult extends ComparisonOutput {
  baselineRunId: string;
  candidateRunId: string;
}

/** compareRuns with `autoBaseline` when no baseline fits: the run analyzed alone (diagnoseRun's compact view). */
export interface McpRunAloneResult {
  candidateRunId: string;
  baselineSelection: BaselineSelection;
  run: Omit<DiagnoseRunResult, 'markdown'>;
  markdown?: string;
}

function envInt(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// touch() below does a full Map delete+re-insert per cache hit to maintain LRU order: O(n) per
// touch, fine at this small cap but worth re-checking if the cap is raised significantly.
const CACHE_CAP = envInt('SPARKFORENSICS_MCP_CACHE_CAP', 8);
const CACHE_TTL_MS = envInt('SPARKFORENSICS_MCP_CACHE_TTL_MS', 15 * 60 * 1000);

interface CacheEntry { run: AnalyzedRun; cacheKey: string; lastAccess: number }

const byRunId = new Map<string, CacheEntry>();   // runId -> { run, cacheKey, lastAccess }
const byCacheKey = new Map<string, string>(); // cacheKey -> runId
// Built comparisons, keyed by both runs and every option that changes the output. Each entry follows
// its runs' TTL and eviction (deleteRunEntry), and the map is capped on its own: a comparison holds
// a row per paired stage, and 8 runs allow 56 ordered pairs.
const COMPARISON_CACHE_CAP = 16;
interface ComparisonCacheEntry { baselineRunId: string; candidateRunId: string; built: ReturnType<typeof buildComparisonOutput> }
const comparisonCache = new Map<string, ComparisonCacheEntry>();
// Threshold overrides are one fixed object per server process (or DEFAULT for none): identity keys them.
const thresholdsIds = new WeakMap<object, number>();
let nextThresholdsId = 1;
function thresholdsKey(thresholds: ThresholdOverrides | undefined): number {
  if (!thresholds) return 0;
  let id = thresholdsIds.get(thresholds);
  if (id === undefined) {
    id = nextThresholdsId++;
    thresholdsIds.set(thresholds, id);
  }
  return id;
}

const pendingByCacheKey = new Map<string, Promise<{ runId: string; appModel: AppModel }>>(); // cacheKey -> in-flight Promise<{runId, appModel}>

export function pathCacheKey(path: string): string {
  const resolved = resolvePath(path);
  if (!existsSync(resolved)) throw mcpError('invalid-event-log', `No such file: ${resolved}`);
  const stat = statSync(resolved);
  // A rolling event-log directory grows by appending to its live events_N file, which leaves the
  // directory's own mtime and size alone: the key covers the files inside it.
  if (stat.isDirectory()) return `path:${resolved}:${directoryStatKey(resolved)}`;
  // Size narrows a same-millisecond mtime collision; ctime narrows the case where a copy tool
  // (rsync --preserve-times, tar) restores an identical mtime+size for different content: ctime
  // can't be set by the copying tool, so it still reflects when the file landed on disk.
  return `path:${resolved}:${fileStatKey(stat)}`;
}

function fileStatKey({ mtimeMs, ctimeMs, size }: Stats): string {
  return `${mtimeMs}:${ctimeMs}:${size}`;
}

// The file count, newest mtime and ctime, and total size of the files under a directory (the
// parts of a rolling log, which Spark appends to in place): any part growing, arriving or going
// changes it.
function directoryStatKey(dir: string): string {
  let files = 0, mtimeMs = 0, ctimeMs = 0, size = 0;
  const walk = (path: string, depth: number): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (depth < ROLLING_LOG_DEPTH) walk(child, depth + 1);
        continue;
      }
      const stat = statSync(child);
      files++;
      mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
      ctimeMs = Math.max(ctimeMs, stat.ctimeMs);
      size += stat.size;
    }
  };
  walk(dir, 0);
  return `dir:${files}:${mtimeMs}:${ctimeMs}:${size}`;
}
// A rolling log's parts sit in the directory the path names, or one level down in its
// eventlog_v2_* subdirectory.
const ROLLING_LOG_DEPTH = 1;

function shsCacheKey({ shsBaseUrl, appId, attemptId }: { shsBaseUrl: string; appId: string; attemptId?: string }): string {
  return `shs:${shsBaseUrl}:${appId}:${attemptId ?? ''}`;
}

function touch(runId: string): void {
  const entry = byRunId.get(runId);
  // Defensive only for type-narrowing: every call site touches a runId already confirmed present.
  if (!entry) return;
  byRunId.delete(runId);
  entry.lastAccess = Date.now();
  byRunId.set(runId, entry);
}

function deleteRunEntry(id: string, entry: CacheEntry): void {
  byRunId.delete(id);
  // A comparison outlives neither of its runs: its entry goes with the first one evicted.
  for (const [key, cached] of comparisonCache) {
    if (cached.baselineRunId === id || cached.candidateRunId === id) comparisonCache.delete(key);
  }
  if (byCacheKey.get(entry.cacheKey) === id) byCacheKey.delete(entry.cacheKey);
}

function evictStale(): void {
  const now = Date.now();
  for (const [id, entry] of byRunId) {
    if (now - entry.lastAccess > CACHE_TTL_MS) {
      deleteRunEntry(id, entry);
    }
  }
}

function evictOverflow(): void {
  while (byRunId.size > CACHE_CAP) {
    const oldestId = byRunId.keys().next().value;
    // Defensive only for type-narrowing: the while condition guarantees byRunId is non-empty here.
    if (oldestId === undefined) break;
    const entry = byRunId.get(oldestId);
    if (entry) deleteRunEntry(oldestId, entry);
  }
}

/** How many built comparisons the cache holds: the occupancy the cap and eviction rules bound. */
export function comparisonCacheSize(): number {
  return comparisonCache.size;
}

export function getCachedAppModel(runId: string): AppModel {
  evictStale();
  const entry = byRunId.get(runId);
  if (!entry) throw mcpError('run-not-found', `No cached run for runId ${runId}.`);
  touch(runId);
  return entry.run.appModel;
}

export async function resolveOrCreateRun(
  { source, runId }: RunRef = {},
  { fetchImpl = fetch, maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, thresholds }:
    { fetchImpl?: typeof fetch; maxArchiveBytes?: number; idleTimeoutMs?: number; thresholds?: ThresholdOverrides } = {},
): Promise<{ runId: string; appModel: AppModel }> {
  evictStale();
  if (runId) {
    return { runId, appModel: getCachedAppModel(runId) };
  }
  if (!source) throw mcpError('invalid-argument', 'Provide either source or runId.');

  // `'path' in source`, not `source.path`: RunSource's two variants share no common property, so a
  // plain `.path` access doesn't type-check on the union. Equivalent at runtime for every real caller.
  const cacheKey = 'path' in source ? pathCacheKey(source.path) : shsCacheKey(source);
  const cached = byCacheKey.get(cacheKey);
  if (cached && byRunId.has(cached)) {
    touch(cached);
    return { runId: cached, appModel: byRunId.get(cached)!.run.appModel };
  }

  // Concurrent calls for the same not-yet-cached source must await one shared parse, not each race
  // to insert its own entry: otherwise every racer's insert after the first is orphaned (unreachable
  // via cacheKey, wasting a cache slot until TTL/overflow).
  const pending = pendingByCacheKey.get(cacheKey);
  if (pending) return pending;

  const resolution = (async () => {
    try {
      const { appModel: parsed } = 'path' in source
        ? await collectRun(source.path)
        : await resolveFromShs(source.shsBaseUrl, source.appId, source.attemptId, { fetchImpl, maxArchiveBytes, idleTimeoutMs })
          .catch((e: unknown) => {
            if (isShsAttemptsError(e)) e.message += ' Pass source.attemptId to choose one.';
            throw e;
          });
      // The attempt the caller asked the History Server for, when the log itself does not name one.
      if (!('path' in source) && source.attemptId && parsed.app && !parsed.app.attemptId) parsed.app.attemptId = source.attemptId;
      const run = analyzeRun(parsed, { thresholds });

      const newRunId = randomUUID();
      byRunId.set(newRunId, { run, cacheKey, lastAccess: Date.now() });
      byCacheKey.set(cacheKey, newRunId);
      evictOverflow();
      return { runId: newRunId, appModel: run.appModel };
    } finally {
      pendingByCacheKey.delete(cacheKey);
    }
  })();
  pendingByCacheKey.set(cacheKey, resolution);
  return resolution;
}

/** `compact`: an index, one short row per finding and no clean or not-run check lists. `full`: the
 * report as the CLI writes it. */
export type DiagnoseView = 'compact' | 'full';

/** A finding as `view: 'compact'` lists it: enough to rank it, name it and pair it across reruns.
 * The rest of the row (recommendation, evidence, remediation, estimate) comes from
 * `get_finding_evidence` by `id`. */
export interface CompactFindingRow {
  id: string | null; key: string; type: string; tag: string; name: string;
  impactBand: FindingRow['impactBand']; stageId: number | null; actionLabel: string;
  metric: string | null; value: number | null; valueText?: string;
  impact?: string; impactMeaning?: string | null;
  rankImpactMs: FindingRow['rankImpactMs'];
  intentNote?: IntentNote;
  tunedThresholds?: TunedThresholds;
}

export function compactFindingRow(row: FindingRow): CompactFindingRow {
  return {
    id: row.id, key: row.key, type: row.type, tag: row.tag, name: row.name,
    impactBand: row.impactBand, stageId: row.stageId, actionLabel: row.actionLabel,
    metric: row.metric ?? null, value: row.value ?? null,
    ...(row.valueText !== undefined ? { valueText: row.valueText } : {}),
    ...(row.impact !== undefined ? { impact: row.impact, impactMeaning: row.impactMeaning ?? null } : {}),
    rankImpactMs: row.rankImpactMs,
    // Kept: a guard on a fix is the reason a reader must not apply it blindly.
    ...(row.intentNote !== undefined ? { intentNote: row.intentNote } : {}),
    // Kept: a tuned finding's impact figure is uncalibrated, and a reader must see that on its row.
    ...(row.tunedThresholds !== undefined ? { tunedThresholds: row.tunedThresholds } : {}),
  };
}

/** A verdict step. The full view adds its lead finding's row, which `findings` may not list under
 * `maxFindings` or `minBand` (null for a step whose lead has no id); the compact view names the
 * lead by `leadFindingId` only. */
export type DiagnoseVerdictStep = VerdictStepRow & { leadFinding?: FindingRow | null };

type RunBlocks = ReturnType<typeof runOutputBlocks>;

export type DiagnoseRunResult = {
  runId: string; view: DiagnoseView;
  verdict: Omit<VerdictJson, 'steps'> & { steps: DiagnoseVerdictStep[] };
  findings: Array<FindingRow | CompactFindingRow>;
  /** Findings that match the filters but sit past `maxFindings`. */
  findingsOmitted: number;
  /** Info findings the default hides; pass `minBand: 'info'` to list them. */
  notesHidden: number;
  runComplete: boolean;
  recommendations: RecommendationRow[];
  configPatch: EvidenceReportJson['configPatch'];
  /** Only when the call named an intent: findings and recommendations are ordered by it. */
  intent?: Intent;
  tunedThresholds?: Record<string, TunedThresholds>;
  // Only in the full view.
  cleanChecks?: CleanCheckEntry[]; notRunChecks?: NotRunCheckEntry[];
} & Pick<EvidenceReportJson, 'writeTargets'> & Omit<RunBlocks, 'metrics' | 'effectiveConf'>
  // The compact view leaves out the per-stage rows and effectiveConf unless `include` asks for them.
  & { metrics: Omit<RunMetrics, 'stages'> & Partial<Pick<RunMetrics, 'stages'>>; effectiveConf?: RunBlocks['effectiveConf'] }
  & Partial<Pick<EvidenceReportJson, 'summary' | 'evidenceAvailability' | 'detectors'>> & { markdown?: string };

const withoutStages = ({ stages: _stages, ...totals }: RunMetrics) => totals;

export type DiagnoseInclude = 'summary' | 'evidenceAvailability' | 'detectors' | 'stages' | 'effectiveConf';

// `thresholds` on every analyzing tool below: the server's --thresholds overrides, fixed for the
// process by createMcpServer(). A client can't set them per call; the dashboard never has them.
// `view` defaults to `full` here; the MCP tool defaults it to `compact`.
export function diagnoseRun(runId: string, opts?: {
  redact?: boolean; include?: DiagnoseInclude[]; confKeys?: string[]; markdown?: boolean;
  impactBand?: string[]; type?: string[]; stageId?: number; thresholds?: ThresholdOverrides; generator?: ReportGenerator;
  view?: DiagnoseView; maxFindings?: number; minBand?: ImpactBand; configPatchPlatform?: ConfigPatchPlatform; intent?: Intent;
}): DiagnoseRunResult {
  const appModel = getCachedAppModel(runId);
  const view = opts?.view ?? 'full';
  const findingsFilter = toFindingsFilter(opts?.impactBand, opts?.type, opts?.stageId, opts?.minBand, opts?.maxFindings);
  const { json, markdown, findingsMatched, notesHidden } = buildEvidenceReport(appModel, {
    redact: opts?.redact, markdown: opts?.markdown, findingsFilter, thresholds: opts?.thresholds,
    configPatchPlatform: opts?.configPatchPlatform, intent: opts?.intent,
  });
  const compact = view === 'compact';
  // The full view's lead rows come from the unfiltered report (cached, so this costs no second analysis).
  const allRows = compact ? [] : buildEvidenceReport(appModel, { redact: opts?.redact, markdown: false, thresholds: opts?.thresholds }).json.findings;
  const shape = (row: FindingRow): FindingRow | CompactFindingRow => (compact ? compactFindingRow(row) : row);
  const steps = json.verdict.steps.map((step): DiagnoseVerdictStep => {
    if (compact) return step;
    const lead = step.leadFindingId == null ? undefined : allRows.find((row) => row.id === step.leadFindingId && row.type === step.type);
    return { ...step, leadFinding: lead ?? null };
  });
  const include = opts?.include ?? [];
  const { metrics, effectiveConf, ...blocks } = runOutputBlocks(appModel, {
    redact: opts?.redact, thresholds: opts?.thresholds, generator: opts?.generator, confKeys: opts?.confKeys,
  });
  const tuned = json.summary.tunedThresholds;
  return {
    runId, view, verdict: { ...json.verdict, steps }, findings: json.findings.map(shape), findingsOmitted: findingsMatched - json.findings.length, notesHidden,
    recommendations: json.recommendations,
    configPatch: json.configPatch,
    ...(json.intent ? { intent: json.intent } : {}),
    ...(view === 'full' ? { cleanChecks: json.cleanChecks, notRunChecks: json.notRunChecks } : {}),
    // The CLI report's own blocks, so a run reads the same through either surface.
    writeTargets: json.writeTargets,
    ...blocks,
    metrics: !compact || include.includes('stages') ? metrics : withoutStages(metrics),
    ...(!compact || include.includes('effectiveConf') || opts?.confKeys ? { effectiveConf } : {}),
    runComplete: !runTiming(appModel.app).incomplete,
    // Top level too, so a client that never asks for `summary` still sees the run was tuned.
    ...(tuned ? { tunedThresholds: tuned } : {}),
    ...(include.includes('summary') ? { summary: json.summary } : {}),
    ...(include.includes('evidenceAvailability') ? { evidenceAvailability: json.evidenceAvailability } : {}),
    ...(include.includes('detectors') ? { detectors: json.detectors } : {}),
    ...(opts?.markdown ? { markdown } : {}),
  };
}

/** The few fields `format: 'md'` returns as `structuredContent` next to the Markdown, which carries the rest. */
export function diagnoseHeadline(result: DiagnoseRunResult): {
  runId: string; runComplete: boolean; title: string; findingCount: number; findingsOmitted: number; notesHidden: number; recommendationCount: number;
} {
  return {
    runId: result.runId, runComplete: result.runComplete, title: result.verdict.title,
    findingCount: result.findings.length, findingsOmitted: result.findingsOmitted, notesHidden: result.notesHidden, recommendationCount: result.recommendations.length,
  };
}

const DOCS_CONTENT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'docs-content');

// Both vendored corpora lead with their own heading line; strips the leading '#'/'###' markers, an
// optional `` `TAG`: `` prefix (the detection doc's heading shape), and a trailing `{#anchor}`,
// leaving just the human title. The tuning doc's plain `# Title` heading passes through as no-ops.
function extractDocTitle(markdown: string): string {
  const firstLine = markdown.split('\n', 1)[0] ?? '';
  return firstLine
    .replace(/^#+\s*/, '')
    .replace(/`[A-Z]+`:\s*/, '')
    .replace(/\s*\{#[a-z0-9-]+\}\s*$/, '')
    .trim();
}

export interface FindingDocumentation {
  type: string;
  name: string;
  detectionDoc: { tag: string; title: string; content: string };
  tuningDoc: { anchor: string; title: string; content: string } | null;
}

const MAX_LISTED_VALUES = 15;

/** The "valid types" tail of an unknown-type error: the first types, then how many more exist and
 * the tool that lists them all. */
function validTypesHint(values: readonly string[]): string {
  const shown = values.slice(0, MAX_LISTED_VALUES).join(', ');
  const more = values.length - MAX_LISTED_VALUES;
  return more > 0 ? `${shown}, and ${more} more (call list_detectors for every type)` : shown;
}

// A finding type documents itself; a detector-level type that never appears on a finding
// (broadcastSizing) documents the types its entry emits.
function documentedTypes(type: string): readonly string[] {
  if (presentationOf(type) !== undefined) return [type];
  return DETECTORS.find((entry) => entry.type === type)?.emits ?? [];
}

/** Detection + tuning reference documentation for one finding `type`, independent of any run
 * (documentation is a property of the type: a client fetches it once per type and caches it).
 * A detector-level `type` resolves to the documentation of the finding types its entry emits. */
export function getFindingDocumentation(type: string): FindingDocumentation {
  const types = documentedTypes(type);
  const [docType] = types;
  if (docType === undefined) {
    const detectorTypes = DETECTORS.map((entry) => entry.type).filter((t) => !FINDING_TYPES.includes(t));
    throw mcpError('invalid-type', `Unknown finding type: ${type}. Valid types: ${validTypesHint([...FINDING_TYPES, ...detectorTypes])}.`);
  }

  const tag = typeTag(docType);
  const detectionContent = readFileSync(join(DOCS_CONTENT_DIR, 'detection', `${tag.toLowerCase()}.md`), 'utf8');
  const detectionDoc = { tag, title: extractDocTitle(detectionContent), content: detectionContent };

  const anchor = docAnchorForType(docType);
  const slug = anchor ? tuningDocSlugForAnchor(anchor) : null;
  const tuningPath = slug ? join(DOCS_CONTENT_DIR, 'tuning', `${slug}.md`) : null;
  let tuningDoc: FindingDocumentation['tuningDoc'] = null;
  if (tuningPath && anchor && existsSync(tuningPath)) {
    const tuningContent = injectThresholdTables(readFileSync(tuningPath, 'utf8'));
    tuningDoc = { anchor, title: extractDocTitle(tuningContent), content: tuningContent };
  } else if (anchor && !slug) {
    // A section hosted on a chapter page (e.g. autoscaling churn on cluster-config): return the
    // owning chapter, the same page the web view's docs link opens.
    const entry = findNavEntry(pageForAnchor(anchor.replace(/^#/, '')));
    if (entry) tuningDoc = { anchor, title: entry.title, content: readNavEntryContent(entry) };
  }

  const name = types.map((t) => titleCase(findingName(t))).join(' / ');
  return { type, name, detectionDoc, tuningDoc };
}

const CHAPTERS_NAV_FILE = join(DOCS_CONTENT_DIR, 'chapters', 'nav-index.json');

interface NavEntry { anchor: string; title: string; store: string; slug: string; }

function findNavEntry(page: string): NavEntry | undefined {
  const nav = JSON.parse(readFileSync(CHAPTERS_NAV_FILE, 'utf8')) as NavEntry[];
  return nav.find((e) => e.anchor === page);
}

function readNavEntryContent(entry: NavEntry): string {
  const dir = entry.store === 'tuning' ? 'tuning' : 'chapters';
  return injectThresholdTables(readFileSync(join(DOCS_CONTENT_DIR, dir, `${entry.slug}.md`), 'utf8'));
}

export interface ReferenceDoc { anchor: string; title: string; content: string; }

/** Full tuning-reference markdown for one doc anchor, run-independent. Resolves the anchor to its
 * owning page via pageForAnchor (so '#metric-task-duration' returns the 'metrics' page), looks it up
 * in the generated nav-index, and reads the markdown from the same docs-content store the website
 * renders from. The general-chapter counterpart to getFindingDocumentation (keyed by finding type). */
export function getReferenceDoc(anchor: string): ReferenceDoc {
  const page = pageForAnchor(String(anchor).replace(/^#/, ''));
  const entry = findNavEntry(page);
  if (!entry) {
    const anchors = (JSON.parse(readFileSync(CHAPTERS_NAV_FILE, 'utf8')) as NavEntry[]).map((e) => `#${e.anchor}`);
    throw mcpError('invalid-anchor', `Unknown reference anchor: ${anchor}. Valid anchors: ${anchors.join(', ')}.`);
  }
  return { anchor: page, title: entry.title, content: readNavEntryContent(entry) };
}

export function getFindingEvidence(
  runId: string, findingId: string, opts?: { redact?: boolean; thresholds?: ThresholdOverrides },
): { runId: string; finding: FindingRow } {
  const appModel = getCachedAppModel(runId);
  const { json } = buildEvidenceReport(appModel, { redact: opts?.redact, markdown: false, thresholds: opts?.thresholds });
  const finding = json.findings.find((f) => f.id === findingId);
  if (!finding) throw mcpError('finding-not-found', `No finding ${findingId} on run ${runId}.`);
  return { runId, finding };
}

/** `get_finding_evidence` for a caller whose `runId` may be gone: a cached `runId` is used,
 * otherwise `source` is loaded and, with `appId`, must hold that application (its redacted id under `redact`). */
export async function resolveFindingEvidence(
  { runId, source, appId }: RunRef & { appId?: string }, findingId: string, opts?: { redact?: boolean; thresholds?: ThresholdOverrides; fetchImpl?: typeof fetch },
): Promise<{ runId: string; finding: FindingRow }> {
  if (appId !== undefined && !source) throw mcpError('invalid-argument', 'appId needs the source of the run to analyse.');
  if (runId) {
    evictStale();
    if (byRunId.has(runId) || !source) return getFindingEvidence(runId, findingId, opts);
  }
  if (!source) throw mcpError('invalid-argument', 'Provide runId, or source (with appId).');
  const resolved = await resolveOrCreateRun({ source }, { thresholds: opts?.thresholds, fetchImpl: opts?.fetchImpl });
  const actualAppId = opts?.redact
    ? buildEvidenceReport(resolved.appModel, { redact: true, markdown: false, thresholds: opts.thresholds }).json.summary.app.id ?? null
    : resolved.appModel.app?.id ?? null;
  if (appId !== undefined && actualAppId !== appId) {
    throw mcpError('run-not-found', `The source holds application ${actualAppId ?? '(none)'}, not ${appId}.`);
  }
  return getFindingEvidence(resolved.runId, findingId, opts);
}

/** One stage of a cached run: task quantiles, totals, stragglers, busiest hosts. */
export function getStage(runId: string, stageId: number, opts?: { redact?: boolean; thresholds?: ThresholdOverrides }): { runId: string; stage: StageDetail } {
  const model = detailModel(getCachedAppModel(runId), opts?.redact, opts?.thresholds);
  return { runId, stage: stageDetail(model, stageId) };
}

/** The failed tasks of one stage of a cached run, grouped by cause. */
export function getFailedTasks(runId: string, stageId: number, opts?: { redact?: boolean; thresholds?: ThresholdOverrides }): { runId: string; failures: StageFailedTasks } {
  const model = detailModel(getCachedAppModel(runId), opts?.redact, opts?.thresholds);
  return { runId, failures: stageFailedTasks(model, stageId) };
}

/** One SQL execution's plan of a cached run, as a bounded operator list. */
export function getSqlPlan(runId: string, executionId: number, opts?: { redact?: boolean; thresholds?: ThresholdOverrides; maxNodes?: number }): { runId: string; plan: SqlPlanDetail } {
  const model = detailModel(getCachedAppModel(runId), opts?.redact, opts?.thresholds);
  return { runId, plan: sqlPlanDetail(model, executionId, opts?.maxNodes) };
}

export function getRunSummary(runId: string, opts?: { redact?: boolean; thresholds?: ThresholdOverrides }): RunSummary {
  const appModel = getCachedAppModel(runId);
  const { app, stages, jobs, sql, executors } = appModel;
  const timing = runTiming(app, stages);
  // The failure reason needs the stageFailed findings, so this reads the (cached) evidence report.
  // With redact, the app identity comes from that same redacted report, so a host token in the app
  // name and in Spark's failure reason get the same pseudonym.
  const { summary } = buildEvidenceReport(appModel, { redact: opts?.redact, markdown: false, thresholds: opts?.thresholds }).json;
  const { outcome } = summary;
  const rawApp = { id: app?.id ?? null, name: app?.name ?? null, sparkVersion: app?.sparkVersion ?? null };
  const redactedApp = opts?.redact
    ? { id: summary.app.id ?? null, name: summary.app.name ?? null, sparkVersion: summary.app.sparkVersion ?? null }
    : rawApp;
  return {
    runId,
    // Only cluster-mode runs have an attempt id; it is not an identifier, so redaction keeps it.
    app: { ...redactedApp, attemptId: app?.attemptId ?? null },
    stageCount: stages.size,
    jobCount: jobs.size,
    sqlExecutionCount: sql.size,
    executorCount: { added: executors.added.length, removed: executors.removed.length },
    durationMs: timing.durationMs,
    skippedLines: summary.skippedLines,
    runComplete: !timing.incomplete,
    ...outcome,
    runShape: summary.runShape,
  };
}

// Shared by compareRuns and evaluateBudgetsForRun: both need a resolved run's finding catalog
// (same analyze() call shape) first.
async function resolveAndAnalyze(
  ref: RunRef, thresholds: ThresholdOverrides | undefined, fetchImpl?: typeof fetch,
): Promise<{ runId: string; run: ComparedRunInput }> {
  const { runId, appModel } = await resolveOrCreateRun(ref, { thresholds, fetchImpl });
  const { catalog, config } = runFindings(appModel, thresholds);
  return { runId, run: { appModel, catalog, configFindings: config } };
}

interface CompareRunsOptions {
  redact?: boolean; markdown?: boolean; thresholds?: ThresholdOverrides; normalizePath?: readonly string[];
  ignoreConf?: readonly string[]; noiseBand?: number; caveatThresholds?: CompareOptions['caveatThresholds']; generator?: ReportGenerator;
  /** `stagePairs`: add the per-pair rows, which the default view leaves out. */ include?: Array<'stagePairs'>;
  /** Find `a` on the History Server of the History Server run `b`, see `findShsBaseline`. */ autoBaseline?: boolean;
  /** The `fetch` for History Server requests. */ fetchImpl?: typeof fetch;
}
export type CompareRunsOutput = McpCompareRunsResult & { markdown?: string; tunedThresholds?: Record<string, TunedThresholds>; baselineSelection?: BaselineSelection };

export function compareRuns(a: RunRef, b: RunRef, opts?: CompareRunsOptions & { autoBaseline?: false }): Promise<CompareRunsOutput>;
export function compareRuns(a: RunRef, b: RunRef, opts?: CompareRunsOptions): Promise<CompareRunsOutput | McpRunAloneResult>;
export async function compareRuns(a: RunRef, b: RunRef, opts?: CompareRunsOptions): Promise<CompareRunsOutput | McpRunAloneResult> {
  let baselineSelection: BaselineSelection | undefined;
  if (opts?.autoBaseline) {
    if (a.runId || a.source) throw mcpError('invalid-argument', 'autoBaseline finds the baseline: leave out sourceA and baselineRunId.');
    if (!b.source || 'path' in b.source) {
      throw mcpError('invalid-argument', 'autoBaseline needs sourceB to name a run on a History Server (shsBaseUrl and appId).');
    }
    const found = await findShsBaseline(b.source, { fetchImpl: opts.fetchImpl });
    baselineSelection = opts.redact ? redactBaselineSelection(found) : found;
    if (!found.baseline) return analyzeAlone(b, baselineSelection, opts);
    a = { source: found.baseline };
  }
  // Before any log is read: a bad pattern refuses the call, as the CLI's usage error does.
  try {
    compileNormalizePatterns(opts?.normalizePath);
  } catch (e) {
    throw mcpError('invalid-argument', `normalizePath: ${(e as Error).message}`);
  }
  try {
    compileConfIgnorePatterns(opts?.ignoreConf);
  } catch (e) {
    throw mcpError('invalid-argument', `ignoreConf: ${(e as Error).message}`);
  }
  const [
    { runId: baselineRunId, run: runA },
    { runId: candidateRunId, run: runB },
  ] = await Promise.all([resolveAndAnalyze(a, opts?.thresholds, opts?.fetchImpl), resolveAndAnalyze(b, opts?.thresholds, opts?.fetchImpl)]);

  // Comparison reads findings and metrics from `catalog` and appModel.stages/sql, both fully populated,
  // and no per-task data, so it produces the same output as the dashboard.
  const view = opts?.include?.includes('stagePairs') ? 'full' : 'summary';
  const cacheKey = JSON.stringify([baselineRunId, candidateRunId, thresholdsKey(opts?.thresholds), !!opts?.redact, view, opts?.normalizePath ?? [], opts?.ignoreConf ?? [], opts?.noiseBand ?? null, opts?.caveatThresholds ?? null, opts?.generator ?? null]);
  let built = comparisonCache.get(cacheKey)?.built;
  if (built) {
    // Re-insert so the oldest entry is the least recently used.
    comparisonCache.delete(cacheKey);
    comparisonCache.set(cacheKey, { baselineRunId, candidateRunId, built });
  } else {
    built = buildComparisonOutput(
      { label: baselineRunId, ...runA },
      { label: candidateRunId, ...runB },
      { redact: opts?.redact, normalizePath: opts?.normalizePath, ignoreConf: opts?.ignoreConf, noiseBand: opts?.noiseBand, caveatThresholds: opts?.caveatThresholds, view, generator: opts?.generator },
    );
    // Either run can be evicted while the other one is still being read or parsed (the awaits
    // above): an entry for a run that is gone would outlive its eviction, so it is only kept
    // while both are cached.
    if (byRunId.has(baselineRunId) && byRunId.has(candidateRunId)) {
      comparisonCache.set(cacheKey, { baselineRunId, candidateRunId, built });
      while (comparisonCache.size > COMPARISON_CACHE_CAP) comparisonCache.delete(comparisonCache.keys().next().value!);
    }
  }
  const { comparison } = built;
  // A copy, so a caller that changes the result cannot change what the next caller is served.
  const output = structuredClone(built.output);

  return {
    baselineRunId,
    candidateRunId,
    ...output,
    ...(baselineSelection ? { baselineSelection } : {}),
    ...tunedField(opts?.thresholds),
    ...(opts?.markdown ? { markdown: withSelectionReason(baselineSelection, renderComparisonMarkdown(comparison, output.verdict, tunedDetectors(opts?.thresholds))) } : {}),
  };
}

async function analyzeAlone(
  ref: RunRef, baselineSelection: BaselineSelection,
  opts: { redact?: boolean; markdown?: boolean; thresholds?: ThresholdOverrides; generator?: ReportGenerator; fetchImpl?: typeof fetch },
): Promise<McpRunAloneResult> {
  const { runId } = await resolveOrCreateRun(ref, { thresholds: opts.thresholds, fetchImpl: opts.fetchImpl });
  const { markdown, ...run } = diagnoseRun(runId, {
    redact: opts.redact, markdown: opts.markdown, thresholds: opts.thresholds, generator: opts.generator, view: 'compact',
  });
  return {
    candidateRunId: runId, baselineSelection, run,
    ...(markdown !== undefined ? { markdown: withSelectionReason(baselineSelection, markdown) } : {}),
  };
}

function withSelectionReason(baselineSelection: BaselineSelection | undefined, markdown: string): string {
  return baselineSelection ? `${baselineSelection.reason}\n\n${markdown}` : markdown;
}

// Both runs of a comparison use the same overrides, so a tuned delta compares like with like.
function tunedField(thresholds: ThresholdOverrides | undefined): { tunedThresholds?: Record<string, TunedThresholds> } {
  const tuned = tunedDetectors(thresholds);
  return tuned ? { tunedThresholds: tuned } : {};
}

export async function evaluateBudgetsForRun(
  primary: RunRef,
  budgets: BudgetsConfig,
  secondary?: RunRef,
  opts?: { thresholds?: ThresholdOverrides; fetchImpl?: typeof fetch },
): Promise<{
  /** Present with two runs: the regression baseline. */
  baselineRunId?: string;
  /** The run the budgets were evaluated on. */
  candidateRunId: string;
  results: BudgetResult[]; violated: boolean; inconclusive: boolean;
  tunedThresholds?: Record<string, TunedThresholds>;
}> {
  const pairingError = regressionPairingError(budgets);
  if (pairingError) throw mcpError('invalid-argument', pairingError);
  // The CLI's rule: a metric is budgeted once across the single pair and the list.
  try {
    const pair = budgets.maxRegressionPct === undefined ? [] : [{ metric: budgets.regressionMetric ?? 'wallClock', maxPct: budgets.maxRegressionPct }];
    combineRegressionBudgets([
      ...pair.map((budget) => ({ origin: 'maxRegressionPct/regressionMetric', budget })),
      ...(budgets.regressionBudgets ?? []).map((budget) => ({ origin: 'regressionBudgets', budget })),
    ]);
  } catch (e) {
    throw mcpError('invalid-argument', (e as Error).message);
  }
  if (budgets.stageQualities !== undefined && budgets.stageRegressionBudgets === undefined) {
    throw mcpError('invalid-argument', 'stageQualities requires stageRegressionBudgets.');
  }
  try {
    for (const { metric } of budgets.stageRegressionBudgets ?? []) assertStageBudgetMetric(metric, 'stageRegressionBudgets');
    combineRegressionBudgets((budgets.stageRegressionBudgets ?? []).map((budget) => ({ origin: 'stageRegressionBudgets', budget })));
  } catch (e) {
    throw mcpError('invalid-argument', (e as Error).message);
  }
  const [first, second] = await Promise.all([
    resolveAndAnalyze(primary, opts?.thresholds, opts?.fetchImpl),
    secondary ? resolveAndAnalyze(secondary, opts?.thresholds, opts?.fetchImpl) : Promise.resolve(undefined),
  ]);

  // Same roles as the CLI's positional run + --baseline: with a second run, `primary` is the
  // baseline and `secondary` the candidate, and absolute budgets plus the run-complete check
  // apply to the candidate.
  const candidate = second ?? first;
  const baseline = second ? first : undefined;
  // Not redacted: no budget reads the stage text redaction rewrites (the parity suite checks it).
  const comparison: CompareRunsResult | undefined = baseline
    ? buildComparisonOutput({ label: baseline.runId, ...baseline.run }, { label: candidate.runId, ...candidate.run }).comparison
    : undefined;

  const { results, violated, inconclusive } = evaluateBudgets({
    appModel: candidate.run.appModel, catalog: comparedFindings(candidate.run), budgets, comparison, thresholds: opts?.thresholds,
  });

  return {
    ...(baseline ? { baselineRunId: baseline.runId } : {}),
    candidateRunId: candidate.runId,
    results, violated, inconclusive,
    ...tunedField(opts?.thresholds),
  };
}
