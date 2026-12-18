// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal interface for the mint/release target gated by SourceBlockFinalityGate.
interface IBridgeMintReleaseTarget {
    function mint(
        bytes32 messageId,
        address token,
        address recipient,
        uint256 amount
    ) external;

    function release(
        bytes32 messageId,
        address token,
        address recipient,
        uint256 amount
    ) external;
}

/// @title SourceBlockFinalityGate
/// @notice Enforces independent source-chain block finality verification before
///         authorizing any cross-chain token mint or escrow release.
/// @dev Security properties:
///      - Relayer-supplied finality claims are NEVER trusted without independent
///        on-chain finality evidence (`finalizedCheckpoint[sourceChainId]`).
///      - Checkpoints can be updated by an authorized finality attester OR directly
///        via an EIP-712 validator quorum attestation (`submitSignedFinalityCheckpoint`),
///        enforcing strict block monotonicity and rejecting equivocating block hashes.
///      - Enforces per-chain confirmation depth (`latestFinalizedBlock - sourceBlockNumber >= requiredConfirmations`),
///        checkpoint freshness (`block.timestamp - checkpointTimestamp <= maxFinalityAgeSecs`),
///        and optional exact source block hash binding (`recordedBlockHash[sourceChainId][sourceBlockNumber]`).
///      - Enforces EIP-712 `BridgeWiseDomain` (fork-safe dynamic `block.chainid`),
///        strictly ascending active validator signatures with EIP-2 lower-half `s`,
///        persistent replay protection (`consumedMessages`), and monotonic per-sender nonces.
///      - Strict CEI guarantees failed finality or signature checks never mint, release,
///        or mutate bridge accounting.
contract SourceBlockFinalityGate {
    // =========================================================================
    // Constants & Versioning
    // =========================================================================

    uint256 public constant VERIFIER_VERSION = 1;
    uint32 public constant MAX_CHAINS = 32;
    uint32 public constant MAX_VALIDATORS = 32;
    uint32 public constant MIN_CONFIRMATIONS = 1;
    uint32 public constant MAX_CONFIRMATIONS = 1024;
    uint64 public constant MIN_FINALITY_AGE_SECS = 30;
    uint64 public constant MAX_FINALITY_AGE_SECS = 7 days;
    uint256 public constant MAX_PAYLOAD_BYTES = 16_384;

    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    bytes32 public constant FINALITY_TRANSFER_TYPEHASH = keccak256(
        "FinalityBoundTransfer(bytes32 messageId,uint8 actionType,uint256 sourceChainId,uint256 targetChainId,uint64 sourceBlockNumber,bytes32 sourceBlockHash,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash,uint32 configVersion)"
    );

    bytes32 public constant FINALITY_CHECKPOINT_TYPEHASH = keccak256(
        "FinalityCheckpointAttestation(uint256 sourceChainId,uint256 targetChainId,uint64 blockNumber,bytes32 blockHash,uint64 checkpointTimestamp)"
    );

    // =========================================================================
    // Types
    // =========================================================================

    enum ActionType {
        Mint,
        Release
    }

    struct FinalityPolicy {
        bool enabled;
        uint32 configVersion;
        uint32 requiredConfirmations;
        uint64 maxFinalityAgeSecs;
        bool requireBlockHashMatch;
    }

    struct FinalizedCheckpoint {
        uint64 blockNumber;
        bytes32 blockHash;
        uint64 checkpointTimestamp;
        uint64 recordedAt;
    }

    struct FinalityBoundTransfer {
        bytes32 messageId;
        ActionType actionType;
        uint256 sourceChainId;
        uint256 targetChainId;
        uint64 sourceBlockNumber;
        bytes32 sourceBlockHash;
        address sender;
        address recipient;
        address token;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
        bytes32 payloadHash;
    }

    // =========================================================================
    // Storage
    // =========================================================================

    address public admin;
    address public guardian;
    bool public paused;
    IBridgeMintReleaseTarget public mintReleaseTarget;

    uint32 public validatorCount;
    uint32 public quorumThreshold;
    mapping(address => bool) public isValidator;
    mapping(address => bool) public isFinalityAttester;

    uint32 public configuredChainCount;
    mapping(uint256 => bool) public isChainRegistered;
    mapping(uint256 => FinalityPolicy) private _finalityPolicies;

    /// @notice Latest independently finalized checkpoint per source chain.
    mapping(uint256 => FinalizedCheckpoint) private _latestCheckpoints;

    /// @notice Historical independently attested block hashes per (sourceChainId, blockNumber).
    mapping(uint256 => mapping(uint64 => bytes32)) public recordedBlockHash;

    /// @notice Persistent replay protection keyed by canonical `messageId`.
    mapping(bytes32 => bool) public consumedMessages;

    /// @notice Strictly monotonic per-(sourceChainId, sender) expected nonce.
    mapping(uint256 => mapping(address => uint256)) public expectedNonce;

    /// @notice Accounting counters that MUST remain unchanged on failed verification.
    uint256 public totalExecutedTransfers;
    mapping(address => uint256) public totalMintedByToken;
    mapping(address => uint256) public totalReleasedByToken;

    // =========================================================================
    // Events
    // =========================================================================

    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event PausedStateChanged(bool paused, address indexed actor);
    event MintReleaseTargetUpdated(address indexed previousTarget, address indexed newTarget);
    event FinalityAttesterUpdated(address indexed attester, bool allowed);
    event ValidatorUpdated(address indexed validator, bool active, uint32 newValidatorCount);
    event QuorumThresholdUpdated(uint32 previousThreshold, uint32 newThreshold);
    event FinalityPolicyUpdated(
        uint256 indexed sourceChainId,
        bool enabled,
        uint32 configVersion,
        uint32 requiredConfirmations,
        uint64 maxFinalityAgeSecs,
        bool requireBlockHashMatch
    );
    event FinalizedCheckpointRecorded(
        uint256 indexed sourceChainId,
        uint64 indexed blockNumber,
        bytes32 blockHash,
        uint64 checkpointTimestamp,
        address indexed submitter
    );
    event FinalizedTransferExecuted(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        ActionType actionType,
        address indexed recipient,
        address token,
        uint256 amount,
        uint64 sourceBlockNumber,
        bytes32 sourceBlockHash,
        uint32 configVersion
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
    error ZeroBlockHash();
    error InvalidChainId();
    error ChainDisabled(uint256 sourceChainId);
    error InvalidFinalityPolicy();
    error TooManyChains();
    error TooManyValidators();
    error InvalidQuorumThreshold();
    error NonMonotonicFinalizedBlock(uint64 currentBlock, uint64 suppliedBlock);
    error EquivocatingBlockHash(uint256 sourceChainId, uint64 blockNumber, bytes32 existingHash, bytes32 suppliedHash);
    error FutureCheckpointTimestamp(uint64 checkpointTimestamp, uint64 currentTimestamp);
    error TargetChainMismatch(uint256 expectedChainId, uint256 suppliedChainId);
    error PayloadTooLarge(uint256 length, uint256 maxLength);
    error PayloadHashMismatch(bytes32 expectedHash, bytes32 suppliedHash);
    error MessageIdMismatch(bytes32 expectedMessageId, bytes32 suppliedMessageId);
    error MessageAlreadyConsumed(bytes32 messageId);
    error InvalidNonce(uint256 expected, uint256 supplied);
    error MessageExpired(uint256 deadline, uint256 currentTimestamp);
    error ZeroSourceBlockNumber();
    error SourceBlockNotFinalized(uint64 sourceBlockNumber, uint64 finalizedBlock, uint32 requiredConfirmations);
    error StaleFinalityCheckpoint(uint64 checkpointTimestamp, uint64 currentTimestamp, uint64 maxAgeSecs);
    error SourceBlockHashUnattested(uint256 sourceChainId, uint64 sourceBlockNumber);
    error SourceBlockHashMismatch(bytes32 attestedHash, bytes32 suppliedHash);
    error InvalidSignatureLength();
    error TooManySignatures(uint256 supplied, uint256 maxAllowed);
    error InvalidSignatureV(uint256 index, uint8 v);
    error MalleableSignatureS(uint256 index);
    error InvalidRecoveredSigner(uint256 index);
    error UnsortedOrDuplicateSigner(uint256 index);
    error QuorumNotMet(uint256 validSignatures, uint256 requiredThreshold);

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
        if (!isFinalityAttester[msg.sender]) revert UnauthorizedAttester();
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
        address initialTarget,
        address[] memory initialValidators,
        uint32 initialQuorumThreshold
    ) {
        if (
            initialAdmin == address(0) ||
            initialGuardian == address(0) ||
            initialTarget == address(0)
        ) revert ZeroAddress();
        if (initialValidators.length == 0 || initialValidators.length > MAX_VALIDATORS) {
            revert TooManyValidators();
        }
        if (initialQuorumThreshold == 0 || initialQuorumThreshold > initialValidators.length) {
            revert InvalidQuorumThreshold();
        }

        admin = initialAdmin;
        guardian = initialGuardian;
        mintReleaseTarget = IBridgeMintReleaseTarget(initialTarget);
        emit AdminTransferred(address(0), initialAdmin);
        emit GuardianUpdated(address(0), initialGuardian);
        emit MintReleaseTargetUpdated(address(0), initialTarget);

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
    // Governance & Operator Controls
    // =========================================================================

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        address prev = admin;
        admin = newAdmin;
        emit AdminTransferred(prev, newAdmin);
    }

    function setGuardian(address newGuardian) external onlyAdmin {
        if (newGuardian == address(0)) revert ZeroAddress();
        address prev = guardian;
        guardian = newGuardian;
        emit GuardianUpdated(prev, newGuardian);
    }

    function setMintReleaseTarget(address newTarget) external onlyAdmin {
        if (newTarget == address(0)) revert ZeroAddress();
        address prev = address(mintReleaseTarget);
        mintReleaseTarget = IBridgeMintReleaseTarget(newTarget);
        emit MintReleaseTargetUpdated(prev, newTarget);
    }

    function pause() external onlyGuardianOrAdmin {
        paused = true;
        emit PausedStateChanged(true, msg.sender);
    }

    function unpause() external onlyAdmin {
        paused = false;
        emit PausedStateChanged(false, msg.sender);
    }

    function setFinalityAttester(address attester, bool allowed) external onlyAdmin {
        if (attester == address(0)) revert ZeroAddress();
        isFinalityAttester[attester] = allowed;
        emit FinalityAttesterUpdated(attester, allowed);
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

    function setFinalityPolicy(
        uint256 sourceChainId,
        bool enabled,
        uint32 requiredConfirmations,
        uint64 maxFinalityAgeSecs,
        bool requireBlockHashMatch
    ) external onlyAdmin {
        if (sourceChainId == 0 || sourceChainId == block.chainid) revert InvalidChainId();
        if (
            requiredConfirmations < MIN_CONFIRMATIONS ||
            requiredConfirmations > MAX_CONFIRMATIONS ||
            maxFinalityAgeSecs < MIN_FINALITY_AGE_SECS ||
            maxFinalityAgeSecs > MAX_FINALITY_AGE_SECS
        ) {
            revert InvalidFinalityPolicy();
        }

        if (!isChainRegistered[sourceChainId]) {
            if (configuredChainCount >= MAX_CHAINS) revert TooManyChains();
            isChainRegistered[sourceChainId] = true;
            configuredChainCount += 1;
        }

        uint32 nextVersion = _finalityPolicies[sourceChainId].configVersion + 1;
        _finalityPolicies[sourceChainId] = FinalityPolicy({
            enabled: enabled,
            configVersion: nextVersion,
            requiredConfirmations: requiredConfirmations,
            maxFinalityAgeSecs: maxFinalityAgeSecs,
            requireBlockHashMatch: requireBlockHashMatch
        });

        emit FinalityPolicyUpdated(
            sourceChainId,
            enabled,
            nextVersion,
            requiredConfirmations,
            maxFinalityAgeSecs,
            requireBlockHashMatch
        );
    }

    // =========================================================================
    // Independent Finality Checkpoint Submission
    // =========================================================================

    /// @notice Record an attested finalized block checkpoint via an authorized finality attester.
    function recordFinalizedCheckpoint(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash,
        uint64 checkpointTimestamp
    ) external onlyAttester whenNotPaused {
        _recordCheckpoint(sourceChainId, blockNumber, blockHash, checkpointTimestamp);
    }

    /// @notice Permissionlessly submit a finalized block checkpoint authorized by the active
    ///         validator quorum over EIP-712 `FinalityCheckpointAttestation`.
    function submitSignedFinalityCheckpoint(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash,
        uint64 checkpointTimestamp,
        bytes calldata packedSignatures
    ) external whenNotPaused {
        if (!isChainRegistered[sourceChainId]) revert ChainDisabled(sourceChainId);
        bytes32 digest = computeCheckpointDigest(
            sourceChainId,
            blockNumber,
            blockHash,
            checkpointTimestamp
        );
        _verifyQuorumSignatures(digest, packedSignatures);
        _recordCheckpoint(sourceChainId, blockNumber, blockHash, checkpointTimestamp);
    }

    /// @notice Record a historical finalized block hash (strictly <= latest finalized block)
    ///         for exact block-hash verification of older finalized blocks.
    function recordHistoricalFinalizedBlockHash(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash
    ) external onlyAttester whenNotPaused {
        if (!isChainRegistered[sourceChainId]) revert ChainDisabled(sourceChainId);
        if (blockNumber == 0) revert ZeroSourceBlockNumber();
        if (blockHash == bytes32(0)) revert ZeroBlockHash();

        FinalizedCheckpoint storage latest = _latestCheckpoints[sourceChainId];
        if (blockNumber > latest.blockNumber) {
            revert SourceBlockNotFinalized(blockNumber, latest.blockNumber, 0);
        }

        bytes32 existing = recordedBlockHash[sourceChainId][blockNumber];
        if (existing != bytes32(0) && existing != blockHash) {
            revert EquivocatingBlockHash(sourceChainId, blockNumber, existing, blockHash);
        }
        recordedBlockHash[sourceChainId][blockNumber] = blockHash;
    }

    // =========================================================================
    // Canonical Derivation & Views
    // =========================================================================

    function getFinalityPolicy(uint256 sourceChainId) external view returns (FinalityPolicy memory) {
        return _finalityPolicies[sourceChainId];
    }

    function getLatestCheckpoint(
        uint256 sourceChainId
    ) external view returns (FinalizedCheckpoint memory) {
        return _latestCheckpoints[sourceChainId];
    }

    function deriveMessageId(
        uint256 sourceChainId,
        uint256 targetChainId,
        address sender,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce));
    }

    function domainSeparator(uint256 sourceChainId) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                BRIDGEWISE_DOMAIN_TYPEHASH,
                DOMAIN_NAME_HASH,
                DOMAIN_VERSION_HASH,
                sourceChainId,
                block.chainid,
                address(this)
            )
        );
    }

    function hashTransfer(
        FinalityBoundTransfer calldata transfer,
        uint32 configVersion
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                FINALITY_TRANSFER_TYPEHASH,
                transfer.messageId,
                uint8(transfer.actionType),
                transfer.sourceChainId,
                transfer.targetChainId,
                transfer.sourceBlockNumber,
                transfer.sourceBlockHash,
                transfer.sender,
                transfer.recipient,
                transfer.token,
                transfer.amount,
                transfer.nonce,
                transfer.deadline,
                transfer.payloadHash,
                configVersion
            )
        );
    }

    function computeTransferDigest(
        FinalityBoundTransfer calldata transfer,
        uint32 configVersion
    ) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                domainSeparator(transfer.sourceChainId),
                hashTransfer(transfer, configVersion)
            )
        );
    }

    function computeCheckpointDigest(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash,
        uint64 checkpointTimestamp
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                FINALITY_CHECKPOINT_TYPEHASH,
                sourceChainId,
                block.chainid,
                blockNumber,
                blockHash,
                checkpointTimestamp
            )
        );
        return keccak256(
            abi.encodePacked("\x19\x01", domainSeparator(sourceChainId), structHash)
        );
    }

    function verifyTransferFinalityView(
        FinalityBoundTransfer calldata transfer,
        bytes calldata data,
        bytes calldata packedSignatures
    ) external view returns (bytes32 verifiedMessageId, uint32 configVersion) {
        return _validateTransfer(transfer, data, packedSignatures);
    }

    // =========================================================================
    // Core Finality-Gated Mint / Release Execution
    // =========================================================================

    /// @notice Verifies source block finality and validator quorum attestation before
    ///         executing a token mint or escrow release on `mintReleaseTarget`.
    function executeMintOrRelease(
        FinalityBoundTransfer calldata transfer,
        bytes calldata data,
        bytes calldata packedSignatures
    ) external whenNotPaused returns (bytes32 verifiedMessageId) {
        uint32 configVersion;
        (verifiedMessageId, configVersion) = _validateTransfer(transfer, data, packedSignatures);

        // Effects (CEI): consume messageId, advance nonce, and update accounting BEFORE external call
        consumedMessages[verifiedMessageId] = true;
        expectedNonce[transfer.sourceChainId][transfer.sender] = transfer.nonce + 1;
        totalExecutedTransfers += 1;

        if (transfer.actionType == ActionType.Mint) {
            totalMintedByToken[transfer.token] += transfer.amount;
        } else {
            totalReleasedByToken[transfer.token] += transfer.amount;
        }

        emit FinalizedTransferExecuted(
            verifiedMessageId,
            transfer.sourceChainId,
            transfer.actionType,
            transfer.recipient,
            transfer.token,
            transfer.amount,
            transfer.sourceBlockNumber,
            transfer.sourceBlockHash,
            configVersion
        );

        // Interactions
        if (transfer.actionType == ActionType.Mint) {
            mintReleaseTarget.mint(
                verifiedMessageId,
                transfer.token,
                transfer.recipient,
                transfer.amount
            );
        } else {
            mintReleaseTarget.release(
                verifiedMessageId,
                transfer.token,
                transfer.recipient,
                transfer.amount
            );
        }
    }

    // =========================================================================
    // Internal Helpers
    // =========================================================================

    function _recordCheckpoint(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash,
        uint64 checkpointTimestamp
    ) internal {
        if (!isChainRegistered[sourceChainId]) revert ChainDisabled(sourceChainId);
        if (blockNumber == 0) revert ZeroSourceBlockNumber();
        if (blockHash == bytes32(0)) revert ZeroBlockHash();
        if (checkpointTimestamp > uint64(block.timestamp)) {
            revert FutureCheckpointTimestamp(checkpointTimestamp, uint64(block.timestamp));
        }

        FinalizedCheckpoint storage current = _latestCheckpoints[sourceChainId];
        if (blockNumber <= current.blockNumber) {
            bytes32 existingHash = recordedBlockHash[sourceChainId][blockNumber];
            if (existingHash != bytes32(0) && existingHash != blockHash) {
                revert EquivocatingBlockHash(sourceChainId, blockNumber, existingHash, blockHash);
            }
            revert NonMonotonicFinalizedBlock(current.blockNumber, blockNumber);
        }

        current.blockNumber = blockNumber;
        current.blockHash = blockHash;
        current.checkpointTimestamp = checkpointTimestamp;
        current.recordedAt = uint64(block.timestamp);
        recordedBlockHash[sourceChainId][blockNumber] = blockHash;

        emit FinalizedCheckpointRecorded(
            sourceChainId,
            blockNumber,
            blockHash,
            checkpointTimestamp,
            msg.sender
        );
    }

    function _validateTransfer(
        FinalityBoundTransfer calldata transfer,
        bytes calldata data,
        bytes calldata packedSignatures
    ) internal view returns (bytes32 canonicalMessageId, uint32 configVersion) {
        // 1. Domain & chain policy
        if (transfer.targetChainId != block.chainid) {
            revert TargetChainMismatch(block.chainid, transfer.targetChainId);
        }
        if (transfer.sourceChainId == 0 || transfer.sourceChainId == block.chainid) {
            revert InvalidChainId();
        }

        FinalityPolicy storage policy = _finalityPolicies[transfer.sourceChainId];
        if (!policy.enabled) revert ChainDisabled(transfer.sourceChainId);
        configVersion = policy.configVersion;

        // 2. Basic field validation
        if (
            transfer.sender == address(0) ||
            transfer.recipient == address(0) ||
            transfer.token == address(0)
        ) revert ZeroAddress();
        if (transfer.amount == 0) revert ZeroAmount();
        if (data.length > MAX_PAYLOAD_BYTES) {
            revert PayloadTooLarge(data.length, MAX_PAYLOAD_BYTES);
        }

        // 3. Payload hash & canonical messageId derivation
        bytes32 computedPayloadHash = keccak256(data);
        if (computedPayloadHash != transfer.payloadHash) {
            revert PayloadHashMismatch(computedPayloadHash, transfer.payloadHash);
        }
        canonicalMessageId = deriveMessageId(
            transfer.sourceChainId,
            transfer.targetChainId,
            transfer.sender,
            transfer.nonce
        );
        if (canonicalMessageId != transfer.messageId) {
            revert MessageIdMismatch(canonicalMessageId, transfer.messageId);
        }

        // 4. Replay protection & monotonic nonce
        if (consumedMessages[canonicalMessageId]) {
            revert MessageAlreadyConsumed(canonicalMessageId);
        }
        uint256 expected = expectedNonce[transfer.sourceChainId][transfer.sender];
        if (transfer.nonce != expected) {
            revert InvalidNonce(expected, transfer.nonce);
        }
        if (block.timestamp >= transfer.deadline) {
            revert MessageExpired(transfer.deadline, block.timestamp);
        }

        // 5. Independent source block finality verification
        if (transfer.sourceBlockNumber == 0) revert ZeroSourceBlockNumber();
        if (transfer.sourceBlockHash == bytes32(0)) revert ZeroBlockHash();

        FinalizedCheckpoint storage latest = _latestCheckpoints[transfer.sourceChainId];
        if (
            latest.blockNumber < transfer.sourceBlockNumber ||
            (latest.blockNumber - transfer.sourceBlockNumber) < policy.requiredConfirmations
        ) {
            revert SourceBlockNotFinalized(
                transfer.sourceBlockNumber,
                latest.blockNumber,
                policy.requiredConfirmations
            );
        }

        uint64 nowTs = uint64(block.timestamp);
        if (
            latest.checkpointTimestamp == 0 ||
            nowTs - latest.checkpointTimestamp > policy.maxFinalityAgeSecs
        ) {
            revert StaleFinalityCheckpoint(
                latest.checkpointTimestamp,
                nowTs,
                policy.maxFinalityAgeSecs
            );
        }

        bytes32 attestedHash = recordedBlockHash[transfer.sourceChainId][transfer.sourceBlockNumber];
        if (policy.requireBlockHashMatch) {
            if (attestedHash == bytes32(0)) {
                revert SourceBlockHashUnattested(
                    transfer.sourceChainId,
                    transfer.sourceBlockNumber
                );
            }
            if (attestedHash != transfer.sourceBlockHash) {
                revert SourceBlockHashMismatch(attestedHash, transfer.sourceBlockHash);
            }
        } else if (attestedHash != bytes32(0) && attestedHash != transfer.sourceBlockHash) {
            revert SourceBlockHashMismatch(attestedHash, transfer.sourceBlockHash);
        }

        // 6. Validator quorum attestation over EIP-712 digest
        bytes32 digest = computeTransferDigest(transfer, configVersion);
        _verifyQuorumSignatures(digest, packedSignatures);
    }

    function _verifyQuorumSignatures(
        bytes32 digest,
        bytes calldata packedSignatures
    ) internal view {
        if (packedSignatures.length == 0 || packedSignatures.length % 65 != 0) {
            revert InvalidSignatureLength();
        }

        uint256 sigCount = packedSignatures.length / 65;
        if (sigCount > MAX_VALIDATORS) {
            revert TooManySignatures(sigCount, MAX_VALIDATORS);
        }

        address lastSigner = address(0);
        uint256 validCount = 0;

        for (uint256 i = 0; i < sigCount; ) {
            bytes32 r;
            bytes32 s;
            uint8 v;

            assembly {
                let offset := add(packedSignatures.offset, mul(i, 65))
                r := calldataload(offset)
                s := calldataload(add(offset, 32))
                v := byte(0, calldataload(add(offset, 64)))
            }

            if (v != 27 && v != 28) revert InvalidSignatureV(i, v);
            if (uint256(s) > SECP256K1_N_DIV_2) revert MalleableSignatureS(i);

            address signer = ecrecover(digest, v, r, s);
            if (signer == address(0)) revert InvalidRecoveredSigner(i);
            if (signer <= lastSigner) revert UnsortedOrDuplicateSigner(i);
            lastSigner = signer;

            if (isValidator[signer]) {
                unchecked {
                    ++validCount;
                }
            }

            unchecked {
                ++i;
            }
        }

        if (validCount < quorumThreshold) {
            revert QuorumNotMet(validCount, quorumThreshold);
        }
    }
}
