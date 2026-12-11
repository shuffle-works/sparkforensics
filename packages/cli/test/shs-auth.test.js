import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { main } from '../bin/sparkforensics-analyze.mjs';
import { startSecuredShs } from '../../../tests/helpers/secured-shs.js';

const TOKEN = 'cli-token-0123456789-secret';
const APP_ID = 'application_0000000000000_0001';
const NDJSON = `{"Event":"SparkListenerApplicationStart","App ID":"${APP_ID}","App Name":"t","Timestamp":0}\n{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n`;

/** @param {string[]} argv */
async function run(argv) {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(argv);
    return {
      status: process.exitCode,
      stdout: out.mock.calls.map(([c]) => c).join(''),
      stderr: err.mock.calls.map(([c]) => c).join(''),
    };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previous;
  }
}

describe('--shs-header, --shs-bearer-env and --shs-ca-file', () => {
  /** @type {Awaited<ReturnType<typeof startSecuredShs>>} */
  let shs;
  beforeAll(async () => {
    shs = await startSecuredShs({ token: TOKEN, appId: APP_ID, ndjson: NDJSON });
    vi.stubEnv('SHS_TEST_TOKEN', TOKEN);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await shs.close();
  });

  const base = () => ['--shs-base-url', shs.baseUrl, '--app-id', APP_ID, '--redact'];

  it('reads the run with the CA and the bearer token from the environment', async () => {
    const { status, stdout, stderr } = await run([...base(), '--shs-ca-file', shs.caFile, '--shs-bearer-env', 'SHS_TEST_TOKEN']);
    expect(status).toBe(0);
    expect(stdout).toContain('"run"');
    expect(stdout + stderr).not.toContain(TOKEN);
  });

  it('reads the run when the token is a header', async () => {
    const { status } = await run([...base(), '--shs-ca-file', shs.caFile, '--shs-header', `Authorization: Bearer ${TOKEN}`]);
    expect(status).toBe(0);
  });

  it.each([
    ['the CA is missing', ['--shs-bearer-env', 'SHS_TEST_TOKEN']],
    ['the token is missing', ['--shs-ca-file', 'CA']],
  ])('fails when %s, and prints no token', async (_label, extra) => {
    const argv = [...base(), ...extra.map((a) => (a === 'CA' ? shs.caFile : a))];
    const { status, stdout, stderr } = await run(argv);
    expect(status).not.toBe(0);
    expect(stdout + stderr).not.toContain(TOKEN);
  });

  it('prints no token when the token is wrong', async () => {
    const { status, stdout, stderr } = await run([...base(), '--shs-ca-file', shs.caFile, '--shs-header', 'Authorization: Bearer wrong-token-value']);
    expect(status).not.toBe(0);
    expect(stdout + stderr).not.toContain('wrong-token-value');
    expect(stdout + stderr).not.toContain(TOKEN);
  });

  it('reports an unset bearer variable by name, as a usage error', async () => {
    const { status, stderr } = await run([...base(), '--shs-bearer-env', 'SHS_TEST_UNSET_VARIABLE']);
    expect(status).toBe(2);
    expect(stderr).toContain('Environment variable SHS_TEST_UNSET_VARIABLE is not set or is empty.');
  });

  it('rejects a token passed in place of the variable name without printing it', async () => {
    const { status, stdout, stderr } = await run([...base(), '--shs-bearer-env', TOKEN]);
    expect(status).toBe(2);
    expect(stderr).toMatch(/environment variable name/);
    expect(stdout + stderr).not.toContain(TOKEN);
  });

  it('rejects a token passed in place of the baseline variable name without printing it', async () => {
    const { status, stdout, stderr } = await run([
      ...base(), '--shs-ca-file', shs.caFile, '--shs-bearer-env', 'SHS_TEST_TOKEN',
      '--baseline-shs-base-url', shs.baseUrl, '--baseline-app-id', APP_ID,
      '--baseline-shs-ca-file', shs.caFile, '--baseline-shs-bearer-env', TOKEN,
    ]);
    expect(status).toBe(2);
    expect(stdout + stderr).not.toContain(TOKEN);
  });

  it('rejects a bearer token with an inner line break without printing it', async () => {
    vi.stubEnv('SHS_TEST_TWO_LINE_TOKEN', 'first-line-token\nsecond-line-secret');
    for (const argv of [
      [...base(), '--shs-bearer-env', 'SHS_TEST_TWO_LINE_TOKEN'],
      [...base(), '--shs-ca-file', shs.caFile, '--shs-bearer-env', 'SHS_TEST_TOKEN',
        '--baseline-shs-base-url', shs.baseUrl, '--baseline-app-id', APP_ID,
        '--baseline-shs-bearer-env', 'SHS_TEST_TWO_LINE_TOKEN'],
    ]) {
      const { status, stdout, stderr } = await run(argv);
      expect(status).toBe(2);
      expect(stderr).toMatch(/one line/);
      expect(stdout + stderr).not.toContain('first-line-token');
      expect(stdout + stderr).not.toContain('second-line-secret');
    }
  });

  it('rejects a malformed header without quoting it', async () => {
    const { status, stderr } = await run([...base(), '--shs-header', 'secret-without-colon']);
    expect(status).toBe(2);
    expect(stderr).toMatch(/name:value/);
    expect(stderr).not.toContain('secret-without-colon');
  });

  it('requires the matching server flag', async () => {
    const { status, stderr } = await run(['--shs-bearer-env', 'SHS_TEST_TOKEN', '--baseline-shs-ca-file', shs.caFile, 'x.ndjson']);
    expect(status).toBe(2);
    expect(stderr).toMatch(/require --(baseline-)?shs-base-url/);
  });

  it('applies the baseline options to the baseline server', async () => {
    const { status, stdout, stderr } = await run([
      ...base(), '--shs-ca-file', shs.caFile, '--shs-bearer-env', 'SHS_TEST_TOKEN',
      '--baseline-shs-base-url', shs.baseUrl, '--baseline-app-id', APP_ID,
      '--baseline-shs-ca-file', shs.caFile, '--baseline-shs-bearer-env', 'SHS_TEST_TOKEN',
    ]);
    expect(status).toBe(0);
    expect(stdout + stderr).not.toContain(TOKEN);
  });

  it('does not give the --shs-* credentials to the baseline server', async () => {
    const { status, stdout, stderr } = await run([
      ...base(), '--shs-ca-file', shs.caFile, '--shs-bearer-env', 'SHS_TEST_TOKEN',
      '--baseline-shs-base-url', shs.baseUrl, '--baseline-app-id', APP_ID,
    ]);
    expect(status).toBe(5);
    expect(stdout + stderr).not.toContain(TOKEN);
  });
});

describe('--shs-header-env and --shs-basic-env', () => {
  const USER_PASSWORD = 'alice:basic-secret-0123';
  const BASIC_B64 = Buffer.from(USER_PASSWORD).toString('base64');
  const COOKIE = 'hadoop.auth=cookie-secret-0123';
  /** @type {Awaited<ReturnType<typeof startSecuredShs>>} */
  let basicShs;
  /** @type {Awaited<ReturnType<typeof startSecuredShs>>} */
  let cookieShs;
  beforeAll(async () => {
    basicShs = await startSecuredShs({ appId: APP_ID, ndjson: NDJSON, authorize: (h) => h.authorization === `Basic ${BASIC_B64}` });
    cookieShs = await startSecuredShs({ appId: APP_ID, ndjson: NDJSON, authorize: (h) => h.cookie === COOKIE });
    vi.stubEnv('SHS_TEST_BASIC', USER_PASSWORD);
    vi.stubEnv('SHS_TEST_COOKIE', `Cookie: ${COOKIE}`);
    vi.stubEnv('SHS_TEST_EMPTY', '  ');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await basicShs.close();
    await cookieShs.close();
  });

  const against = (/** @type {typeof basicShs} */ shs) => ['--shs-base-url', shs.baseUrl, '--app-id', APP_ID, '--redact', '--shs-ca-file', shs.caFile];
  /** @param {string} output */
  const expectNoSecrets = (output) => {
    for (const secret of [USER_PASSWORD, 'basic-secret-0123', BASIC_B64, COOKIE, 'cookie-secret-0123']) expect(output).not.toContain(secret);
  };

  it('reads the run with basic credentials from the environment', async () => {
    const { status, stdout, stderr } = await run([...against(basicShs), '--shs-basic-env', 'SHS_TEST_BASIC']);
    expect(status).toBe(0);
    expectNoSecrets(stdout + stderr);
  });

  it('reads the run with a cookie header from the environment', async () => {
    const { status, stdout, stderr } = await run([...against(cookieShs), '--shs-header-env', 'SHS_TEST_COOKIE']);
    expect(status).toBe(0);
    expectNoSecrets(stdout + stderr);
  });

  it('is refused by the server without the header, and prints no secret', async () => {
    const { status, stdout, stderr } = await run([...against(cookieShs), '--shs-basic-env', 'SHS_TEST_BASIC']);
    expect(status).not.toBe(0);
    expectNoSecrets(stdout + stderr);
  });

  it.each([
    ['--shs-header-env', 'SHS_TEST_UNSET_VARIABLE'],
    ['--shs-basic-env', 'SHS_TEST_UNSET_VARIABLE'],
    ['--shs-header-env', 'SHS_TEST_EMPTY'],
    ['--shs-basic-env', 'SHS_TEST_EMPTY'],
  ])('reports a missing or empty variable for %s by name, as a usage error', async (flag, variable) => {
    const { status, stderr } = await run([...against(basicShs), flag, variable]);
    expect(status).toBe(2);
    expect(stderr).toContain(`Environment variable ${variable} is not set or is empty.`);
  });

  it('rejects a value that is not a variable name without printing it', async () => {
    for (const flag of ['--shs-header-env', '--shs-basic-env']) {
      const { status, stdout, stderr } = await run([...against(basicShs), flag, USER_PASSWORD]);
      expect(status).toBe(2);
      expectNoSecrets(stdout + stderr);
    }
  });

  it('rejects a malformed variable value without printing it', async () => {
    vi.stubEnv('SHS_TEST_BAD_BASIC', 'nocolon-secret-value');
    vi.stubEnv('SHS_TEST_BAD_HEADER', 'nocolon-secret-header');
    for (const [flag, variable, secret] of [
      ['--shs-basic-env', 'SHS_TEST_BAD_BASIC', 'nocolon-secret-value'],
      ['--shs-header-env', 'SHS_TEST_BAD_HEADER', 'nocolon-secret-header'],
    ]) {
      const { status, stdout, stderr } = await run([...against(basicShs), flag, variable]);
      expect(status).toBe(2);
      expect(stdout + stderr).not.toContain(secret);
    }
  });

  it('requires the matching server flag', async () => {
    const { status, stderr } = await run(['--shs-basic-env', 'SHS_TEST_BASIC', 'x.ndjson']);
    expect(status).toBe(2);
    expect(stderr).toMatch(/require --shs-base-url/);
  });

  it('applies the baseline twins to the baseline server only', async () => {
    const baselineArgs = ['--baseline-shs-base-url', basicShs.baseUrl, '--baseline-app-id', APP_ID, '--baseline-shs-ca-file', basicShs.caFile];
    const ok = await run([...against(cookieShs), '--shs-header-env', 'SHS_TEST_COOKIE', ...baselineArgs, '--baseline-shs-basic-env', 'SHS_TEST_BASIC']);
    expect(ok.status).toBe(0);
    expectNoSecrets(ok.stdout + ok.stderr);
    const inherited = await run([...against(cookieShs), '--shs-header-env', 'SHS_TEST_COOKIE', ...baselineArgs]);
    expect(inherited.status).toBe(5);
    expectNoSecrets(inherited.stdout + inherited.stderr);
  });
});
