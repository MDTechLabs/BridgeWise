import { decodeProofEnvelope } from './envelope';
import {
  CompatibilityCheckResult,
  ProofVersionRegistryEntry,
} from './types';

/**
 * Off-chain verifier compatibility matrix mirroring `VersionedProofVerifier.sol`.
 */
export class ProofVersionCompatibilityRegistry {
  private readonly entries = new Map<number, ProofVersionRegistryEntry>();
  private minAcceptedVersion = 1;

  constructor(
    initialEntries: ProofVersionRegistryEntry[] = [],
    minAcceptedVersion = 1,
  ) {
    this.minAcceptedVersion = minAcceptedVersion;
    for (const entry of initialEntries) {
      this.register(entry);
    }
  }

  register(entry: ProofVersionRegistryEntry): void {
    if (!Number.isInteger(entry.version) || entry.version < 1) {
      throw new Error(`Invalid version ${entry.version}`);
    }
    this.entries.set(entry.version, {
      ...entry,
      supportedProofTypes: [...entry.supportedProofTypes],
    });
  }

  setMinAcceptedVersion(newMinVersion: number): void {
    if (newMinVersion < this.minAcceptedVersion) {
      throw new Error(
        `Cannot downgrade minAcceptedVersion from ${this.minAcceptedVersion} to ${newMinVersion}`,
      );
    }
    this.minAcceptedVersion = newMinVersion;
  }

  getMinAcceptedVersion(): number {
    return this.minAcceptedVersion;
  }

  evaluateEnvelope(
    envelopeHex: string,
    nowSecs: number = Math.floor(Date.now() / 1000),
  ): CompatibilityCheckResult {
    const decoded = decodeProofEnvelope(envelopeHex);
    if (!decoded.ok || !decoded.envelope) {
      return {
        compatible: false,
        errorCode: 'ENVELOPE_DECODE_FAILED',
        diagnostic: decoded.diagnostic ?? 'Envelope decode failed',
      };
    }

    const { version, proofType } = decoded.envelope.header;

    if (version < this.minAcceptedVersion) {
      return {
        compatible: false,
        version,
        proofType,
        errorCode: 'VERSION_BELOW_MINIMUM',
        diagnostic: `Proof version ${version} is below minimum accepted version ${this.minAcceptedVersion}`,
      };
    }

    const entry = this.entries.get(version);
    if (!entry || entry.status === 'unregistered') {
      return {
        compatible: false,
        version,
        proofType,
        errorCode: 'VERSION_UNREGISTERED',
        diagnostic: `Proof version ${version} is not registered`,
      };
    }

    if (entry.status === 'sunset') {
      return {
        compatible: false,
        version,
        proofType,
        errorCode: 'VERSION_SUNSET',
        diagnostic: `Proof version ${version} has been sunset`,
      };
    }

    let deprecatedWarning = false;
    if (entry.status === 'deprecated') {
      if (
        entry.deprecationDeadlineSecs === undefined ||
        nowSecs > entry.deprecationDeadlineSecs
      ) {
        return {
          compatible: false,
          version,
          proofType,
          errorCode: 'VERSION_GRACE_EXPIRED',
          diagnostic: `Deprecated proof version ${version} grace period expired at ${entry.deprecationDeadlineSecs}`,
        };
      }
      deprecatedWarning = true;
    }

    if (!entry.supportedProofTypes.includes(proofType)) {
      return {
        compatible: false,
        version,
        proofType,
        errorCode: 'PROOF_TYPE_UNSUPPORTED',
        diagnostic: `Proof type ${proofType} is not supported by version ${version}`,
      };
    }

    return {
      compatible: true,
      version,
      proofType,
      deprecatedWarning,
    };
  }
}
