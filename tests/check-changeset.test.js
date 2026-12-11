import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'check-changeset.sh');
const DETECTOR = 'packages/core/src/detectors/skew/detect.ts';
const CHANGESET = '.changeset/some-change.md';

/** @type {string} */
let repo;
const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
const put = (/** @type {string} */ rel, /** @type {string} */ text) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), text);
};

// A throwaway repo with a local "origin", so the script's `git fetch origin main` works.
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'check-changeset-'));
  execFileSync('git', ['init', '--bare', '--initial-branch=main', join(root, 'origin.git')], { stdio: 'pipe' });
  repo = join(root, 'work');
  mkdirSync(repo);
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  put(DETECTOR, "export const skew = { type: 'skew', version: 1, tag: 'a' };\n");
  git('add', '-A');
  git('commit', '-m', 'base');
  git('push', 'origin', 'main');
  git('checkout', '-b', 'change');
});
afterEach(() => rmSync(join(repo, '..'), { recursive: true, force: true }));

/** @param {Record<string, string>} files */
function run(files) {
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  git('add', '-A');
  git('commit', '-m', 'change');
  return spawnSync('sh', [SCRIPT, 'main'], { cwd: repo, encoding: 'utf8' });
}

describe('check-changeset.sh detector version rule', () => {
  it('fails a detector change that keeps the version and says nothing about tuning knowledge', () => {
    const res = run({
      [DETECTOR]: "export const skew = { type: 'skew', version: 1, tag: 'b' };\n",
      [CHANGESET]: '---\n"sparkforensics-cli": patch\n---\n\nTune skew wording.\n',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('packages/core/src/detectors/skew');
    expect(res.stdout).toContain("Raise the detector's `version` in its detect.ts");
    expect(res.stderr).toBe('');
  });

  it('passes when the detector version is bumped', () => {
    const res = run({
      [DETECTOR]: "export const skew = { type: 'skew', version: 2, tag: 'b' };\n",
      [CHANGESET]: '---\n"sparkforensics-cli": patch\n---\n\nTune skew.\n',
    });
    expect(res.status).toBe(0);
  });

  it('passes when a changeset states the change does not alter tuning knowledge', () => {
    const res = run({
      [DETECTOR]: "export const skew = { type: 'skew', version: 1, tag: 'b' };\n",
      [CHANGESET]: '---\n"sparkforensics-cli": patch\n---\n\nRename a tag. This does not alter tuning knowledge.\n',
    });
    expect(res.status).toBe(0);
  });
});
