export type SchemaVersionErrorCode = 'INVALID_VERSION' | 'UNKNOWN_VERSION' | 'DEPRECATED_VERSION';

export class SchemaVersionError extends Error {
  constructor(readonly code: SchemaVersionErrorCode, message: string) {
    super(`${code}: ${message}`);
  }
}

export interface SchemaVersionPolicy {
  /** Versions accepted without warning. */
  supported: readonly number[];
  /**
   * Versions still understood but being retired. They are accepted until
   * `rejectFrom` (ms since epoch) and rejected from then on.
   */
  deprecated?: readonly { version: number; rejectFrom: number }[];
}

export type SchemaVersionStatus = 'supported' | 'deprecated';

/**
 * #1604: a payload is only processed when its schema version is one this
 * deployment knows. Unknown versions and deprecated versions past their cut-off
 * are rejected before any bridge state is read or changed.
 */
export function checkSchemaVersion(
  version: unknown,
  policy: SchemaVersionPolicy,
  now = Date.now()
): SchemaVersionStatus {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new SchemaVersionError('INVALID_VERSION', 'schema version must be a non-negative integer');
  }
  if (policy.supported.includes(version)) return 'supported';

  const retiring = policy.deprecated?.find((d) => d.version === version);
  if (retiring) {
    if (now >= retiring.rejectFrom) {
      throw new SchemaVersionError('DEPRECATED_VERSION', `schema version ${version} is no longer accepted`);
    }
    return 'deprecated';
  }
  throw new SchemaVersionError('UNKNOWN_VERSION', `schema version ${version} is not supported`);
}
