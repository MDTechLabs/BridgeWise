/**
 * Pure-TypeScript Keccak-256 implementation (Ethereum / Solidity compatible,
 * Keccak padding 0x01, NOT NIST SHA3-256 0x06).
 *
 * Zero external runtime dependencies so `@bridgewise/verification` can compute
 * exact Solidity-identical `keccak256` hashes in any JS/TS runtime.
 */

const RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const ROTC: readonly number[] = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
  27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const PILN: readonly number[] = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
  15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

const MASK64 = 0xffffffffffffffffn;

function rotl64(x: bigint, s: number): bigint {
  const n = BigInt(s);
  return ((x << n) | (x >> (64n - n))) & MASK64;
}

function keccakF1600(st: BigUint64Array): void {
  const bc = new BigUint64Array(5);

  for (let round = 0; round < 24; round++) {
    // Theta
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1);
      for (let j = 0; j < 25; j += 5) {
        st[j + i] = (st[j + i] ^ t) & MASK64;
      }
    }

    // Rho and Pi
    let t = st[1];
    for (let i = 0; i < 24; i++) {
      const j = PILN[i];
      bc[0] = st[j];
      st[j] = rotl64(t, ROTC[i]);
      t = bc[0];
    }

    // Chi
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) {
        st[j + i] = (bc[i] ^ ((~bc[(i + 1) % 5] & MASK64) & bc[(i + 2) % 5])) & MASK64;
      }
    }

    // Iota
    st[0] = (st[0] ^ RC[round]) & MASK64;
  }
}

/**
 * Compute raw 32-byte Keccak-256 digest of `input`.
 */
export function keccak256Bytes(input: Uint8Array): Uint8Array {
  const rate = 136; // 1088 bits = 136 bytes for Keccak-256
  const st = new BigUint64Array(25);

  let offset = 0;
  while (input.length - offset >= rate) {
    for (let i = 0; i < rate; i += 8) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) {
        lane |= BigInt(input[offset + i + b]) << BigInt(b * 8);
      }
      st[i / 8] ^= lane;
    }
    keccakF1600(st);
    offset += rate;
  }

  const block = new Uint8Array(rate);
  const remaining = input.length - offset;
  block.set(input.subarray(offset), 0);
  block[remaining] ^= 0x01; // Keccak domain padding
  block[rate - 1] ^= 0x80;

  for (let i = 0; i < rate; i += 8) {
    let lane = 0n;
    for (let b = 0; b < 8; b++) {
      lane |= BigInt(block[i + b]) << BigInt(b * 8);
    }
    st[i / 8] ^= lane;
  }
  keccakF1600(st);

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = st[i];
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number((lane >> BigInt(b * 8)) & 0xffn);
    }
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): `0x${string}` {
  let hex = "0x";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex as `0x${string}`;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(hex)) {
    throw new Error(`Invalid 0x-prefixed even-length hex string: "${hex}"`);
  }
  const clean = hex.slice(2);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function utf8ToBytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of text) {
    let codePoint = char.codePointAt(0)!;
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.length;
  }
  return out;
}

export function keccak256Hex(hex: string): `0x${string}` {
  return bytesToHex(keccak256Bytes(hexToBytes(hex)));
}

export function keccak256Utf8(text: string): `0x${string}` {
  return bytesToHex(keccak256Bytes(utf8ToBytes(text)));
}
