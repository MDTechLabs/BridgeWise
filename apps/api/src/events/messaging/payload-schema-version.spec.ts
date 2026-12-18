import { checkSchemaVersion, SchemaVersionError, SchemaVersionPolicy } from './payload-schema-version';

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as SchemaVersionError).code;
  }
  return undefined;
};

describe('checkSchemaVersion', () => {
  const policy: SchemaVersionPolicy = { supported: [2, 3], deprecated: [{ version: 1, rejectFrom: 1000 }] };

  it('accepts supported versions', () => {
    expect(checkSchemaVersion(3, policy)).toBe('supported');
  });

  it('accepts a deprecated version until its cut-off, then rejects it', () => {
    expect(checkSchemaVersion(1, policy, 999)).toBe('deprecated');
    expect(codeOf(() => checkSchemaVersion(1, policy, 1000))).toBe('DEPRECATED_VERSION');
  });

  it('rejects versions it does not know', () => {
    expect(codeOf(() => checkSchemaVersion(4, policy))).toBe('UNKNOWN_VERSION');
    expect(codeOf(() => checkSchemaVersion(0, policy))).toBe('UNKNOWN_VERSION');
  });

  it('rejects versions that are not non-negative integers', () => {
    for (const bad of [undefined, null, '2', 2.5, -1, Number.NaN]) {
      expect(codeOf(() => checkSchemaVersion(bad, policy))).toBe('INVALID_VERSION');
    }
  });
});
