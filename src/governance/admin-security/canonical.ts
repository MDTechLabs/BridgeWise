/**
 * File: src/governance/admin-security/canonical.ts
 *
 * Deterministic serialisation + hashing used to give administrative actions
 * a stable identity (digest) regardless of object key order.
 */

import { createHash } from 'crypto';

/** Stable JSON: object keys sorted recursively; bigint encoded as decimal string. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalise(value));
}

function normalise(value: unknown): unknown {
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalise(v);
    }
    return out;
  }
  return value;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function toBigInt(
  value: bigint | number | string | undefined,
  fallback = 0n,
): bigint {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`not an integer amount: ${value}`);
    }
    return BigInt(value);
  }
  return BigInt(value);
}

const ZERO_ADDRESS_RE = /^(0x)?0+$/i;

export function isZeroAddress(address: string): boolean {
  return ZERO_ADDRESS_RE.test(address.trim());
}

export function normaliseAddress(address: string): string {
  return address.trim().toLowerCase();
}
