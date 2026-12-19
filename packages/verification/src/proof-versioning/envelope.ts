import {
  ALLOWED_FLAGS_MASK,
  ENVELOPE_HEADER_BYTES,
  ENVELOPE_MAGIC,
  EnvelopeDecodeResult,
} from './types';

const HEX_RE = /^0x([0-9a-fA-F]{2})*$/;

/**
 * Encodes a canonical BridgeWise proof envelope:
 * `magic (4 bytes "BWPF") || version (uint16 BE) || proofType (uint8) || flags (uint8) || payloadLength (uint32 BE) || payload`.
 */
export function encodeProofEnvelope(params: {
  version: number;
  proofType: number;
  flags?: number;
  payload: string;
}): string {
  const { version, proofType, flags = 0, payload } = params;

  if (!Number.isInteger(version) || version < 1 || version > 0xffff) {
    throw new Error(`Invalid proof version: ${version}`);
  }
  if (!Number.isInteger(proofType) || proofType < 0 || proofType > 0xff) {
    throw new Error(`Invalid proofType: ${proofType}`);
  }
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) {
    throw new Error(`Invalid flags: ${flags}`);
  }
  if ((flags & ~ALLOWED_FLAGS_MASK) !== 0) {
    throw new Error(`Reserved flag bits set: 0x${flags.toString(16)}`);
  }
  if (!HEX_RE.test(payload)) {
    throw new Error('payload must be even-length 0x-prefixed hex');
  }

  const payloadHex = payload.slice(2).toLowerCase();
  const payloadBytes = payloadHex.length / 2;
  if (payloadBytes > 0xffffffff) {
    throw new Error('payload exceeds uint32 length');
  }

  const versionHex = version.toString(16).padStart(4, '0');
  const proofTypeHex = proofType.toString(16).padStart(2, '0');
  const flagsHex = flags.toString(16).padStart(2, '0');
  const lengthHex = payloadBytes.toString(16).padStart(8, '0');

  return `0x${ENVELOPE_MAGIC}${versionHex}${proofTypeHex}${flagsHex}${lengthHex}${payloadHex}`;
}

/**
 * Strictly decodes and validates a canonical BridgeWise proof envelope.
 * Rejects invalid hex, truncated headers, wrong magic bytes, reserved flag bits,
 * zero version, and declared-vs-actual payload length mismatches (including trailing bytes).
 */
export function decodeProofEnvelope(envelopeHex: string): EnvelopeDecodeResult {
  if (typeof envelopeHex !== 'string' || !HEX_RE.test(envelopeHex)) {
    return {
      ok: false,
      errorCode: 'INVALID_HEX',
      diagnostic: 'Envelope must be even-length 0x-prefixed hex',
    };
  }

  const raw = envelopeHex.slice(2).toLowerCase();
  const totalBytes = raw.length / 2;
  if (totalBytes < ENVELOPE_HEADER_BYTES) {
    return {
      ok: false,
      errorCode: 'ENVELOPE_TOO_SHORT',
      diagnostic: `Envelope length ${totalBytes} is shorter than ${ENVELOPE_HEADER_BYTES}-byte header`,
    };
  }

  const magic = raw.slice(0, 8);
  if (magic !== ENVELOPE_MAGIC) {
    return {
      ok: false,
      errorCode: 'INVALID_MAGIC',
      diagnostic: `Invalid envelope magic 0x${magic}; expected 0x${ENVELOPE_MAGIC}`,
    };
  }

  const version = parseInt(raw.slice(8, 12), 16);
  const proofType = parseInt(raw.slice(12, 14), 16);
  const flags = parseInt(raw.slice(14, 16), 16);
  const declaredPayloadLength = parseInt(raw.slice(16, 24), 16);

  if (version === 0) {
    return {
      ok: false,
      errorCode: 'INVALID_VERSION',
      diagnostic: 'Proof format version must be >= 1',
    };
  }

  if ((flags & ~ALLOWED_FLAGS_MASK) !== 0) {
    return {
      ok: false,
      errorCode: 'RESERVED_FLAGS_SET',
      diagnostic: `Envelope flags 0x${flags.toString(16)} have reserved bits set`,
    };
  }

  const payloadHex = raw.slice(24);
  const actualPayloadLength = payloadHex.length / 2;
  if (actualPayloadLength !== declaredPayloadLength) {
    return {
      ok: false,
      errorCode: 'PAYLOAD_LENGTH_MISMATCH',
      diagnostic: `Declared payload length ${declaredPayloadLength} does not match actual ${actualPayloadLength}`,
    };
  }

  return {
    ok: true,
    envelope: {
      header: {
        version,
        proofType,
        flags,
        payloadLength: declaredPayloadLength,
      },
      payload: `0x${payloadHex}`,
    },
  };
}
