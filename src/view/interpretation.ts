import { formatDuration, rankedRollup, type RankedRollupGroup } from '@sparkforensics/core/view-model';
import type { AnalyzedRun, FindingSavings, Intent, IntentGuard, RunInterpretation } from '@sparkforensics/core/analysis';
import type { AppModel, Finding } from '@sparkforensics/core/types';
import { useStore, useWidgetDensity } from '@/store/store';

// Read-only access to the installed run's interpretation (see store.ts). Views render the
// conclusions it carries; the one thing recomputed here is the Findings board under a filter,
// which answers what the viewer selected (see `boardRollup`).

/** A run's interpretation with the findings its ids point at. */
export interface InterpretationState {
  data: RunInterpretation;
  /** The run's findings, detector findings then configuration findings. */
  findings: Finding[];
  byId: ReadonlyMap<string, Finding>;
}

const interpretationStates = new WeakMap<AnalyzedRun, InterpretationState>();

export function interpretationOf(run: AnalyzedRun): InterpretationState {
  let state = interpretationStates.get(run);
  if (!state) {
    const findings = [...run.catalog, ...run.configFindings];
    const byId = new Map(findings.flatMap((finding): Array<[string, Finding]> => (finding.id == null ? [] : [[finding.id, finding]])));
    state = { data: run.interpretation, findings, byId };
    interpretationStates.set(run, state);
  }
  return state;
}

export function useInterpretation(): InterpretationState | null {
  return useStore((s) => (s.run ? interpretationOf(s.run) : null));
}

/** The finding an interpretation id points at. */
export function findingById(state: InterpretationState, id: string): Finding | undefined {
  return state.byId.get(id);
}

/** A finding's formatted savings from the interpretation, or null for a finding it does not
 * cover (none loaded yet, or a finding from outside the interpreted run). */
export function savingsOf(state: InterpretationState | null, finding: Finding): FindingSavings | null {
  if (!state || finding.id == null) return null;
  return state.data.savings[finding.id] ?? null;
}

export function useFindingSavings(finding: Finding): FindingSavings | null {
  return savingsOf(useInterpretation(), finding);
}

/** Findings ordered by the interpretation's `savingsRank` (stage task time or idle core time, then potential savings), keeping only those in
 * `findings` (e.g. a filtered subset) and only the rankable ones. */
export function rankedBySavings(state: InterpretationState | null, findings: Finding[]): Finding[] {
  if (!state) return [];
  const wanted = new Set(findings);
  return state.data.savingsRank.map((id) => state.byId.get(id)).filter((f): f is Finding => f != null && wanted.has(f));
}

/** The findings the Findings board lists (rollup-eligible, with a widget to route to). */
export function eligibleFindings(state: InterpretationState | null): Finding[] {
  if (!state) return [];
  return state.data.rollup.eligibleIds.map((id) => state.byId.get(id)).filter((f): f is Finding => f != null);
}

/** A Findings-board group with its members resolved, representative first. */
export interface BoardGroup extends Omit<RankedRollupGroup, 'members'> {
  key: string;
  findings: Finding[];
}

function boardGroup({ members, ...group }: RankedRollupGroup): BoardGroup {
  return { ...group, key: `${group.kind}-${group.type}-${group.unit ?? ''}`, findings: members };
}

// Findings without a figure on the intent's axis keep their order, after those that have one.
function byRank<T>(items: readonly T[], position: (item: T) => number): T[] {
  return [...items].sort((a, b) => position(a) - position(b));
}

/** The Findings board over `shown` (the findings the active filter keeps): the run's eligible
 * findings the filter keeps, ranked into fix-first groups. Under an `intent`, the groups, and the
 * members of each, follow the run's ranking for that intent. */
export function boardRollup(
  state: InterpretationState | null,
  shown: Finding[],
  stages: AppModel['stages'],
  intent: Intent | null = null,
): { eligible: Finding[]; groups: BoardGroup[] } {
  if (!state) return { eligible: [], groups: [] };
  const kept = new Set(shown);
  const eligible = eligibleFindings(state).filter((finding) => kept.has(finding));
  const groups = rankedRollup(eligible, stages).map(boardGroup);
  if (!intent) return { eligible, groups };
  const rank = new Map(state.data.intent[intent].rank.map((id, index) => [id, index]));
  const position = (finding: Finding) => rank.get(finding.id ?? '') ?? Infinity;
  const ranked = groups.map((group) => ({ ...group, findings: byRank(group.findings, position) }));
  return { eligible, groups: byRank(ranked, (group) => position(group.findings[0])) };
}

/** The intent in force: the viewer's choice at Advanced, never at Basic (the control is Advanced-only). */
export function useIntent(): Intent | null {
  const intent = useStore((s) => s.intent);
  return useWidgetDensity() === 'advanced' ? intent : null;
}

/** One short sentence for the guards of a row: which properties to leave alone, and what moves if not. */
export function guardSentence(intent: Intent, guards: readonly IntentGuard[]): string {
  const keys = guards.map((guard) => guard.key).join(', ');
  return intent === 'cost' ? `Raising ${keys} raises cost.` : `Lowering ${keys} may lengthen the run.`;
}

/** The largest figure `findings` have on the intent's axis, as a row's trailing text; null when none has one. */
export function intentFigure(state: InterpretationState | null, findings: readonly Finding[], intent: Intent): string | null {
  if (!state) return null;
  const { figures } = state.data.intent[intent];
  const values = findings.flatMap((finding) => figures[finding.id ?? ''] ?? []);
  if (values.length === 0) return null;
  const largest = Math.max(...values);
  const time = largest > 0 ? formatDuration(largest) : '0ms';
  return intent === 'cost' ? `${time} core` : time;
}

/** The trailing figure of a row over `findings`: the verdict's `verdict` text, or under an intent the figure on its axis
 * (an em dash where the estimate has none, so the order below never contradicts the figures). */
export function useRowFigure(findings: readonly Finding[], verdict: string | null): string | null {
  const state = useInterpretation();
  const intent = useIntent();
  return intent ? (intentFigure(state, findings, intent) ?? '—') : verdict;
}

/** The fixes of `findings` that move the other metric the wrong way under `intent`, one per property. */
export function intentGuardsOf(state: InterpretationState | null, intent: Intent | null, findings: readonly Finding[]): IntentGuard[] {
  if (!state || !intent) return [];
  const guards = state.data.intent[intent].guards;
  const byKey = new Map(findings.flatMap((finding) => guards[finding.id ?? ''] ?? []).map((guard) => [guard.key, guard]));
  return [...byKey.values()];
}

/** Step codes for the verdict's next steps (F1 is the first step), so a step can be found
 * again wherever its lead finding or its stage appears on the board (Findings rows, the
 * stage strip, the Stage Summary table). */
export interface StepCodes {
  byFinding: Map<Finding, string>;
  byStage: Map<number, string>;
}

const EMPTY_STEP_CODES: StepCodes = { byFinding: new Map(), byStage: new Map() };
const stepCodesByState = new WeakMap<InterpretationState, StepCodes>();

export function stepCodes(state: InterpretationState | null): StepCodes {
  if (!state) return EMPTY_STEP_CODES;
  let codes = stepCodesByState.get(state);
  if (!codes) {
    const byFinding = new Map<Finding, string>();
    const byStage = new Map<number, string>();
    state.data.verdict.steps.forEach((step, i) => {
      const code = `F${i + 1}`;
      const lead = state.byId.get(step.leadId);
      if (lead) byFinding.set(lead, code);
      // The first step that names a stage owns its code.
      if (step.stageId != null && !byStage.has(step.stageId)) byStage.set(step.stageId, code);
    });
    codes = { byFinding, byStage };
    stepCodesByState.set(state, codes);
  }
  return codes;
}

export function useStepCodes(): StepCodes {
  return stepCodes(useInterpretation());
}
