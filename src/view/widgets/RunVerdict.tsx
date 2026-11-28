import { useState, type ReactNode } from 'react';
import { ArrowRight, CheckIcon, ChevronDownIcon, ChevronUpIcon, CircleCheck, CircleX, CopyIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { copyText } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import type { InterpretedCostStep } from '@sparkforensics/core/analysis';
import type { Finding } from '@sparkforensics/core/types';
import type { StepEvidence, StepLayout } from '@/view/board-layout';
import { landmarkRowKey, VERDICT_LANDMARK } from '@/view/route-keys';
import { useStore, useWidgetDensity } from '@/store/store';
import type { InterpretationState } from '@/view/interpretation';
import { findingName, LANE_LABELS, recommendationParts, findingActionLabel, remediationSurfaces } from '@sparkforensics/core/view-model';
import { useOptionalDocs } from '@/view/DocsContext';
import { TagBadge } from '@/view/ImpactBadge';
import { findingById, savingsOf } from '@/view/interpretation';
import { useStageDetail } from '@/view/StageDetailContext';
import { useCardOpen } from '@/view/InlineEvidence';
import { useLanding, useLine } from '@/view/route-landing';
import { StepCode, useStepCodesShown } from '@/view/StepCode';
import { VerdictStrip } from '@/view/widgets/VerdictStrip';
import { triageTargetFor, type TriageTarget } from '@/view/triage-target';

export interface RunVerdictProps {
  /** The run's interpretation: the verdict describes the whole run, never the
   * current filter, and is rendered as computed (see run-interpretation.ts). */
  interpretation: InterpretationState;
  onRoute: (target: TriageTarget) => void;
  /** Shows the Findings tab, which lists the findings the steps do not. */
  onShowMoreFindings: () => void;
  /** How many findings the Findings tab lists under "More findings". */
  moreFindingsCount?: number;
  /** The verdict's steps, with the evidence each shows in place. */
  steps: readonly StepLayout[];
  /** The card that shows a step's evidence panel in place. */
  renderEvidence?: (evidence: Extract<StepEvidence, { kind: 'panel' }>, finding: Finding) => ReactNode;
}

function CopyTextButton({ text, label, testId }: { text: string; label: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      className="h-7 border-border bg-transparent text-xs"
      data-testid={testId}
      onClick={() => {
        copyText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          // Clipboard access can fail (permissions, embed context); the steps
          // stay selectable, so no error state is needed.
          .catch(() => {});
      }}
    >
      {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      {copied ? 'Copied' : label}
    </Button>
  );
}

/** The verdict step's small bordered actions; the first step's evidence button is the soft primary. */
const STEP_ACTION = 'h-6 border-border bg-transparent px-2 text-xs font-medium dark:bg-transparent';

export function NextStepItem({
  layout,
  interpretation,
  onRoute,
  renderEvidence,
}: {
  layout: StepLayout;
  interpretation: InterpretationState;
  /** Absent where the page has nowhere to route, so a step with no panel offers no control. */
  onRoute?: (target: TriageTarget) => void;
  renderEvidence?: (evidence: Extract<StepEvidence, { kind: 'panel' }>, finding: Finding) => ReactNode;
}) {
  const { step, finding, index, evidence } = layout;
  const { openStage } = useStageDetail();
  const shown = evidence?.kind === 'panel' ? evidence : null;
  const evidenceState = useCardOpen(shown?.cardKey ?? null);
  const bare = evidence?.kind === 'bare' || (!shown && !onRoute);
  const line = useLine(layout.lineKey);
  const evidenceId = `next-step-${index}-evidence`;
  const { measured, fix } = recommendationParts(step.recommendation);
  const savings = savingsOf(interpretation, finding);
  const impact = savings?.figure ?? null;
  const meaning = savings?.meaning ?? null;
  const titleId = `next-step-${index}-title`;
  const advanced = useWidgetDensity() === 'advanced';
  const advancedSurfaces = advanced ? remediationSurfaces(finding.remediation) : [];
  const codeShown = useStepCodesShown();
  const provenance = advanced ? (savings?.provenance ?? null) : null;
  // Same rule every widget uses: only a marker other than high is shown.
  const confidence = advanced && finding.confidence && finding.confidence !== 'high' ? finding.confidence : null;
  return (
    <li className={cn('verdict-step', !codeShown && 'verdict-step--plain')} data-testid="next-step" aria-labelledby={titleId}>
      {/* The step code (F1, F2, ...) also marks this step's Findings row, its
          bar on the stage strip and its Stage Summary row. */}
      <StepCode code={`F${index + 1}`} impactBand={index === 0 ? finding.impactBand : undefined} className="pt-0.5" />
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 [overflow-wrap:anywhere]">
        <TagBadge type={finding.type} impactBand={finding.impactBand} docAnchor={finding.docAnchor} />
        <h3
          {...(bare ? line : {})}
          id={titleId}
          tabIndex={bare ? -1 : undefined}
          className={cn('text-[0.9375rem] font-semibold', bare && 'rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring')}
        >
          {findingActionLabel(finding)}
          {step.stageId != null ? (
            <>
              <span className="font-normal text-muted-foreground"> in </span>
              <button
                type="button"
                className="cursor-pointer rounded-sm font-normal text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={`Open Stage ${step.stageId} details`}
                onClick={() => openStage(step.stageId!)}
              >
                Stage {step.stageId}
              </button>
            </>
          ) : null}
        </h3>
      </div>
      {impact ? (
        <p className="verdict-step__save font-mono text-xs text-muted-foreground tabular-nums">
          <span className="verdict-step__save-label">Potential savings </span>
          <span className="verdict-step__save-figure font-semibold text-foreground">{impact}</span>
          {meaning ? <span className="verdict-step__save-meaning"> {meaning}</span> : null}
        </p>
      ) : <span aria-hidden="true" />}
      <div className="verdict-step__body min-w-0 space-y-para [overflow-wrap:anywhere]">
        {measured ? (
          <p className="text-[0.8125rem] text-muted-foreground">
            <span className="font-semibold text-foreground">What's happening: </span>
            {measured}
          </p>
        ) : null}
        <p className="text-[0.8125rem] text-muted-foreground">
          <span className="font-semibold text-foreground">What to try: </span>
          {fix}
        </p>
        {advancedSurfaces.length > 0 || provenance || confidence ? (
          // Advanced view: where the fix applies, then how far to trust the step's number and the finding.
          <p className="text-xs text-muted-foreground" data-testid="next-step-provenance">
            {advancedSurfaces.length > 0 ? (
              <>
                <span className="font-medium text-foreground">Applies to: </span>
                {advancedSurfaces.join(', ')}
                {provenance || confidence ? ' · ' : ''}
              </>
            ) : null}
            {provenance ? (
              <>
                <span className="font-medium text-foreground">Estimate: </span>
                {provenance}
              </>
            ) : null}
            {confidence ? (
              <span title={typeof finding.validationRequired === 'string' ? finding.validationRequired : undefined}>
                {provenance ? ' ' : ''}
                {`${confidence[0].toUpperCase()}${confidence.slice(1)} confidence: verify before acting.`}
              </span>
            ) : null}
          </p>
        ) : null}
        {step.relatedTypes.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            Also flagged here, likely the same cause: {step.relatedTypes.map(findingName).join(', ')}.
          </p>
        ) : null}
        {bare ? null : <div className="flex flex-wrap items-center gap-1 pt-1">
          <Button
            size="sm"
            variant={index === 0 ? 'soft' : 'outline'}
            className={cn(STEP_ACTION, index === 0 && 'border-transparent bg-accent-soft dark:bg-accent-soft')}
            {...line}
            aria-expanded={shown ? evidenceState.open : undefined}
            aria-controls={shown ? evidenceId : undefined}
            onClick={() => {
              if (shown) {
                evidenceState.toggle();
                return;
              }
              // Every step lead passed the same routeable check, so the target is never null.
              const target = triageTargetFor(finding);
              if (target) onRoute?.(target);
            }}
          >
            {shown && evidenceState.open ? 'Hide evidence' : 'Show evidence'}
            {shown ? (
              evidenceState.open ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />
            ) : (
              <ArrowRight aria-hidden="true" />
            )}
          </Button>
        </div>}
        {shown && evidenceState.open ? <div id={evidenceId} className="pt-2">{renderEvidence?.(shown, finding)}</div> : null}
      </div>
    </li>
  );
}

/** The cost lane: findings ranked by the busy core time their fix removes, beside the
 * wall-clock steps above it. Only a finding with such a figure is listed. */
function CostLane({ interpretation, onRoute }: { interpretation: InterpretationState; onRoute: (target: TriageTarget) => void }) {
  const { openStage } = useStageDetail();
  const rows = interpretation.data.verdict.costSteps
    .map((entry) => ({ entry, finding: findingById(interpretation, entry.leadId) }))
    .filter((row): row is { entry: InterpretedCostStep; finding: Finding } => row.finding != null);
  if (rows.length === 0) return null;
  return (
    <div className="mt-4" data-testid="cost-lane">
      <p className="trace-eyebrow">{LANE_LABELS.cost}</p>
      <ol aria-label="Findings by core time" className="mt-1.5 space-y-1.5">
        {rows.map(({ entry, finding }) => (
          <li key={finding.id ?? entry.leadId} className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[0.8125rem]">
            <TagBadge type={finding.type} impactBand={finding.impactBand} docAnchor={finding.docAnchor} />
            <button
              type="button"
              className="tap-target-comfortable cursor-pointer rounded-sm text-left font-medium underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                if (entry.stageId != null) openStage(entry.stageId);
                else {
                  const target = triageTargetFor(finding);
                  if (target) onRoute(target);
                }
              }}
            >
              {findingActionLabel(finding)}
              {entry.stageId != null ? ` in Stage ${entry.stageId}` : ''}
            </button>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              <span className="font-semibold text-foreground">{entry.figure}</span> of core time
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** How the rest of the report is organized, relative so it works under any
 * published subpath (same rule as `findingGuideUrl`). */
const UNDERSTANDING_FINDINGS_URL = 'docs/user-guide/understanding-findings.html';

/** A collapsed primer on the handful of Spark terms every step leans on
 * (stage, task, executor, shuffle) and on how to read savings and colors.
 * Basic view only: an expert turning Advanced view on does not need it. */
function NewcomerPrimer() {
  const [open, setOpen] = useState(false);
  const docs = useOptionalDocs();
  const exportMode = useStore((s) => s.exportMode);
  return (
    <div className="text-sm">
      <button
        type="button"
        className="tap-target-comfortable inline-flex cursor-pointer items-center gap-1 rounded-sm text-left font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
        aria-controls="newcomer-primer"
        onClick={() => setOpen((value) => !value)}
      >
        New to Spark tuning? How to read this report
        {open ? <ChevronUpIcon aria-hidden="true" className="size-4" /> : <ChevronDownIcon aria-hidden="true" className="size-4" />}
      </button>
      {open ? (
        <div id="newcomer-primer" className="mt-2 max-w-prose space-y-2 rounded-md border border-border bg-muted/40 p-3 text-muted-foreground">
          <p>
            <span className="font-medium text-foreground">Stages and tasks.</span> Spark splits each job into stages. A
            stage runs the same code as many tasks, one per slice (partition) of the data, and it finishes only when its
            slowest task does. Stage numbers match the Spark UI.
          </p>
          <p>
            <span className="font-medium text-foreground">Executors and cores.</span> Tasks run on executors, the
            worker processes of your cluster, one task per core at a time. Idle capacity is how much of those cores ran
            nothing.
          </p>
          <p>
            <span className="font-medium text-foreground">Shuffle.</span> Moving data between stages, for example for a
            join or a group-by. It is often the most expensive part of a job.
          </p>
          <p>
            <span className="font-medium text-foreground">Potential savings and colors.</span> A time figure, such as
            58.6s of run time, estimates how much sooner the run could finish; it is not a guarantee. A resource
            figure in core-hours (core-h) or gigabyte-hours of memory (GB-h) is cluster time a fix would free up: it
            cuts cost, but may not shorten the run. Red (critical), amber (warning) and blue (info) show how
            serious each finding is. When a finding shows a time-savings figure, its color usually follows that figure.
          </p>
          {/* An exported dashboard carries no docs, so it drops the pointer to them. */}
          {!exportMode ? (
            <a
              href={UNDERSTANDING_FINDINGS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block text-primary underline-offset-4 hover:underline"
              onClick={(event) => {
                // Same passthrough as every other in-app docs link: a modified or
                // non-primary click keeps the browser's own new-tab behavior.
                if (!docs || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                docs.openSite(UNDERSTANDING_FINDINGS_URL);
              }}
            >
              What every finding means
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The run's verdict, first thing on the board: one sentence saying where to
 * start, a short summary, and the top places to look as ordered next steps,
 * each with a plain-language explanation, the concrete fix, and a route to its
 * evidence. The full, band-grouped finding list stays in the Findings tab. */
export function RunVerdict({ interpretation, onRoute, onShowMoreFindings, moreFindingsCount = 0, steps, renderEvidence }: RunVerdictProps) {
  const { title, summary, failed, clean, failureReason, copyText, idleLine } = interpretation.data.verdict;
  const density = useWidgetDensity();
  const landing = useLanding([landmarkRowKey(VERDICT_LANDMARK)]);

  return (
    <section
      ref={landing}
      id="run-verdict"
      // Target of the dashboard's "Skip to the verdict" link.
      tabIndex={-1}
      aria-labelledby="run-verdict-title"
      data-testid="run-verdict"
      className={cn(
        'scroll-mt-20 rounded-xl border bg-card px-4 pt-5 pb-4 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-5',
        clean ? 'border-clean/40' : failed ? 'border-critical/40' : 'border-border',
      )}
    >
      <div>
        <p className="trace-eyebrow" aria-hidden="true">Verdict</p>
        <h2
          id="run-verdict-title"
          className={cn('mt-1 flex items-center gap-2 font-heading text-[1.375rem] leading-tight font-semibold sm:text-[1.625rem]', clean && 'text-clean', failed && 'text-critical')}
        >
          {clean ? <CircleCheck aria-hidden="true" className="size-5 shrink-0" /> : null}
          {failed ? <CircleX aria-hidden="true" className="size-5 shrink-0" /> : null}
          {title}
        </h2>
        <p className="mt-1.5 max-w-[72ch] text-sm text-muted-foreground">{summary.join(' ')}</p>
        {idleLine ? <p data-testid="run-idle-line" className="mt-para max-w-[72ch] text-sm text-muted-foreground">{idleLine}</p> : null}
        {failureReason ? (
          <p data-testid="run-failure-reason" className="mt-para max-w-prose text-sm">
            <span className="font-medium">Spark's recorded reason: </span>
            <code className="font-mono text-xs [overflow-wrap:anywhere]">{failureReason}</code>
          </p>
        ) : null}
      </div>
      <VerdictStrip interpretation={interpretation} />
      {density === 'advanced' ? null : <div className="mt-4"><NewcomerPrimer /></div>}
      {steps.length > 0 ? <p className="trace-eyebrow mt-4">{LANE_LABELS.time}</p> : null}
      {steps.length > 0 ? (
        <ol aria-label="Next steps" className="verdict-steps">
          {steps.map((layout) => (
            <NextStepItem
              key={layout.step.key}
              layout={layout}
              interpretation={interpretation}
              onRoute={onRoute}
              renderEvidence={renderEvidence}
            />
          ))}
        </ol>
      ) : null}
      <CostLane interpretation={interpretation} onRoute={onRoute} />
      {steps.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {moreFindingsCount > 0 ? (
            <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onShowMoreFindings}>
              More findings ({moreFindingsCount})
              <ArrowRight aria-hidden="true" />
            </Button>
          ) : (
            <span />
          )}
          <CopyTextButton
            label="Copy next steps"
            testId="copy-plan-button"
            text={copyText ?? ''}
          />
        </div>
      ) : null}
      {density === 'advanced' && steps.length > 1 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {failed
            ? 'Order: failures first, then cluster time, then highest potential savings; impact band breaks ties.'
            : 'Order: cluster time first, then highest potential savings, unestimated last; impact band breaks ties.'}
        </p>
      ) : null}
    </section>
  );
}
