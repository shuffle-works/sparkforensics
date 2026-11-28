// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type { Intent } from '@sparkforensics/core/analysis';
import { rankedRollup } from '@sparkforensics/core/view-model';
import { store } from '@/store/store';
import { IntentControl } from '@/view/IntentControl';
import { boardRollup, eligibleFindings, intentGuardsOf, interpretationOf, type InterpretationState } from '@/view/interpretation';
import { exampleRuns, loadExampleRun } from './_shared/detector-examples';

// The first public example run whose interpretation guards at least one fix under `intent`.
function loadRunWithGuards(intent: Intent): InterpretationState {
  for (const log of exampleRuns()) {
    expect(loadExampleRun(log)).toBeNull();
    const run = store.getState().run;
    const state = run ? interpretationOf(run) : null;
    if (state && Object.keys(state.data.intent[intent].guards).length > 0) return state;
    store.getState().resetModel();
  }
  throw new Error(`no example run guards a fix under ${intent}`);
}

beforeEach(() => {
  store.getState().resetModel();
  store.setState({ intent: null });
});

describe('boardRollup under an intent', () => {
  it('keeps the fix-first rollup order without one', () => {
    const state = loadRunWithGuards('cost');
    const shown = eligibleFindings(state);
    const stages = store.getState().run!.appModel.stages;
    const ids = (findings: readonly { id?: string }[]) => findings.map((finding) => finding.id);
    const expected = rankedRollup(shown, stages).map((group) => ids(group.members));
    expect(boardRollup(state, shown, stages, null).groups.map((group) => ids(group.findings))).toEqual(expected);
  });

  it.each(['cost', 'performance'] as const)('orders groups and members by the %s ranking, findings without a figure last', (intent) => {
    const state = loadRunWithGuards(intent);
    const rank = new Map(state.data.intent[intent].rank.map((id, index) => [id, index]));
    const position = (id: string | undefined) => rank.get(id ?? '') ?? Infinity;
    const { groups } = boardRollup(state, eligibleFindings(state), store.getState().run!.appModel.stages, intent);
    const leads = groups.map((group) => position(group.findings[0].id));
    expect(leads).toEqual([...leads].sort((a, b) => a - b));
    for (const group of groups) {
      const members = group.findings.map((finding) => position(finding.id));
      expect(members).toEqual([...members].sort((a, b) => a - b));
    }
  });
});

describe('intentGuardsOf', () => {
  it('gives the reasons of the fixes the intent guards, once per property, and nothing without an intent', () => {
    const state = loadRunWithGuards('cost');
    const findings = eligibleFindings(state);
    expect(intentGuardsOf(state, null, findings)).toEqual([]);
    const guards = intentGuardsOf(state, 'cost', findings);
    expect(guards.length).toBeGreaterThan(0);
    expect(new Set(guards.map((guard) => guard.key)).size).toBe(guards.length);
    expect(guards.every((guard) => guard.reason.includes('not estimated'))).toBe(true);
  });
});

describe('IntentControl', () => {
  it('shows only at Advanced; sets the intent from its segments and clears it from the active one', async () => {
    const user = userEvent.setup();
    store.setState({ widgetDensity: 'basic' });
    const { container, unmount } = render(<IntentControl />);
    expect(container).toBeEmptyDOMElement();
    unmount();
    store.setState({ widgetDensity: 'advanced' });
    render(<IntentControl />);
    await user.click(screen.getByRole('button', { name: 'Core time' }));
    expect(store.getState().intent).toBe('cost');
    await user.click(screen.getByRole('button', { name: 'Run time' }));
    expect(store.getState().intent).toBe('performance');
    await user.click(screen.getByRole('button', { name: 'Run time' }));
    expect(store.getState().intent).toBeNull();
  });
});
