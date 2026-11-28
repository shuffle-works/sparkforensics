import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const preload = pathToFileURL(new URL('./deny-network-preload.mjs', import.meta.url).pathname).href;

/**
 * Environment that makes a spawned Node process record and reject network calls.
 * Call `attempts()` after the run: an empty array means the process made none.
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
      try {
        return readFileSync(file, 'utf8').split('\n').filter(Boolean);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
