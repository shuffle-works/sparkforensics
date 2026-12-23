// Bounds on what the parser accepts from a damaged or hostile log. Real Spark logs sit far below
// every value here: they compress 15-20x, hold lines under about 100 MB, and use compression
// blocks of 32 KB to 1 MB.

export interface DecodeLimits {
  /** Decompressed bytes one input slice may produce. */
  outputPerPush: number;
  /** Decompressed bytes one zip entry or compressed file may produce. */
  outputPerEntry: number;
  /** Characters in one NDJSON line. */
  lineChars: number;
}

export const MAX_OUTPUT_PER_PUSH = 128 * 1024 * 1024;
export const MAX_OUTPUT_PER_ENTRY = 64 * 1024 * 1024 * 1024;
// V8 caps a string near 512 Mi chars; 256 Mi leaves room to join and flatten a line below it.
export const MAX_LINE_CHARS = 256 * 1024 * 1024;
// The largest block LZ4BlockOutputStream can write. Spark writes 32 KB blocks by default.
export const MAX_BLOCK_BYTES = 32 * 1024 * 1024;
// A History Server download is held in memory whole.
export const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export const DEFAULT_DECODE_LIMITS: DecodeLimits = {
  outputPerPush: MAX_OUTPUT_PER_PUSH,
  outputPerEntry: MAX_OUTPUT_PER_ENTRY,
  lineChars: MAX_LINE_CHARS,
};

/** A decoded size passed a limit. The input is damaged, hostile, or too large to read. */
export class InputLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputLimitError';
  }
}

const mib = (n: number) => `${+(n / 1048576).toFixed(1)} MiB`;

export function lineTooLong(limit: number): InputLimitError {
  return new InputLimitError(`Line too long: a line passes ${mib(limit)} without a newline.`);
}

/** A decoded size past a limit names its own cause; any other decode failure is a codec error. */
export function decodeFailureMessage(subject: string, e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return e instanceof InputLimitError ? `Could not read ${subject}: ${message}` : `Could not decompress ${subject}: ${message}`;
}

/** Counts decompressed bytes against the per-push and per-stream limits. Call beginPush() before each input slice. */
export function createOutputGuard({ outputPerPush, outputPerEntry = Infinity }: { outputPerPush: number; outputPerEntry?: number }) {
  let push = 0;
  let total = 0;
  return {
    beginPush() { push = 0; },
    add(bytes: number) {
      push += bytes;
      total += bytes;
      if (push > outputPerPush) throw new InputLimitError(`Output too large: one input slice expands past ${mib(outputPerPush)}.`);
      if (total > outputPerEntry) throw new InputLimitError(`Output too large: the stream expands past ${mib(outputPerEntry)}.`);
    },
  };
}

/** Joins byte slices into one array. Returns the only slice as it is. */
export function joinSlices(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
