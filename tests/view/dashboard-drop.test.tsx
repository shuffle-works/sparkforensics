// @vitest-environment jsdom
import { test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import { Dashboard } from '@/view/Dashboard';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { DocsProvider } from '@/view/DocsContext';
import { StageDetailProvider } from '@/view/StageDetailContext';
import { Toaster } from '@/components/ui/sonner';
import { store } from '@/store/store';
import { emptyAppModel } from '@sparkforensics/core/export';
import { runState } from './_shared/run';

const startLoad = vi.fn();
const startLoadFolder = vi.fn();

vi.mock('@/store/useIngest', () => ({
  useIngest: () => ({ startLoad, startLoadFolder, resetToDropZone: vi.fn(), getTaskData: vi.fn(), compareWithAnotherRun: vi.fn() }),
}));

beforeEach(() => {
  startLoad.mockClear();
  startLoadFolder.mockClear();
  store.getState().resetModel();
  store.setState({ status: 'ready', ...runState({ appModel: { ...emptyAppModel(), app: { name: 'open run' } as never } }) });
});

function dropOnDashboard(dataTransfer: object) {
  render(
    <ThemeProvider>
      <DocsProvider>
        <StageDetailProvider>
          <Dashboard />
          <Toaster />
        </StageDetailProvider>
      </DocsProvider>
    </ThemeProvider>,
  );
  fireEvent.drop(screen.getByTestId('dashboard'), { dataTransfer });
}

function folderDrop(names: string[]) {
  const entries = names.map((name) => ({ isFile: true, file: (ok: (f: File) => void) => ok(new File(['x'], name)) }));
  let batches = [entries, []];
  const entry = { isDirectory: true, createReader: () => ({ readEntries: (ok: (e: unknown[]) => void) => ok(batches.shift()!) }) };
  return { files: [new File([], 'folder')], items: [{ webkitGetAsEntry: () => entry }] };
}

test('a folder that is not a rolling log keeps the open run and says why', async () => {
  dropOnDashboard(folderDrop(['notes.txt']));

  expect(await screen.findByText(/isn.t a Spark rolling event-log directory/)).toBeInTheDocument();
  expect(store.getState().status).toBe('ready');
  expect(startLoad).not.toHaveBeenCalled();
  expect(startLoadFolder).not.toHaveBeenCalled();
});

test('a dropped rolling-log folder loads its parts in order', async () => {
  dropOnDashboard(folderDrop(['events_2_app', 'events_1_app']));

  await waitFor(() => expect(startLoadFolder).toHaveBeenCalled());
  expect(startLoadFolder.mock.calls[0]![0].map((f: File) => f.name)).toEqual(['events_1_app', 'events_2_app']);
});

test('a dropped file loads it', async () => {
  const file = new File(['x'], 'app.log');
  dropOnDashboard({ files: [file] });

  await waitFor(() => expect(startLoad).toHaveBeenCalledWith(file));
});
