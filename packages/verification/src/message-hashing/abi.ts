/**
 * Minimal canonical ABI word encoders (32-byte big-endian) matching Solidity `abi.encode(...)`
 * for static types (`uint256`, `uint64`, `uint32`, `uint8`, `address`, `bytes32`).
 */

import { concatBytes, hexToBytes } from "./keccak256";

const MAX_UINT256 = (1n << 256n) - 1n;

export function encodeUint256(value: bigint | number | string): Uint8Array {
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n || v > MAX_UINT256) {
    throw new Error(`uint256 out of range: ${v.toString()}`);
  }
  const hex = v.toString(16).padStart(64, "0");
  return hexToBytes(`0x${hex}`);
}

export function encodeAddress(address: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{40}$/i.test(address)) {
    throw new Error(`Invalid EVM address: "${address}"`);
  }
  const raw = hexToBytes(address);
  const word = new Uint8Array(32);
  word.set(raw, 12); // left-pad 12 zero bytes
  return word;
}

export function encodeBytes32(value: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`Invalid bytes32 hex: "${value}"`);
  }
  return hexToBytes(value);
}

export function encodeWords(words: Uint8Array[]): Uint8Array {
  for (const w of words) {
    if (w.length !== 32) {
      throw new Error(`Expected 32-byte ABI word, got ${w.length}`);
    }
  }
  return concatBytes(...words);
}
