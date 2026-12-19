import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  decodeProofEnvelope,
  encodeProofEnvelope,
  ProofVersionCompatibilityRegistry,
} from '../index';

const vectorsPath = resolve(
  __dirname,
  '../../../../../test/bridge/proof-versioning/vectors/proof-versioning-vectors.json',
);
const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));

describe('Proof Format Versioning & Cross-Language Compatibility (#1625)', () => {
  it('encodes and decodes all shared cross-language valid vectors identically to Solidity', () => {
    for (const v of vectors.validEnvelopes) {
      const encoded = encodeProofEnvelope({
        version: v.version,
        proofType: v.proofType,
        flags: v.flags,
        payload: v.payload,
      });
      expect(encoded).toBe(v.encoded);

      const decoded = decodeProofEnvelope(v.encoded);
      expect(decoded.ok).toBe(true);
      expect(decoded.envelope?.header.version).toBe(v.version);
      expect(decoded.envelope?.header.proofType).toBe(v.proofType);
      expect(decoded.envelope?.header.flags).toBe(v.flags);
      expect(decoded.envelope?.payload).toBe(v.payload);
    }
  });

  it('rejects all shared cross-language malformed envelope vectors', () => {
    for (const m of vectors.malformedEnvelopes) {
      const decoded = decodeProofEnvelope(m.encoded);
      expect(decoded.ok).toBe(false);
      expect(decoded.errorCode).toBe(m.expectedTsError);
    }
  });

  it('enforces compatibility matrix for active, deprecated grace, expired grace, sunset, and minAcceptedVersion', () => {
    const registry = new ProofVersionCompatibilityRegistry(
      [
        {
          version: 1,
          status: 'deprecated',
          supportedProofTypes: [1],
          deprecationDeadlineSecs: 1_700_000_500,
        },
        {
          version: 2,
          status: 'active',
          supportedProofTypes: [1, 2],
        },
        {
          version: 3,
          status: 'sunset',
          supportedProofTypes: [1],
        },
      ],
      1,
    );

    const v1Env = encodeProofEnvelope({
      version: 1,
      proofType: 1,
      flags: 0,
      payload: '0x1234',
    });
    const v2Env = encodeProofEnvelope({
      version: 2,
      proofType: 2,
      flags: 1,
      payload: '0x1234',
    });
    const v3Env = encodeProofEnvelope({
      version: 3,
      proofType: 1,
      flags: 0,
      payload: '0x1234',
    });

    // V1 inside grace window -> compatible with warning
    const v1Grace = registry.evaluateEnvelope(v1Env, 1_700_000_400);
    expect(v1Grace.compatible).toBe(true);
    expect(v1Grace.deprecatedWarning).toBe(true);

    // V1 after grace window -> rejected
    const v1Expired = registry.evaluateEnvelope(v1Env, 1_700_000_600);
    expect(v1Expired.compatible).toBe(false);
    expect(v1Expired.errorCode).toBe('VERSION_GRACE_EXPIRED');

    // V2 active -> compatible without warning
    const v2Ok = registry.evaluateEnvelope(v2Env, 1_700_000_600);
    expect(v2Ok.compatible).toBe(true);
    expect(v2Ok.deprecatedWarning).toBe(false);

    // V3 sunset -> rejected
    const v3Sunset = registry.evaluateEnvelope(v3Env, 1_700_000_600);
    expect(v3Sunset.compatible).toBe(false);
    expect(v3Sunset.errorCode).toBe('VERSION_SUNSET');

    // Unsupported proofType on V1 -> rejected
    const v1BadType = encodeProofEnvelope({
      version: 1,
      proofType: 2,
      flags: 0,
      payload: '0x1234',
    });
    expect(
      registry.evaluateEnvelope(v1BadType, 1_700_000_400).errorCode,
    ).toBe('PROOF_TYPE_UNSUPPORTED');

    // Raise minAcceptedVersion -> blocks downgrade
    registry.setMinAcceptedVersion(2);
    expect(() => registry.setMinAcceptedVersion(1)).toThrow();
    expect(registry.evaluateEnvelope(v1Env, 1_700_000_400).errorCode).toBe(
      'VERSION_BELOW_MINIMUM',
    );
  });
});
