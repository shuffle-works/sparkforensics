// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { store } from '@/store/store';
import { emptyAppModel } from '@sparkforensics/core/export';
import { StageDetailProvider } from '@/view/StageDetailContext';
import type { AppModel, Finding, FindingType, ImpactBand } from '@sparkforensics/core/types';
import { installInterpretation } from './_shared/interpretation';
import { testFinding } from './_shared/finding';
import { TestRunVerdict } from './_shared/board';

function timed<T extends FindingType>(type: T, stageId: number, highMs: number, impactBand: ImpactBand = 'critical'): Finding {
  return {
    type,
    impactBand,
    stageId,
    recommendation: `Fix ${type} in Stage ${stageId}.`,
    impactEstimate: { basis: 'serial', wallClock: { low: highMs, high: highMs }, estimateMethod: 'modeled' },
  } as unknown as Finding;
}

function appModel(): AppModel {
  return {
    ...emptyAppModel(),
    app: { startTime: 0, endTime: 20_000 },
    stages: new Map([[7, { id: 7, submittedAt: 0, completedAt: 15_000 }]]),
  } as AppModel;
}

// One executor core held for the whole 20s run: `busyCoreMs` of its 20 000 core-ms ran tasks.
function idleModel(busyCoreMs: number): AppModel {
  return {
    ...appModel(),
    executors: { added: [{ kind: 'added', executorId: '1', timestamp: 0, host: 'host-1', totalCores: 1, resourceProfileId: null }], removed: [] },
    runAggregates: { busyCoreMs, perStage: { 7: { totalTaskDurationSum: busyCoreMs, taskCount: 1 } } },
  } as unknown as AppModel;
}

// The verdict renders the run's interpretation, computed as the live app computes it.
function renderVerdict(catalog: Finding[], onRoute = vi.fn(), model: AppModel = appModel(), moreFindingsCount?: number) {
  render(
    <StageDetailProvider>
      <TestRunVerdict appModel={model} catalog={catalog} interpretation={installInterpretation(catalog, model)} onRoute={onRoute} moreFindingsCount={moreFindingsCount} />
    </StageDetailProvider>,
  );
  return onRoute;
}

afterEach(() => {
  // @ts-expect-error -- restore jsdom's default (no Clipboard API) between tests
  delete navigator.clipboard;
});

function coreTimed(type: FindingType, stageId: number, coreMs: number): Finding {
  return {
    type,
    impactBand: 'info',
    stageId,
    recommendation: `Fix ${type} in Stage ${stageId}.`,
    impactEstimate: {
      basis: 'resourceOnly', wallClock: null, estimateMethod: 'measured',
      rawWaste: { value: coreMs, unit: 'coreMs' }, coreTimeMs: { low: coreMs, high: coreMs },
    },
  } as unknown as Finding;
}

describe('RunVerdict', () => {
  it('lists measured core time as its own lane beside the wall-clock steps', () => {
    renderVerdict([timed('skew', 7, 2_400), coreTimed('gc', 3, 7_200_000)]);

    expect(screen.getByText('By cluster time (task-hours)')).toBeInTheDocument();
    const lane = screen.getByTestId('cost-lane');
    expect(lane).toHaveTextContent('By core time');
    expect(lane).toHaveTextContent('2.0 core-h of core time');
    // The lane lists only findings with a core-time figure.
    expect(within(lane).getAllByRole('listitem')).toHaveLength(1);
  });

  it('leads with the stage to start in, what it could save, and why grouped findings do not add up', () => {
    renderVerdict([timed('skew', 7, 2_400), timed('straggler', 7, 2_300), timed('spill', 3, 1_000, 'warning')]);

    expect(screen.getByRole('heading', { level: 2, name: 'Start with Stage 7' })).toBeInTheDocument();
    const verdict = screen.getByTestId('run-verdict');
    expect(verdict).toHaveTextContent('3 findings in 2 places.');
    expect(verdict).toHaveTextContent('Step 1 could save up to 2.4s of this 20.0s run.');
    expect(verdict).toHaveTextContent('Findings on one stage are grouped, and their savings overlap.');

    const steps = within(screen.getByRole('list', { name: 'Next steps' })).getAllByTestId('next-step');
    expect(steps).toHaveLength(2);
    // A recommendation with no measurement shows no tag definition, only what to try.
    expect(steps[0]).not.toHaveTextContent("What's happening");
    expect(steps[0]).toHaveTextContent('What to try: Fix skew in Stage 7.');
    expect(steps[0]).toHaveTextContent('Also flagged here, likely the same cause: straggling task.');
  });

  it('shows the finding\'s measurement under What\'s happening and its fix under What to try', () => {
    renderVerdict([{ ...timed('skew', 7, 2_400), recommendation: 'Task duration ratio (P95/median) is 29.8×: salt the key.' }]);
    const step = screen.getByTestId('next-step');
    expect(step).toHaveTextContent("What's happening: Task duration ratio (P95/median) is 29.8×What to try: salt the key.");
  });

  it('lists the surfaces the finding\'s fix touches in the Advanced view, and nothing in Basic or when it names no change', () => {
    const withFix = {
      ...timed('skew', 7, 2_400),
      remediation: [
        { kind: 'code', surface: 'code', hint: 'salt the key' },
        { kind: 'conf', surface: 'infra', key: 'spark.executor.memory', direction: 'increase', suggested: null },
      ],
    } as unknown as Finding;
    renderVerdict([withFix]);
    expect(screen.getByTestId('next-step')).not.toHaveTextContent('Applies to');
    cleanup();
    store.getState().setWidgetDensity('advanced');
    renderVerdict([withFix]);
    expect(screen.getByTestId('next-step-provenance')).toHaveTextContent('Applies to: infra, code');
    cleanup();
    renderVerdict([timed('skew', 7, 2_400)]);
    expect(screen.getByTestId('next-step')).not.toHaveTextContent('Applies to');
    store.getState().setWidgetDensity('basic');
  });

  it('routes a step to its evidence and opens the stage from its own control', async () => {
    const user = userEvent.setup();
    const skew = timed('skew', 7, 2_400);
    const onRoute = renderVerdict([skew]);

    await user.click(screen.getByRole('button', { name: /show evidence/i }));
    expect(onRoute).toHaveBeenCalledTimes(1);
    expect(onRoute.mock.calls[0][0]).toMatchObject({ finding: skew, widgetId: 'skew' });

    await user.click(screen.getByRole('button', { name: 'Stage 7' }));
    expect(onRoute).toHaveBeenCalledTimes(1);
  });

  it('lists at most three places and points to the findings the Findings tab lists', () => {
    renderVerdict([1, 2, 3, 4, 5].map((stageId) => timed('spill', stageId, stageId * 100, 'warning')), vi.fn(), appModel(), 2);
    expect(screen.getAllByTestId('next-step')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'More findings (2)' })).toBeInTheDocument();
  });

  it('copies the next steps and confirms it', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderVerdict([timed('spill', 4, 12_000)]);

    const copyButton = screen.getByRole('button', { name: 'Copy next steps' });
    await user.click(copyButton);
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('1. Reduce spill in Stage 4: Fix spill in Stage 4. Potential savings: 12.0s of run time'));
    expect(copyButton).toHaveTextContent('Copied');
    await waitFor(() => expect(copyButton).toHaveTextContent('Copy'), { timeout: 3000 });
  });

  it('never moves idle capacity ahead of a smaller time-based fix, and still states the idle share', () => {
    const idleCores: Finding = testFinding({
      type: 'memoryUtilization', variant: 'idleCores', stageId: null, impactBand: 'warning', value: 92,
      recommendation: '92% of available core-time ran no task: reduce cluster size or enable dynamic allocation.',
    });
    renderVerdict([timed('skew', 7, 64), idleCores], vi.fn(), idleModel(1_600));
    expect(screen.getByRole('heading', { level: 2, name: 'Start with Stage 7' })).toBeInTheDocument();
    expect(screen.getByTestId('run-verdict')).toHaveTextContent('92% of the executor capacity sat idle');

    cleanup();
    renderVerdict([idleCores], vi.fn(), idleModel(1_600));
    expect(screen.getByRole('heading', { level: 2, name: 'Start with cluster size: 92% of executor capacity sat idle' }))
      .toBeInTheDocument();
    // The title gives the idle share and step 1 the fix, so the summary adds no idle sentence.
    expect(screen.getByTestId('run-verdict')).not.toHaveTextContent('free the idle cores');
  });

  it('states a non-leading idle-capacity step as idle executor capacity', () => {
    renderVerdict([timed('skew', 7, 2_400), testFinding({
      type: 'memoryUtilization', variant: 'idleCores', stageId: null, impactBand: 'warning', value: 50,
      recommendation: '50% of available core-time ran no task: reduce cluster size or enable dynamic allocation.',
    })], vi.fn(), idleModel(10_000));
    expect(screen.getByRole('heading', { level: 2, name: 'Start with Stage 7' })).toBeInTheDocument();
    const verdict = screen.getByTestId('run-verdict');
    expect(verdict).toHaveTextContent('50% of the executor capacity sat idle, so the cluster may be larger than this job needs.');
    expect(verdict).not.toHaveTextContent('went unused');
  });

  it('states the Scorecard figure as unused core time when no idle-capacity step exists', () => {
    const model = {
      ...appModel(),
      app: { startTime: 0, endTime: 20_000, resources: { executor: { cores: 2 } } },
      executors: { added: [{ kind: 'added', executorId: '1', timestamp: 0, host: 'host-1', totalCores: 2, resourceProfileId: null }], removed: [] },
      runAggregates: { busyCoreMs: 10, perStage: { 7: { totalTaskDurationSum: 10, taskCount: 1 } } },
    } as unknown as AppModel;
    renderVerdict([timed('skew', 7, 2_400)], vi.fn(), model);
    const verdict = screen.getByTestId('run-verdict');
    expect(verdict).toHaveTextContent(/\d+% of the run's core time went unused, so the cluster may be larger than this job needs\./);
    expect(verdict).not.toHaveTextContent('sat idle');
  });

  it('keeps the action label\'s own casing after "Start here:", lowering only its first letter', () => {
    renderVerdict([{
      type: 'configAudit', stageId: null, impactBand: 'warning', property: 'spark.serializer',
      recommendation: 'Set spark.serializer to KryoSerializer.',
    } as Finding]);
    expect(screen.getByRole('heading', { level: 2, name: 'Start here: switch to Kryo' })).toBeInTheDocument();
  });

  it('titles a heap-sizing lead by its own fix, not by cluster size', () => {
    renderVerdict([testFinding({
      type: 'memoryUtilization', variant: 'memoryBand', rule: 'heapOverProvisioned', stageId: null, impactBand: 'warning',
      recommendation: 'Executors peaked at 20% of allocated heap: reduce spark.executor.memory.',
    })]);
    expect(screen.getByRole('heading', { level: 2 })).not.toHaveTextContent(/cluster size/i);
    expect(screen.getByTestId('run-verdict')).not.toHaveTextContent('idle cores');
  });

  it('never calls an incomplete run clean, and says what the figures cover', () => {
    const incompleteRun: Finding = testFinding({ type: 'incompleteRun', stageId: null, impactBand: 'warning', valueText: 'missing', recommendation: 'No ApplicationEnd.' });
    const model = { ...appModel(), app: { startTime: 0 } } as AppModel;
    renderVerdict([incompleteRun], vi.fn(), model);

    expect(screen.getByRole('heading', { level: 2, name: 'This log looks incomplete, so results cover only part of the run' }))
      .toBeInTheDocument();
    const verdict = screen.getByTestId('run-verdict');
    expect(verdict).not.toHaveTextContent('Every check passed');
    expect(verdict).toHaveTextContent('cover only the part of the run it captured');
    // No clean-run check icon in the title.
    expect(screen.getByRole('heading', { level: 2 }).querySelector('svg')).toBeNull();
  });

  it('flags an incomplete run alongside its next steps', () => {
    const incompleteRun: Finding = testFinding({ type: 'incompleteRun', stageId: null, impactBand: 'warning', valueText: 'missing', recommendation: 'No ApplicationEnd.' });
    const cutShort = { ...appModel(), app: { startTime: 0 } } as AppModel;
    renderVerdict([timed('skew', 7, 2_400), incompleteRun], vi.fn(), cutShort);
    expect(screen.getByRole('heading', { level: 2, name: 'Start with Stage 7' })).toBeInTheDocument();
    expect(screen.getByTestId('run-verdict')).toHaveTextContent('cover only the part of the run it captured');
  });

  it('does not call a run clean when only evidence caveats were found', () => {
    renderVerdict([{
      type: 'cacheUtilization', variant: 'storageUnobserved', stageId: null, impactBand: 'info', dataUnavailable: true,
      recommendation: 'Enable block updates.',
    }]);
    expect(screen.getByRole('heading', { level: 2, name: 'Nothing to fix, but some checks could not run on this log' }))
      .toBeInTheDocument();
    expect(screen.getByTestId('run-verdict')).not.toHaveTextContent('Every check passed');
  });

  it('says a clean run is clean', () => {
    renderVerdict([]);
    expect(screen.getByRole('heading', { level: 2, name: 'No findings to fix right now.' })).toBeInTheDocument();
    expect(screen.getByTestId('run-verdict')).toHaveTextContent('Every check passed for this run.');
    expect(screen.queryByRole('list', { name: 'Next steps' })).not.toBeInTheDocument();
  });

  it('offers a collapsed newcomer primer in Basic view only', async () => {
    const user = userEvent.setup();
    renderVerdict([timed('skew', 7, 2_400)]);
    const toggle = screen.getByRole('button', { name: /new to spark tuning\? how to read this report/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(screen.getByText(/Spark splits each job into stages/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'What every finding means' }))
      .toHaveAttribute('href', 'docs/user-guide/understanding-findings.html');
  });

  it('drops the newcomer primer in Advanced view', () => {
    store.getState().setWidgetDensity('advanced');
    try {
      renderVerdict([timed('skew', 7, 2_400)]);
      expect(screen.queryByRole('button', { name: /new to spark tuning/i })).not.toBeInTheDocument();
    } finally {
      store.getState().setWidgetDensity('basic');
    }
  });
});

describe('RunVerdict on a failed run', () => {
  type JobRow = { id: number; stageIds: number[]; result: string | null; succeeded: boolean | null; exception: unknown };
  function withJobs(jobs: JobRow[]): AppModel {
    const model = appModel();
    return {
      ...model,
      jobs: new Map(jobs.map((job) => [job.id, { submissionTime: 0, sqlExecutionId: null, completionTime: 1, ...job }])),
    } as AppModel;
  }
  const failedJob = (id: number, stageIds: number[], exception: unknown = null): JobRow => ({
    id, stageIds, result: 'JobFailed', succeeded: false, exception,
  });
  const okJob = (id: number): JobRow => ({ id, stageIds: [], result: 'JobSucceeded', succeeded: true, exception: null });
  const stageFailed = (stageId: number, reason: string): Finding => testFinding({
    type: 'stageFailed', stageId, impactBand: 'critical', metric: 'stageFailureReason', valueText: reason,
    variant: 'stageFailure', numTasks: 1, memoryBytesSpilled: 0, failedTaskDetails: [],
    recommendation: 'This stage attempt failed outright.',
  });

  it('says the run failed, quotes Spark\'s reason for the failed job\'s stage, and puts the failure ahead of bigger savings', () => {
    renderVerdict(
      [timed('skew', 7, 9_000), stageFailed(4, 'Unrelated retry'), stageFailed(13, 'Fetch failed: executor lost\n\tat Frame.run')],
      vi.fn(),
      withJobs([failedJob(1, [13])]),
    );

    expect(screen.getByRole('heading', { level: 2, name: 'This run failed: its job did not finish' })).toBeInTheDocument();
    expect(screen.getByTestId('run-failure-reason')).toHaveTextContent("Spark's recorded reason: Fetch failed: executor lost");
    expect(screen.getByTestId('run-failure-reason')).not.toHaveTextContent('Frame.run');
    const verdict = screen.getByTestId('run-verdict');
    expect(verdict).toHaveTextContent('Fix the failure before tuning: the other findings cover only the work that ran.');
    expect(verdict).not.toHaveTextContent('Step 1 could save');
    const steps = within(screen.getByRole('list', { name: 'Next steps' })).getAllByTestId('next-step');
    expect(steps[0]).toHaveTextContent('Inspect stage failure in Stage 13');
  });

  it('points the failure step at the quoted reason instead of the driver log, in the step and its copied text', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const failure = { ...stageFailed(13, 'Fetch failed: executor lost'), recommendation: 'Inspect the driver log for the failure reason.' };
    renderVerdict([failure], vi.fn(), withJobs([failedJob(1, [13])]));

    const step = within(screen.getByRole('list', { name: 'Next steps' })).getAllByTestId('next-step')[0];
    const pointer = "Spark's recorded reason is quoted above. Open the driver log only if you need the full stack trace.";
    expect(step).toHaveTextContent(`What to try: ${pointer}`);
    expect(step).not.toHaveTextContent('Inspect the driver log for the failure reason.');
    await user.click(screen.getByRole('button', { name: 'Copy next steps' }));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("Inspect stage failure in Stage 13: Spark's recorded reason: Fetch failed: executor lost. Open the driver log only if you need the full stack trace."),
    );
  });

  it('points only the step whose reason is quoted at it; another failed stage keeps its own advice', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const advice = 'Inspect the driver log for the failure reason.';
    renderVerdict(
      [
        { ...stageFailed(3, 'FetchFailed: shuffle lost'), recommendation: advice },
        { ...stageFailed(9, 'Task not serializable'), recommendation: advice },
      ],
      vi.fn(),
      withJobs([failedJob(1, [3]), failedJob(2, [9])]),
    );

    expect(screen.getByTestId('run-failure-reason')).toHaveTextContent('FetchFailed: shuffle lost');
    const steps = within(screen.getByRole('list', { name: 'Next steps' })).getAllByTestId('next-step');
    const stage3 = steps.find((step) => step.textContent?.includes('in Stage 3'))!;
    const stage9 = steps.find((step) => step.textContent?.includes('in Stage 9'))!;
    expect(stage3).toHaveTextContent("What to try: Spark's recorded reason is quoted above.");
    expect(stage9).toHaveTextContent(`What to try: ${advice}`);
    expect(stage9).not.toHaveTextContent('quoted above');
    await user.click(screen.getByRole('button', { name: 'Copy next steps' }));
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).toContain(`Inspect stage failure in Stage 9: ${advice}`);
    expect(copied).not.toContain(`Stage 3: ${advice}`);
  });

  it('points the job-failure step at the quoted reason only when exactly one job failed', () => {
    const jobFailures: Finding = testFinding({
      type: 'jobFailureRate', stageId: null, impactBand: 'critical', recommendation: 'Inspect the driver log for the failure reason.',
      failedJobs: 1, totalJobs: 2, failedTasks: 0, totalTasks: 0, avgJobDurationMs: 0, taskFailureRate: 0,
    });
    const quotedModel = withJobs([failedJob(1, [], 'Job aborted: out of memory')]);
    const { unmount } = render(
      <StageDetailProvider>
        <TestRunVerdict appModel={quotedModel} catalog={[jobFailures]} interpretation={installInterpretation([jobFailures], quotedModel)} />
      </StageDetailProvider>,
    );
    expect(screen.getByTestId('next-step')).toHaveTextContent("What to try: Spark's recorded reason is quoted above.");
    unmount();

    renderVerdict([jobFailures], vi.fn(), withJobs([failedJob(1, [], 'Job aborted: out of memory'), failedJob(2, [], 'Other cause')]));
    expect(screen.getByTestId('next-step')).toHaveTextContent('What to try: Inspect the driver log for the failure reason.');
  });

  it('keeps the detector\'s advice on a failure step when no reason is recorded', () => {
    const failure: Finding = testFinding({
      type: 'stageFailed', stageId: 13, impactBand: 'critical', recommendation: 'Inspect the driver log for the failure reason.',
      valueText: '', variant: 'stageFailure', numTasks: 1, memoryBytesSpilled: 0, failedTaskDetails: [],
    });
    renderVerdict([failure], vi.fn(), withJobs([failedJob(1, [13])]));

    expect(screen.queryByTestId('run-failure-reason')).not.toBeInTheDocument();
    const step = within(screen.getByRole('list', { name: 'Next steps' })).getAllByTestId('next-step')[0];
    expect(step).toHaveTextContent('What to try: Inspect the driver log for the failure reason.');
  });

  it('counts a partial failure, falls back to the job exception, and never calls the run clean', () => {
    renderVerdict([], vi.fn(), withJobs([okJob(1), failedJob(2, [], 'Job aborted: out of memory'), okJob(3)]));

    expect(screen.getByRole('heading', { level: 2, name: '1 of 3 jobs failed in this run' })).toBeInTheDocument();
    expect(screen.getByTestId('run-failure-reason')).toHaveTextContent('Job aborted: out of memory');
    expect(screen.getByTestId('run-verdict')).not.toHaveTextContent('Every check passed');
  });

  it('says every job succeeded on a run that finished', () => {
    renderVerdict([timed('skew', 7, 2_400)], vi.fn(), withJobs([okJob(1), okJob(2)]));
    expect(screen.getByTestId('run-verdict')).toHaveTextContent('All 2 jobs succeeded.');
    expect(screen.queryByTestId('run-failure-reason')).not.toBeInTheDocument();
  });
});

describe('RunVerdict on what the log could not check', () => {
  const memoryCaveat: Finding = {
    type: 'memoryUtilization', variant: 'memoryBand', stageId: null, impactBand: 'info', dataUnavailable: true,
    recommendation: 'Per-executor memory usage requires spark.eventLog.logStageExecutorMetrics=true: not enabled for this run.',
  } as Finding;

  it('never calls a run clean when a check could not run, and leaves the gap list to Clean checks', () => {
    renderVerdict([memoryCaveat]);
    expect(screen.getByRole('heading', { level: 2, name: 'Nothing to fix, but some checks could not run on this log' })).toBeInTheDocument();
    const verdict = screen.getByTestId('run-verdict');
    expect(verdict).not.toHaveTextContent('Every check passed');
    expect(verdict).not.toHaveTextContent('Not checked on this log');
    expect(verdict).not.toHaveTextContent('spark.eventLog.logStageExecutorMetrics');
  });

  it('says so when no stage in the log finished', () => {
    const model = { ...appModel(), stages: new Map([[7, { id: 7, submittedAt: 0 }]]) } as AppModel;
    renderVerdict([], vi.fn(), model);
    expect(screen.getByRole('heading', { level: 2, name: 'This log has no finished stages to check' })).toBeInTheDocument();
  });

  it('keeps the clean message for a run with nothing missing', () => {
    renderVerdict([]);
    expect(screen.getByRole('heading', { level: 2, name: 'No findings to fix right now.' })).toBeInTheDocument();
  });
});

describe('savingsMeaning', () => {
  it('renders a capacity figure in readable units and says what it counts, on screen and when copied', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderVerdict([testFinding({
      type: 'memoryUtilization', variant: 'wasteModel', stageId: null, impactBand: 'warning', recommendation: 'Right-size executor memory.',
      impactEstimate: { basis: 'resourceOnly', wallClock: null, estimateMethod: 'measured', rawWaste: { value: 10_956_685.3, unit: 'mbSeconds' } },
    })]);

    const step = screen.getByTestId('next-step');
    expect(step).toHaveTextContent('Potential savings 3.0 GB-h of unused executor memory');
    await user.click(screen.getByRole('button', { name: 'Copy next steps' }));
    expect(writeText.mock.calls[0][0]).toMatch(/Potential savings: 3\.0 GB-h of unused executor memory$/);
  });
});

describe('RunVerdict in Advanced view', () => {
  afterEach(() => store.getState().setWidgetDensity('basic'));

  it('shows how each estimate was made, the confidence marker and the ranking rule; Basic view does not', () => {
    const skew = { ...timed('skew', 7, 2_400), confidence: 'medium' } as Finding;
    const spill = timed('spill', 3, 1_000, 'warning');
    renderVerdict([skew, spill]);
    expect(screen.queryByTestId('next-step-provenance')).not.toBeInTheDocument();

    cleanup();
    store.getState().setWidgetDensity('advanced');
    renderVerdict([skew, spill]);
    const [first] = screen.getAllByTestId('next-step-provenance');
    expect(first).toHaveTextContent('Estimate: Modeled; the stage ran alone');
    expect(first).toHaveTextContent('Medium confidence: verify before acting.');
    expect(screen.getByTestId('run-verdict')).toHaveTextContent('Order: cluster time first, then highest potential savings, unestimated last');
  });
});

describe('RunVerdict Copy next steps', () => {
  it('copies the whole plan as a checklist: run, verdict and numbered steps with their stage, without the log gaps', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const caveat = {
      type: 'memoryUtilization', variant: 'memoryBand', stageId: null, impactBand: 'info', dataUnavailable: true,
      recommendation: 'Per-executor memory usage requires spark.eventLog.logStageExecutorMetrics=true.',
    } as Finding;
    const model = { ...appModel(), app: { ...appModel().app, name: 'nightly-job' } } as AppModel;
    renderVerdict([timed('skew', 7, 2_400), timed('spill', 3, 1_000, 'warning'), caveat], vi.fn(), model);

    await user.click(screen.getByTestId('copy-plan-button'));
    expect(writeText).toHaveBeenCalledWith([
      'Spark run nightly-job: Start with Stage 7',
      '',
      '1. Fix task skew in Stage 7: Fix skew in Stage 7. Potential savings: 2.4s of run time',
      '2. Reduce spill in Stage 3: Fix spill in Stage 3. Potential savings: 1.0s of run time',
    ].join('\n'));
    expect(screen.getByTestId('copy-plan-button')).toHaveTextContent('Copied');
  });
});
