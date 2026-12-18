// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Shared canonical message struct verified across all proof format versions.
struct VersionedMessage {
    bytes32 messageId;
    uint256 sourceChainId;
    uint256 targetChainId;
    uint64 sourceBlockNumber;
    address sender;
    address recipient;
    address token;
    uint256 amount;
    uint256 nonce;
    uint256 deadline;
    bytes32 payloadHash;
}

/// @notice Read-only validator set interface exposed by `VersionedProofVerifier` to adapters.
interface IValidatorSetView {
    function isValidator(address account) external view returns (bool);
    function quorumThreshold() external view returns (uint32);
}

/// @notice Interface implemented by version-specific proof format verifier adapters.
interface IProofFormatAdapter {
    /// @notice Exact proof format version supported by this adapter.
    function proofFormatVersion() external view returns (uint16);

    /// @notice Returns true if this adapter handles `proofType`.
    function supportsProofType(uint8 proofType) external view returns (bool);

    /// @notice Verifies version-specific proof payload against `message` and the
    ///         bridge's active validator set. Reverts on any verification failure.
    /// @return proofDigest The canonical digest verified by this adapter.
    function verifyProofPayload(
        address verifyingBridge,
        VersionedMessage calldata message,
        uint8 proofType,
        uint8 flags,
        bytes calldata proofPayload
    ) external view returns (bytes32 proofDigest);
}

/// @title VersionedProofVerifier
/// @notice Proof-format versioning registry and verifier router for BridgeWise.
/// @dev Security properties:
///      - Enforces a canonical 12-byte proof envelope header:
///        `magic (bytes4 "BWPF") || version (uint16) || proofType (uint8) || flags (uint8) || payloadLength (uint32) || payload`.
///      - Rejects truncated envelopes, trailing garbage bytes, unknown magic bytes,
///        and non-zero reserved flag bits.
///      - Enforces explicit version lifecycle (`Active`, `Deprecated` with grace deadline,
///        `Sunset`) and `minAcceptedVersion` floor to prevent downgrade attacks.
///      - Validates adapter handshake (`adapter.proofFormatVersion() == version`) on
///        registration so mismatched verifiers cannot be attached.
///      - Shares persistent `consumedMessages` and monotonic `expectedNonce` across ALL
///        proof versions so an in-flight message cannot be replayed across V1/V2 during
///        verifier upgrades or rotations.
///      - Enforces independent source-chain finality (`finalizedSourceBlock[sourceChainId]`)
///        and zero accounting mutation on any verification failure.
contract VersionedProofVerifier is IValidatorSetView {
    // =========================================================================
    // Constants
    // =========================================================================

    /// @dev ASCII "BWPF" (BridgeWise Proof Format).
    bytes4 public constant ENVELOPE_MAGIC = 0x42575046;
    uint256 public constant ENVELOPE_HEADER_BYTES = 12;
    uint8 public constant ALLOWED_FLAGS_MASK = 0x01; // bit 0 = strict finality hint
    uint32 public constant MAX_CHAINS = 32;
    uint32 public constant MAX_VALIDATORS = 32;
    uint256 public constant MAX_DATA_BYTES = 16_384;

    // =========================================================================
    // Types
    // =========================================================================

    enum VersionStatus {
        Unregistered,
        Active,
        Deprecated,
        Sunset
    }

    struct ProofVersionConfig {
        VersionStatus status;
        address adapter;
        uint64 registeredAt;
        uint64 deprecationDeadline;
    }

    struct ParsedEnvelope {
        uint16 version;
        uint8 proofType;
        uint8 flags;
        uint32 payloadLength;
    }

    struct ValidationResult {
        bytes32 canonicalMessageId;
        uint16 version;
        uint8 proofType;
        bytes32 proofDigest;
        bool deprecatedUsed;
    }

    // =========================================================================
    // Storage
    // =========================================================================

    address public admin;
    address public guardian;
    bool public paused;

    uint32 public validatorCount;
    uint32 public override quorumThreshold;
    mapping(address => bool) public override isValidator;
    mapping(address => bool) public isCheckpointAttester;

    uint32 public configuredChainCount;
    mapping(uint256 => bool) public isSourceChainEnabled;
    mapping(uint256 => uint32) public requiredConfirmations;
    mapping(uint256 => uint64) public finalizedSourceBlock;

    /// @notice Minimum proof version accepted (prevents downgrade attacks).
    uint16 public minAcceptedVersion;
    uint16 public latestActiveVersion;
    mapping(uint16 => ProofVersionConfig) private _versions;

    /// @notice Shared replay protection across all proof format versions.
    mapping(bytes32 => bool) public consumedMessages;
    mapping(uint256 => mapping(address => uint256)) public expectedNonce;

    /// @notice Accounting counters (never mutated on failed verification).
    uint256 public totalVerifiedMessages;
    mapping(uint16 => uint256) public verifiedCountByVersion;
    mapping(uint256 => uint256) public verifiedVolumeByChain;

    // =========================================================================
    // Events
    // =========================================================================

    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event PausedStateChanged(bool paused, address indexed actor);
    event CheckpointAttesterUpdated(address indexed attester, bool allowed);
    event ValidatorUpdated(address indexed validator, bool active, uint32 newValidatorCount);
    event QuorumThresholdUpdated(uint32 previousThreshold, uint32 newThreshold);
    event SourceChainConfigured(uint256 indexed sourceChainId, bool enabled, uint32 confirmations);
    event FinalizedSourceBlockUpdated(
        uint256 indexed sourceChainId,
        uint64 previousBlock,
        uint64 newBlock,
        address indexed attester
    );
    event ProofVersionRegistered(uint16 indexed version, address indexed adapter);
    event ProofVersionAdapterRotated(uint16 indexed version, address indexed previousAdapter, address indexed newAdapter);
    event ProofVersionDeprecated(uint16 indexed version, uint64 deprecationDeadline);
    event ProofVersionSunset(uint16 indexed version);
    event MinAcceptedVersionUpdated(uint16 previousMinVersion, uint16 newMinVersion);
    event DeprecatedProofVersionUsed(bytes32 indexed messageId, uint16 indexed version, uint64 deprecationDeadline);
    event VersionedProofVerified(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        uint16 indexed proofVersion,
        uint8 proofType,
        bytes32 proofDigest,
        address sender,
        uint256 amount,
        uint256 nonce
    );

    // =========================================================================
    // Errors
    // =========================================================================

    error UnauthorizedAdmin();
    error UnauthorizedGuardian();
    error UnauthorizedAttester();
    error ContractPaused();
    error ZeroAddress();
    error ZeroAmount();
    error InvalidChainId();
    error ChainDisabled(uint256 sourceChainId);
    error TooManyChains();
    error TooManyValidators();
    error InvalidQuorumThreshold();
    error InvalidConfirmations();
    error NonMonotonicFinalizedBlock(uint64 currentBlock, uint64 suppliedBlock);
    error InvalidProofVersion(uint16 version);
    error ProofVersionAlreadyRegistered(uint16 version);
    error ProofVersionNotRegistered(uint16 version);
    error AdapterVersionMismatch(uint16 expectedVersion, uint16 reportedVersion);
    error InvalidDeprecationDeadline(uint64 deadline, uint64 currentTimestamp);
    error MinVersionDowngradeNotAllowed(uint16 currentMin, uint16 suppliedMin);
    error EnvelopeTooShort(uint256 length, uint256 minimumLength);
    error InvalidEnvelopeMagic(bytes4 expectedMagic, bytes4 actualMagic);
    error ReservedEnvelopeFlagsSet(uint8 flags);
    error EnvelopePayloadLengthMismatch(uint32 declaredLength, uint256 actualLength);
    error ProofVersionBelowMinimum(uint16 suppliedVersion, uint16 minAcceptedVersion);
    error ProofVersionUnsupported(uint16 version, VersionStatus status);
    error ProofVersionGraceExpired(uint16 version, uint64 deprecationDeadline, uint64 currentTimestamp);
    error ProofTypeUnsupported(uint16 version, uint8 proofType);
    error TargetChainMismatch(uint256 expectedChainId, uint256 suppliedChainId);
    error PayloadTooLarge(uint256 length, uint256 maxLength);
    error PayloadHashMismatch(bytes32 expectedHash, bytes32 suppliedHash);
    error MessageIdMismatch(bytes32 expectedMessageId, bytes32 suppliedMessageId);
    error MessageAlreadyConsumed(bytes32 messageId);
    error InvalidNonce(uint256 expected, uint256 supplied);
    error MessageExpired(uint256 deadline, uint256 currentTimestamp);
    error ZeroSourceBlockNumber();
    error SourceBlockNotFinalized(uint64 sourceBlockNumber, uint64 finalizedBlock, uint32 requiredConfirmations);

    // =========================================================================
    // Modifiers
    // =========================================================================

    modifier onlyAdmin() {
        if (msg.sender != admin) revert UnauthorizedAdmin();
        _;
    }

    modifier onlyGuardianOrAdmin() {
        if (msg.sender != guardian && msg.sender != admin) revert UnauthorizedGuardian();
        _;
    }

    modifier onlyAttester() {
        if (!isCheckpointAttester[msg.sender]) revert UnauthorizedAttester();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    // =========================================================================
    // Constructor
    // =========================================================================

    constructor(
        address initialAdmin,
        address initialGuardian,
        address[] memory initialValidators,
        uint32 initialQuorumThreshold
    ) {
        if (initialAdmin == address(0) || initialGuardian == address(0)) revert ZeroAddress();
        if (initialValidators.length == 0 || initialValidators.length > MAX_VALIDATORS) {
            revert TooManyValidators();
        }
        if (initialQuorumThreshold == 0 || initialQuorumThreshold > initialValidators.length) {
            revert InvalidQuorumThreshold();
        }

        admin = initialAdmin;
        guardian = initialGuardian;
        minAcceptedVersion = 1;
        emit AdminTransferred(address(0), initialAdmin);
        emit GuardianUpdated(address(0), initialGuardian);

        for (uint256 i = 0; i < initialValidators.length; i++) {
            address val = initialValidators[i];
            if (val == address(0)) revert ZeroAddress();
            if (!isValidator[val]) {
                isValidator[val] = true;
                validatorCount += 1;
                emit ValidatorUpdated(val, true, validatorCount);
            }
        }

        if (initialQuorumThreshold > validatorCount) revert InvalidQuorumThreshold();
        quorumThreshold = initialQuorumThreshold;
        emit QuorumThresholdUpdated(0, initialQuorumThreshold);
    }

    // =========================================================================
    // Governance, Validator & Chain Configuration
    // =========================================================================

    function pause() external onlyGuardianOrAdmin {
        paused = true;
        emit PausedStateChanged(true, msg.sender);
    }

    function unpause() external onlyAdmin {
        paused = false;
        emit PausedStateChanged(false, msg.sender);
    }

    function setCheckpointAttester(address attester, bool allowed) external onlyAdmin {
        if (attester == address(0)) revert ZeroAddress();
        isCheckpointAttester[attester] = allowed;
        emit CheckpointAttesterUpdated(attester, allowed);
    }

    function setValidator(address validator, bool active) external onlyAdmin {
        if (validator == address(0)) revert ZeroAddress();
        bool currentlyActive = isValidator[validator];
        if (currentlyActive == active) return;

        if (active) {
            if (validatorCount >= MAX_VALIDATORS) revert TooManyValidators();
            isValidator[validator] = true;
            validatorCount += 1;
        } else {
            if (validatorCount - 1 < quorumThreshold) revert InvalidQuorumThreshold();
            isValidator[validator] = false;
            validatorCount -= 1;
        }
        emit ValidatorUpdated(validator, active, validatorCount);
    }

    function setQuorumThreshold(uint32 newThreshold) external onlyAdmin {
        if (newThreshold == 0 || newThreshold > validatorCount) revert InvalidQuorumThreshold();
        uint32 prev = quorumThreshold;
        quorumThreshold = newThreshold;
        emit QuorumThresholdUpdated(prev, newThreshold);
    }

    function configureSourceChain(
        uint256 sourceChainId,
        bool enabled,
        uint32 confirmations
    ) external onlyAdmin {
        if (sourceChainId == 0 || sourceChainId == block.chainid) revert InvalidChainId();
        if (confirmations == 0 || confirmations > 1024) revert InvalidConfirmations();
        if (!isSourceChainEnabled[sourceChainId] && enabled) {
            if (configuredChainCount >= MAX_CHAINS) revert TooManyChains();
            configuredChainCount += 1;
        }
        isSourceChainEnabled[sourceChainId] = enabled;
        requiredConfirmations[sourceChainId] = confirmations;
        emit SourceChainConfigured(sourceChainId, enabled, confirmations);
    }

    function updateFinalizedSourceBlock(
        uint256 sourceChainId,
        uint64 newFinalizedBlock
    ) external onlyAttester whenNotPaused {
        if (!isSourceChainEnabled[sourceChainId]) revert ChainDisabled(sourceChainId);
        uint64 current = finalizedSourceBlock[sourceChainId];
        if (newFinalizedBlock <= current) {
            revert NonMonotonicFinalizedBlock(current, newFinalizedBlock);
        }
        finalizedSourceBlock[sourceChainId] = newFinalizedBlock;
        emit FinalizedSourceBlockUpdated(sourceChainId, current, newFinalizedBlock, msg.sender);
    }

    // =========================================================================
    // Proof Format Version Registry Management
    // =========================================================================

    /// @notice Register a new proof format version with its verifier adapter.
    /// @dev Verifies the adapter's self-reported `proofFormatVersion()` matches `version`.
    function registerProofVersion(uint16 version, address adapter) external onlyAdmin {
        if (version == 0) revert InvalidProofVersion(version);
        if (adapter == address(0)) revert ZeroAddress();
        if (_versions[version].status != VersionStatus.Unregistered) {
            revert ProofVersionAlreadyRegistered(version);
        }

        uint16 reported = IProofFormatAdapter(adapter).proofFormatVersion();
        if (reported != version) {
            revert AdapterVersionMismatch(version, reported);
        }

        _versions[version] = ProofVersionConfig({
            status: VersionStatus.Active,
            adapter: adapter,
            registeredAt: uint64(block.timestamp),
            deprecationDeadline: 0
        });

        if (version > latestActiveVersion) {
            latestActiveVersion = version;
        }

        emit ProofVersionRegistered(version, adapter);
    }

    /// @notice Rotate the verifier adapter for an existing Active or Deprecated version.
    function rotateProofVersionAdapter(uint16 version, address newAdapter) external onlyAdmin {
        if (newAdapter == address(0)) revert ZeroAddress();
        ProofVersionConfig storage cfg = _versions[version];
        if (cfg.status != VersionStatus.Active && cfg.status != VersionStatus.Deprecated) {
            revert ProofVersionUnsupported(version, cfg.status);
        }

        uint16 reported = IProofFormatAdapter(newAdapter).proofFormatVersion();
        if (reported != version) {
            revert AdapterVersionMismatch(version, reported);
        }

        address prev = cfg.adapter;
        cfg.adapter = newAdapter;
        emit ProofVersionAdapterRotated(version, prev, newAdapter);
    }

    /// @notice Deprecate a proof version with an explicit grace deadline for in-flight messages.
    function deprecateProofVersion(uint16 version, uint64 deprecationDeadline) external onlyAdmin {
        ProofVersionConfig storage cfg = _versions[version];
        if (cfg.status != VersionStatus.Active) {
            revert ProofVersionUnsupported(version, cfg.status);
        }
        if (deprecationDeadline <= uint64(block.timestamp)) {
            revert InvalidDeprecationDeadline(deprecationDeadline, uint64(block.timestamp));
        }

        cfg.status = VersionStatus.Deprecated;
        cfg.deprecationDeadline = deprecationDeadline;
        emit ProofVersionDeprecated(version, deprecationDeadline);
    }

    /// @notice Permanently sunset a proof version so no further proofs using it are accepted.
    function sunsetProofVersion(uint16 version) external onlyAdmin {
        ProofVersionConfig storage cfg = _versions[version];
        if (cfg.status == VersionStatus.Unregistered) {
            revert ProofVersionNotRegistered(version);
        }
        cfg.status = VersionStatus.Sunset;
        emit ProofVersionSunset(version);
    }

    /// @notice Monotonically raise the minimum accepted proof version (blocks downgrades).
    function setMinAcceptedVersion(uint16 newMinVersion) external onlyAdmin {
        if (newMinVersion < minAcceptedVersion) {
            revert MinVersionDowngradeNotAllowed(minAcceptedVersion, newMinVersion);
        }
        if (_versions[newMinVersion].status != VersionStatus.Active) {
            revert ProofVersionUnsupported(newMinVersion, _versions[newMinVersion].status);
        }
        uint16 prev = minAcceptedVersion;
        minAcceptedVersion = newMinVersion;
        emit MinAcceptedVersionUpdated(prev, newMinVersion);
    }

    // =========================================================================
    // Envelope Parsing & Views
    // =========================================================================

    function getProofVersionConfig(
        uint16 version
    ) external view returns (ProofVersionConfig memory) {
        return _versions[version];
    }

    function deriveMessageId(
        uint256 sourceChainId,
        uint256 targetChainId,
        address sender,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce));
    }

    /// @notice Deterministically parses and validates the 12-byte canonical proof envelope header.
    function parseEnvelopeHeader(
        bytes calldata envelope
    ) public pure returns (ParsedEnvelope memory parsed) {
        if (envelope.length < ENVELOPE_HEADER_BYTES) {
            revert EnvelopeTooShort(envelope.length, ENVELOPE_HEADER_BYTES);
        }

        bytes4 magic;
        uint16 version;
        uint8 proofType;
        uint8 flags;
        uint32 payloadLength;

        assembly {
            let offset := envelope.offset
            let word := calldataload(offset)
            magic := and(word, 0xffffffff00000000000000000000000000000000000000000000000000000000)
            version := and(shr(208, word), 0xffff)
            proofType := and(shr(200, word), 0xff)
            flags := and(shr(192, word), 0xff)
            payloadLength := and(shr(160, word), 0xffffffff)
        }

        if (magic != ENVELOPE_MAGIC) {
            revert InvalidEnvelopeMagic(ENVELOPE_MAGIC, magic);
        }
        if ((flags & ~ALLOWED_FLAGS_MASK) != 0) {
            revert ReservedEnvelopeFlagsSet(flags);
        }

        uint256 actualPayloadLen = envelope.length - ENVELOPE_HEADER_BYTES;
        if (actualPayloadLen != uint256(payloadLength)) {
            revert EnvelopePayloadLengthMismatch(payloadLength, actualPayloadLen);
        }

        parsed = ParsedEnvelope({
            version: version,
            proofType: proofType,
            flags: flags,
            payloadLength: payloadLength
        });
    }

    function isVersionCurrentlyAccepted(uint16 version) public view returns (bool) {
        if (version < minAcceptedVersion) return false;
        ProofVersionConfig storage cfg = _versions[version];
        if (cfg.status == VersionStatus.Active) return true;
        if (cfg.status == VersionStatus.Deprecated) {
            return uint64(block.timestamp) <= cfg.deprecationDeadline;
        }
        return false;
    }

    function verifyVersionedProofView(
        VersionedMessage calldata message,
        bytes calldata data,
        bytes calldata proofEnvelope
    )
        external
        view
        returns (
            bytes32 verifiedMessageId,
            uint16 proofVersion,
            uint8 proofType,
            bytes32 proofDigest
        )
    {
        ValidationResult memory res = _validate(message, data, proofEnvelope);
        return (res.canonicalMessageId, res.version, res.proofType, res.proofDigest);
    }

    // =========================================================================
    // Core Versioned Proof Verification Entry Point
    // =========================================================================

    function verifyAndConsume(
        VersionedMessage calldata message,
        bytes calldata data,
        bytes calldata proofEnvelope
    ) external whenNotPaused returns (bytes32 verifiedMessageId, uint16 proofVersion) {
        ValidationResult memory res = _validate(message, data, proofEnvelope);
        verifiedMessageId = res.canonicalMessageId;
        proofVersion = res.version;

        // Effects (CEI)
        consumedMessages[verifiedMessageId] = true;
        expectedNonce[message.sourceChainId][message.sender] = message.nonce + 1;
        totalVerifiedMessages += 1;
        verifiedCountByVersion[proofVersion] += 1;
        verifiedVolumeByChain[message.sourceChainId] += message.amount;

        if (res.deprecatedUsed) {
            emit DeprecatedProofVersionUsed(
                verifiedMessageId,
                proofVersion,
                _versions[proofVersion].deprecationDeadline
            );
        }

        emit VersionedProofVerified(
            verifiedMessageId,
            message.sourceChainId,
            proofVersion,
            res.proofType,
            res.proofDigest,
            message.sender,
            message.amount,
            message.nonce
        );
    }

    // =========================================================================
    // Internal Validation
    // =========================================================================

    function _validate(
        VersionedMessage calldata message,
        bytes calldata data,
        bytes calldata proofEnvelope
    ) internal view returns (ValidationResult memory res) {
        // 1. Parse and validate canonical envelope header
        ParsedEnvelope memory env = parseEnvelopeHeader(proofEnvelope);
        res.version = env.version;
        res.proofType = env.proofType;

        if (res.version < minAcceptedVersion) {
            revert ProofVersionBelowMinimum(res.version, minAcceptedVersion);
        }

        ProofVersionConfig storage cfg = _versions[res.version];
        if (cfg.status == VersionStatus.Deprecated) {
            if (uint64(block.timestamp) > cfg.deprecationDeadline) {
                revert ProofVersionGraceExpired(
                    res.version,
                    cfg.deprecationDeadline,
                    uint64(block.timestamp)
                );
            }
            res.deprecatedUsed = true;
        } else if (cfg.status != VersionStatus.Active) {
            revert ProofVersionUnsupported(res.version, cfg.status);
        }

        // 2-4. Domain, message, replay, nonce & independent finality checks
        res.canonicalMessageId = _validateMessageAndFinality(message, data);

        // 5. Dispatch proof payload to versioned adapter
        IProofFormatAdapter adapter = IProofFormatAdapter(cfg.adapter);
        if (!adapter.supportsProofType(res.proofType)) {
            revert ProofTypeUnsupported(res.version, res.proofType);
        }

        res.proofDigest = adapter.verifyProofPayload(
            address(this),
            message,
            res.proofType,
            env.flags,
            proofEnvelope[ENVELOPE_HEADER_BYTES:]
        );
    }

    function _validateMessageAndFinality(
        VersionedMessage calldata message,
        bytes calldata data
    ) internal view returns (bytes32 canonicalMessageId) {
        if (message.targetChainId != block.chainid) {
            revert TargetChainMismatch(block.chainid, message.targetChainId);
        }
        if (message.sourceChainId == 0 || message.sourceChainId == block.chainid) {
            revert InvalidChainId();
        }
        if (!isSourceChainEnabled[message.sourceChainId]) {
            revert ChainDisabled(message.sourceChainId);
        }
        if (message.sender == address(0) || message.recipient == address(0)) revert ZeroAddress();
        if (message.amount == 0) revert ZeroAmount();
        if (data.length > MAX_DATA_BYTES) revert PayloadTooLarge(data.length, MAX_DATA_BYTES);

        bytes32 computedPayloadHash = keccak256(data);
        if (computedPayloadHash != message.payloadHash) {
            revert PayloadHashMismatch(computedPayloadHash, message.payloadHash);
        }

        canonicalMessageId = deriveMessageId(
            message.sourceChainId,
            message.targetChainId,
            message.sender,
            message.nonce
        );
        if (canonicalMessageId != message.messageId) {
            revert MessageIdMismatch(canonicalMessageId, message.messageId);
        }

        if (consumedMessages[canonicalMessageId]) {
            revert MessageAlreadyConsumed(canonicalMessageId);
        }
        uint256 expected = expectedNonce[message.sourceChainId][message.sender];
        if (message.nonce != expected) {
            revert InvalidNonce(expected, message.nonce);
        }
        if (block.timestamp >= message.deadline) {
            revert MessageExpired(message.deadline, block.timestamp);
        }

        if (message.sourceBlockNumber == 0) revert ZeroSourceBlockNumber();
        uint64 finalizedBlock = finalizedSourceBlock[message.sourceChainId];
        uint32 reqConfs = requiredConfirmations[message.sourceChainId];
        if (
            finalizedBlock < message.sourceBlockNumber ||
            (finalizedBlock - message.sourceBlockNumber) < reqConfs
        ) {
            revert SourceBlockNotFinalized(message.sourceBlockNumber, finalizedBlock, reqConfs);
        }
    }
}
