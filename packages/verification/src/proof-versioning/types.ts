export const ENVELOPE_MAGIC = '42575046'; // ASCII "BWPF"
export const ENVELOPE_HEADER_BYTES = 12;
export const ALLOWED_FLAGS_MASK = 0x01;

export type ProofVersionStatus = 'unregistered' | 'active' | 'deprecated' | 'sunset';

export interface ProofEnvelopeHeader {
  version: number;
  proofType: number;
  flags: number;
  payloadLength: number;
}

export interface DecodedProofEnvelope {
  header: ProofEnvelopeHeader;
  /** 0x-prefixed hex payload */
  payload: string;
}

export type EnvelopeDecodeErrorCode =
  | 'INVALID_HEX'
  | 'ENVELOPE_TOO_SHORT'
  | 'INVALID_MAGIC'
  | 'RESERVED_FLAGS_SET'
  | 'PAYLOAD_LENGTH_MISMATCH'
  | 'INVALID_VERSION';

export interface EnvelopeDecodeResult {
  ok: boolean;
  envelope?: DecodedProofEnvelope;
  errorCode?: EnvelopeDecodeErrorCode;
  diagnostic?: string;
}

export interface ProofVersionRegistryEntry {
  version: number;
  status: ProofVersionStatus;
  supportedProofTypes: number[];
  deprecationDeadlineSecs?: number;
}

export type CompatibilityErrorCode =
  | 'ENVELOPE_DECODE_FAILED'
  | 'VERSION_BELOW_MINIMUM'
  | 'VERSION_UNREGISTERED'
  | 'VERSION_SUNSET'
  | 'VERSION_GRACE_EXPIRED'
  | 'PROOF_TYPE_UNSUPPORTED';

export interface CompatibilityCheckResult {
  compatible: boolean;
  version?: number;
  proofType?: number;
  deprecatedWarning?: boolean;
  errorCode?: CompatibilityErrorCode;
  diagnostic?: string;
}
