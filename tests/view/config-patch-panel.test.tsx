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
  withoutValue: ['spark.executor.instances'],
  conflicts: [],
};

afterEach(() => {
  cleanup();
  copyText.mockClear();
});

describe('ConfigPatchPanel', () => {
  it('shows nothing when no remediation carries a value', () => {
    const { container } = render(<ConfigPatchPanel patch={{ properties: [], withoutValue: [], conflicts: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('starts on spark-submit and lists the properties without a value', () => {
    render(<ConfigPatchPanel patch={patch} />);
    expect(screen.getByRole('heading', { name: 'Config patch' })).toBeTruthy();
    expect(screen.getByTestId('config-patch-text').textContent).toContain('--conf spark.sql.shuffle.partitions=800');
    expect(screen.getByText('spark.executor.instances')).toBeTruthy();
  });

  it('switches platform and names what Glue leaves out', () => {
    render(<ConfigPatchPanel patch={patch} />);
    fireEvent.click(screen.getByRole('button', { name: 'AWS Glue' }));
    expect(screen.getByTestId('config-patch-text').textContent).toBe('{\n  "--conf": "spark.sql.shuffle.partitions=800"\n}');
    expect(screen.getByText(/Glue sets it from the worker type/)).toBeTruthy();
  });

  it('copies the text for the chosen platform and announces it', async () => {
    render(<ConfigPatchPanel patch={patch} />);
    fireEvent.click(screen.getByRole('button', { name: 'EMR Serverless' }));
    fireEvent.click(screen.getByTestId('copy-config-patch'));
    const copied = copyText.mock.calls[0][0] as string;
    expect(JSON.parse(copied).applicationConfiguration[0].classification).toBe('spark-defaults');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Copied'));
  });

  it('disables copy when the platform takes none of the properties', () => {
    render(<ConfigPatchPanel patch={{ properties: [{ key: 'spark.executor.memory', value: '8g' }], withoutValue: [], conflicts: [] }} />);
    fireEvent.click(screen.getByRole('button', { name: 'AWS Glue' }));
    expect(screen.getByTestId('copy-config-patch')).toHaveProperty('disabled', true);
    expect(screen.getByText(/No property here can be applied on AWS Glue/)).toBeTruthy();
  });
});
