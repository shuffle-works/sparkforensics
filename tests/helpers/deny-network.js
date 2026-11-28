import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const preload = new URL('./deny-network-preload.mjs', import.meta.url).href;

/**
 * Environment that makes a spawned Node process record and reject network calls.
 * Call `attempts()` after the run: an empty array means the process made none.
 * It throws when no process loaded the guard, so a run that skipped it cannot pass.
 * @returns {{ env: Record<string, string>, attempts: () => string[], cleanup: () => void }}
 */
export function denyNetwork() {
  const dir = mkdtempSync(join(tmpdir(), 'deny-network-'));
  const file = join(dir, 'attempts.log');
  return {
    env: {
      NODE_OPTIONS: `--import ${preload}`,
      SPARKFORENSICS_NETWORK_ATTEMPTS_FILE: file,
    },
    attempts() {
      const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
      if (!lines.includes('loaded')) throw new Error('network guard was not loaded by the process under test');
      return lines.filter((line) => line !== 'loaded');
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
