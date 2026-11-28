import { afterEach, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { denyNetwork } from './helpers/deny-network.js';

/** @type {ReturnType<typeof denyNetwork> | undefined} */
let guard;
afterEach(() => guard?.cleanup());

/** @param {string} code */
function runNode(code) {
  const current = denyNetwork();
  guard = current;
  return spawnSync(process.execPath, ['-e', code], { env: { ...process.env, ...current.env }, encoding: 'utf8' });
}

test('records and rejects an http request to a loopback port', () => {
  runNode(`fetch('http://127.0.0.1:18080/').catch(() => {})`);
  expect(guard?.attempts()).toEqual([expect.stringMatching(/^connect /)]);
});

test('records and rejects a DNS lookup', () => {
  runNode(`require('node:dns').lookup('example.invalid', () => {})`);
  expect(guard?.attempts()).toEqual(['lookup example.invalid']);
});

test('records and rejects a UDP send', () => {
  runNode(`require('node:dgram').createSocket('udp4').send('x', 9, '127.0.0.1', () => {})`);
  expect(guard?.attempts()).toEqual([expect.stringMatching(/^send /)]);
});

test('records nothing for a process that stays offline', () => {
  const { status } = runNode('process.stdout.write("ok")');
  expect(status).toBe(0);
  expect(guard?.attempts()).toEqual([]);
});

test('fails when the process ran without the guard', () => {
  const current = denyNetwork();
  guard = current;
  spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
  expect(() => current.attempts()).toThrow(/not loaded/);
});
