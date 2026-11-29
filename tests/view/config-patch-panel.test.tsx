// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ConfigPatchPanel } from '@/view/widgets/ConfigPatchPanel';
import type { ConfigPatch } from '@sparkforensics/core/view-model';

const copyText = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@/lib/clipboard', () => ({ copyText }));

const patch: ConfigPatch = {
  properties: [
    { key: 'spark.sql.shuffle.partitions', value: '800' },
    { key: 'spark.executor.memory', value: '8g' },
  ],
  withoutValue: [{ key: 'spark.executor.instances', direction: 'decrease' }],
  conflicts: [],
  alternatives: [],
};

afterEach(() => {
  cleanup();
  copyText.mockClear();
});

// The panel is folded until the viewer opens it.
function renderOpen(value: ConfigPatch) {
  const view = render(<ConfigPatchPanel patch={value} />);
  fireEvent.click(screen.getByRole('button', { name: /Config patch/ }));
  return view;
}

describe('ConfigPatchPanel', () => {
  it('shows nothing when no remediation carries a value', () => {
    const { container } = render(<ConfigPatchPanel patch={{ properties: [], withoutValue: [], conflicts: [], alternatives: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is folded at first, then shows spark-submit and lists the properties without a value', () => {
    render(<ConfigPatchPanel patch={patch} />);
    expect(screen.getByRole('button', { name: 'Config patch (2)' }).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: /Config patch/ }));
    expect(screen.getByTestId('config-patch-text').textContent).toContain('--conf spark.sql.shuffle.partitions=800');
    expect(screen.getByText('spark.executor.instances')).toBeTruthy();
    expect(screen.getByText(/No value is computed/).textContent).toBe('No value is computed: lower spark.executor.instances.');
  });

  it('switches platform and names what Glue leaves out', () => {
    renderOpen(patch);
    fireEvent.click(screen.getByRole('button', { name: 'AWS Glue' }));
    expect(screen.getByTestId('config-patch-text').textContent).toBe('{\n  "--conf": "spark.sql.shuffle.partitions=800"\n}');
    // spark.executor.memory (valued) and spark.executor.instances (no value) are both worker-sized.
    expect(screen.getAllByText(/Glue sets it from the worker type/)).toHaveLength(2);
  });

  it('gives the Glue reason for a worker-sized property without a value, not a missing value', () => {
    renderOpen(patch);
    fireEvent.click(screen.getByRole('button', { name: 'AWS Glue' }));
    const item = screen.getByText('spark.executor.instances').closest('li');
    expect(item?.textContent).toBe('spark.executor.instances is left out: Glue sets it from the worker type and worker count.');
    expect(screen.queryByText(/No value is computed/)).toBeNull();
  });

  it('copies the text for the chosen platform and announces it', async () => {
    renderOpen(patch);
    fireEvent.click(screen.getByRole('button', { name: 'EMR Serverless' }));
    fireEvent.click(screen.getByTestId('copy-config-patch'));
    const copied = copyText.mock.calls[0][0] as string;
    expect(JSON.parse(copied).applicationConfiguration[0].classification).toBe('spark-defaults');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Copied'));
  });

  it('disables copy when the platform takes none of the properties', () => {
    renderOpen({ properties: [{ key: 'spark.executor.memory', value: '8g' }], withoutValue: [], conflicts: [], alternatives: [] });
    fireEvent.click(screen.getByRole('button', { name: 'AWS Glue' }));
    expect(screen.getByTestId('copy-config-patch')).toHaveProperty('disabled', true);
    expect(screen.getByText(/No property here can be applied on AWS Glue/)).toBeTruthy();
  });

  it('lists alternative fixes as options outside the copied patch, even with no fixed property', () => {
    renderOpen({
      properties: [], withoutValue: [], conflicts: [],
      alternatives: [{
        findingType: 'spill',
        stageId: 4,
        options: [
          { properties: [{ key: 'spark.dynamicAllocation.enabled', value: 'true', direction: 'set' }], codeChanges: [] },
          { properties: [{ key: 'spark.executor.instances', value: null, direction: 'decrease' }], codeChanges: [] },
        ],
      }],
    });
    expect(screen.getByText('spill on stage 4')).toBeTruthy();
    expect(screen.getByText(/offers alternatives, left out of the patch/)).toBeTruthy();
    const options = screen.getAllByRole('listitem').filter((item) => item.closest('ol'));
    expect(options.map((item) => item.textContent)).toEqual([
      'spark.dynamicAllocation.enabled=true',
      'lower spark.executor.instances (no value computed)',
    ]);
    expect(screen.queryByTestId('config-patch-text')).toBeNull();
    expect(screen.getByTestId('copy-config-patch')).toHaveProperty('disabled', true);
  });

  it('says why Glue does not take a worker-sized alternative option', () => {
    renderOpen({
      ...patch,
      alternatives: [{
        findingType: 'utilization', stageId: null,
        options: [
          { properties: [{ key: 'spark.executor.instances', value: null, direction: 'decrease' }], codeChanges: [] },
          { properties: [{ key: 'spark.dynamicAllocation.enabled', value: 'true', direction: 'set' }], codeChanges: [] },
        ],
      }],
    });
    const optionText = () => screen.getAllByRole('listitem').filter((item) => item.closest('ol')).map((item) => item.textContent);
    expect(optionText()).toEqual(['lower spark.executor.instances (no value computed)', 'spark.dynamicAllocation.enabled=true']);
    fireEvent.click(screen.getByRole('button', { name: 'AWS Glue' }));
    expect(optionText()).toEqual([
      'lower spark.executor.instances (no value computed; Glue sets it from the worker type and worker count)',
      'spark.dynamicAllocation.enabled=true',
    ]);
  });
});
