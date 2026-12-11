import { MAX_BLOCK_BYTES, joinSlices } from './decode-limits.ts';

const MAGIC = [76, 90, 52, 66, 108, 111, 99, 107]; // "LZ4Block"
// magic (8) + token (1) + compressed length (4) + decompressed length (4) + checksum (4).
// The xxhash32 checksum of the decompressed data is not verified.
const HEADER_SIZE = 21;
const METHOD_RAW = 0x10;
const METHOD_LZ4 = 0x20;

function readInt32LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

interface BlockHeader {
  method: number;
  compressedLength: number;
  decompressedLength: number;
}

// Reads and validates the header at `pos`. Both lengths come from the stream, so a length above
// MAX_BLOCK_BYTES is rejected before any buffer is sized or awaited for it.
function readBlockHeader(bytes: Uint8Array, pos: number): BlockHeader {
  for (let i = 0; i < 8; i++) {
    if (bytes[pos + i] !== MAGIC[i]) {
      throw new Error(`Not a Spark LZ4Block stream: bad magic at offset ${pos}.`);
    }
  }
  const method = bytes[pos + 8] & 0xf0;
  if (method !== METHOD_RAW && method !== METHOD_LZ4) {
    throw new Error(`Unknown LZ4Block method 0x${method.toString(16)} at offset ${pos}.`);
  }
  const compressedLength = readInt32LE(bytes, pos + 9);
  const decompressedLength = readInt32LE(bytes, pos + 13);
  if (compressedLength > MAX_BLOCK_BYTES || decompressedLength > MAX_BLOCK_BYTES) {
    throw new Error(`LZ4Block block at offset ${pos} declares ${Math.max(compressedLength, decompressedLength)} bytes, over the ${MAX_BLOCK_BYTES}-byte limit.`);
  }
  return { method, compressedLength, decompressedLength };
}

// Standard LZ4 block decompression (the same algorithm used by every LZ4
// implementation: only the outer per-block framing above is Spark-specific).
// `outSize` is the length the header declares; the block must produce exactly that many bytes.
function decompressLz4Sequence(input: Uint8Array, outSize: number, blockOffset: number): Uint8Array {
  const corrupt = (why: string) => new Error(`Corrupt LZ4Block data in the block at offset ${blockOffset}: ${why}.`);
  const out = new Uint8Array(outSize);
  let ip = 0, op = 0;
  const n = input.length;
  const readLength = (base: number): number => {
    let length = base;
    if (base === 15) {
      let b;
      do {
        if (ip >= n) throw corrupt('a length runs past the end of the block');
        b = input[ip++];
        length += b;
      } while (b === 255);
    }
    return length;
  };
  while (ip < n) {
    const token = input[ip++];
    const literalLength = readLength(token >> 4);
    if (ip + literalLength > n || op + literalLength > outSize) throw corrupt('a literal run passes the block bounds');
    out.set(input.subarray(ip, ip + literalLength), op);
    ip += literalLength;
    op += literalLength;
    if (ip >= n) break; // final sequence has no match part
    if (ip + 2 > n) throw corrupt('a match offset is cut off');
    const offset = input[ip] | (input[ip + 1] << 8);
    ip += 2;
    const matchLength = readLength(token & 0x0f) + 4; // minimum match length
    if (offset === 0 || offset > op) throw corrupt('a match offset points before the start of the output');
    if (op + matchLength > outSize) throw corrupt('a match passes the declared length');
    for (let i = 0, from = op - offset; i < matchLength; i++) out[op++] = out[from++];
  }
  if (op !== outSize) throw corrupt(`it yields ${op} bytes but the header declares ${outSize}`);
  return out;
}

// One block's decompressed bytes. `pos` is where its header starts and its body must be complete.
function decodeBlock(bytes: Uint8Array, pos: number, header: BlockHeader): Uint8Array {
  const bodyStart = pos + HEADER_SIZE;
  const body = bytes.subarray(bodyStart, bodyStart + header.compressedLength);
  const out = header.method === METHOD_RAW ? body : decompressLz4Sequence(body, header.decompressedLength, pos);
  if (out.length !== header.decompressedLength) {
    throw new Error(`LZ4Block length mismatch at offset ${pos}: expected ${header.decompressedLength}, got ${out.length}.`);
  }
  return out;
}

// Streaming counterpart to decodeLz4Block: push byte slices, each complete LZ4Block block is
// decompressed and handed to `onChunk` as it completes, so output is never fully buffered. Partial
// trailing bytes are retained until the next push. `onChunk` must consume synchronously (it aliases
// the internal buffer for RAW blocks, not retained across the next push).
export function createLz4BlockDecoder(
  onChunk: (chunk: Uint8Array) => void,
): { push(chunk: Uint8Array): void; end(): void } {
  // Slices wait in `parts` until they hold `needed` bytes, then join once: joining on every push
  // copies a large block's bytes again for each slice that adds to it.
  let parts: Uint8Array[] = [];
  let held = 0;
  let needed = HEADER_SIZE;
  return {
    push(chunk: Uint8Array) {
      if (chunk.length === 0) return;
      parts.push(chunk);
      held += chunk.length;
      if (held < needed) return;
      const buf = joinSlices(parts);
      let pos = 0;
      needed = HEADER_SIZE;
      while (buf.length - pos >= HEADER_SIZE) {
        const header = readBlockHeader(buf, pos);
        const blockEnd = pos + HEADER_SIZE + header.compressedLength;
        needed = HEADER_SIZE + header.compressedLength;
        if (blockEnd > buf.length) break; // block not fully arrived yet
        onChunk(decodeBlock(buf, pos, header));
        pos = blockEnd;
        needed = HEADER_SIZE;
      }
      // Copy (not subarray) the unconsumed tail so the large read-slice buffer
      // can be garbage-collected instead of being pinned by a view.
      const tail = pos > 0 ? buf.slice(pos) : buf;
      parts = tail.length ? [tail] : [];
      held = tail.length;
    },
    end() {
      if (held !== 0) {
        throw new Error(`Trailing ${held} undecoded bytes in LZ4Block stream.`);
      }
    },
  };
}

export function decodeLz4Block(bytes: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let pos = 0;
  const n = bytes.length;
  while (pos < n) {
    if (n - pos < HEADER_SIZE) throw new Error(`Truncated LZ4Block header at offset ${pos}.`);
    const header = readBlockHeader(bytes, pos);
    if (n - pos - HEADER_SIZE < header.compressedLength) throw new Error(`Truncated LZ4Block body at offset ${pos}.`);
    chunks.push(decodeBlock(bytes, pos, header));
    pos += HEADER_SIZE + header.compressedLength;
  }
  return chunks.length === 0 ? new Uint8Array(0) : joinSlices(chunks);
}
