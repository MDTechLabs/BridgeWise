// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RelayerSubmissionRateLimiter
/// @notice Enforces per-source-chain and per-relayer submission rate limits at the
///         bridge verification boundary without treating relayer identity as message
///         authorization.
/// @dev Security properties:
///      - Cryptographic verification (EIP-712 `BridgeWiseDomain` + active validator quorum
///        with strictly ascending signers and EIP-2 lower-half `s` malleability protection)
///        is completely independent of `msg.sender` (relayer transport identity).
///      - Per-source-chain rolling window caps (`maxSubmissionsPerWindow`,
///        `maxVolumePerWindow`) limit blast radius from any single compromised source lane.
///      - Per-(sourceChainId, relayer) window cap (`maxSubmissionsPerRelayerPerWindow`) and
///        optional cooldown (`minSubmissionIntervalSecs`) prevent a single misbehaving
///        relayer from exhausting a source chain's submission quota.
///      - Source-chain finality is verified against independently attested, strictly
///        monotonic `finalizedSourceBlock[sourceChainId]` checkpoints.
///      - Persistent replay protection (`consumedMessages`) and strictly monotonic
///        per-(sourceChainId, sender) nonces prevent duplicate or reordered execution.
///      - All state mutations (rate-limit counters, consumed message, nonce, accounting)
///        occur only after every check succeeds (CEI). Failed submissions never mutate
///        bridge accounting or consume rate-limit quota.
contract RelayerSubmissionRateLimiter {
    // =========================================================================
    // Constants & Versioning
    // =========================================================================

    uint256 public constant VERIFIER_VERSION = 1;
    uint32 public constant MAX_CHAINS = 32;
    uint32 public constant MAX_VALIDATORS = 32;
    uint32 public constant MIN_CONFIRMATIONS = 1;
    uint32 public constant MAX_CONFIRMATIONS = 512;
    uint64 public constant MIN_WINDOW_DURATION_SECS = 60;
    uint64 public constant MAX_WINDOW_DURATION_SECS = 7 days;
    uint256 public constant MAX_PAYLOAD_BYTES = 16_384;

    /// @dev Half of secp256k1 curve order `n` for EIP-2 signature malleability rejection.
    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    bytes32 public constant RATE_LIMITED_MESSAGE_TYPEHASH = keccak256(
        "RateLimitedBridgeMessage(bytes32 messageId,uint256 sourceChainId,uint256 targetChainId,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint64 sourceBlockNumber,uint256 deadline,bytes32 payloadHash,uint32 configVersion)"
    );

    // =========================================================================
    // Types
    // =========================================================================

    struct SourceChainRatePolicy {
        bool enabled;
        uint32 configVersion;
        uint32 requiredConfirmations;
        uint64 windowDurationSecs;
        uint32 maxSubmissionsPerWindow;
        uint32 maxSubmissionsPerRelayerPerWindow;
        uint64 minSubmissionIntervalSecs;
        uint256 maxVolumePerWindow;
    }

    struct BridgeMessage {
        bytes32 messageId;
        uint256 sourceChainId;
        uint256 targetChainId;
        address sender;
        address recipient;
        address token;
        uint256 amount;
        uint256 nonce;
        uint64 sourceBlockNumber;
        uint256 deadline;
        bytes32 payloadHash;
    }

    struct WindowUsage {
        uint64 windowId;
        uint32 submissionCount;
        uint256 volumeUsed;
    }

    struct RelayerWindowUsage {
        uint64 windowId;
        uint32 submissionCount;
        uint64 lastSubmissionTimestamp;
    }

    // =========================================================================
    // Storage
    // =========================================================================

    address public admin;
    address public guardian;
    bool public paused;

    uint32 public validatorCount;
    uint32 public quorumThreshold;
    mapping(address => bool) public isValidator;
    mapping(address => bool) public isCheckpointAttester;

    uint32 public configuredChainCount;
    mapping(uint256 => bool) public isChainRegistered;
    mapping(uint256 => SourceChainRatePolicy) private _chainPolicies;

    /// @notice Independently attested finalized block height per source chain.
    mapping(uint256 => uint64) public finalizedSourceBlock;

    /// @notice Per-source-chain current window usage.
    mapping(uint256 => WindowUsage) private _chainWindowUsage;

    /// @notice Per-(sourceChainId, relayer) current window usage and cooldown tracker.
    mapping(uint256 => mapping(address => RelayerWindowUsage)) private _relayerWindowUsage;

    /// @notice Persistent replay protection keyed by canonical `messageId`.
    mapping(bytes32 => bool) public consumedMessages;

    /// @notice Strictly monotonic per-(sourceChainId, sender) expected nonce.
    mapping(uint256 => mapping(address => uint256)) public expectedNonce;

    /// @notice Accounting counters that MUST remain unchanged on failed verification.
    uint256 public totalVerifiedMessages;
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
    event SourceChainRatePolicyUpdated(
        uint256 indexed sourceChainId,
        bool enabled,
        uint32 configVersion,
        uint32 requiredConfirmations,
        uint64 windowDurationSecs,
        uint32 maxSubmissionsPerWindow,
        uint32 maxSubmissionsPerRelayerPerWindow,
        uint64 minSubmissionIntervalSecs,
        uint256 maxVolumePerWindow
    );
    event FinalizedSourceBlockUpdated(
        uint256 indexed sourceChainId,
        uint64 previousBlockNumber,
        uint64 newBlockNumber,
        address indexed attester
    );
    event RateLimitedSubmissionAccepted(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        address indexed relayer,
        address sender,
        uint256 amount,
        uint256 nonce,
        uint64 windowId,
        uint32 chainWindowCount,
        uint32 relayerWindowCount,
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
    error InvalidChainId();
    error ChainDisabled(uint256 sourceChainId);
    error InvalidRatePolicy();
    error TooManyChains();
    error TooManyValidators();
    error InvalidQuorumThreshold();
    error NonMonotonicFinalizedBlock(uint64 currentBlock, uint64 suppliedBlock);
    error TargetChainMismatch(uint256 expectedChainId, uint256 suppliedChainId);
    error PayloadTooLarge(uint256 length, uint256 maxLength);
    error PayloadHashMismatch(bytes32 expectedHash, bytes32 suppliedHash);
    error MessageIdMismatch(bytes32 expectedMessageId, bytes32 suppliedMessageId);
    error MessageAlreadyConsumed(bytes32 messageId);
    error InvalidNonce(uint256 expected, uint256 supplied);
    error MessageExpired(uint256 deadline, uint256 currentTimestamp);
    error ZeroSourceBlockNumber();
    error SourceBlockNotFinalized(uint64 sourceBlockNumber, uint64 finalizedBlock, uint32 requiredConfirmations);
    error ChainRateLimitExceeded(uint256 sourceChainId, uint64 windowId, uint32 currentCount, uint32 maxSubmissions);
    error RelayerRateLimitExceeded(
        uint256 sourceChainId,
        address relayer,
        uint64 windowId,
        uint32 currentCount,
        uint32 maxSubmissions
    );
    error RelayerCooldownActive(uint256 sourceChainId, address relayer, uint64 nextAllowedTimestamp, uint64 currentTimestamp);
    error ChainVolumeLimitExceeded(uint256 sourceChainId, uint64 windowId, uint256 projectedVolume, uint256 maxVolume);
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

    /// @notice Configure per-source-chain submission rate limits and finality confirmation depth.
    function setSourceChainRatePolicy(
        uint256 sourceChainId,
        bool enabled,
        uint32 requiredConfirmations,
        uint64 windowDurationSecs,
        uint32 maxSubmissionsPerWindow,
        uint32 maxSubmissionsPerRelayerPerWindow,
        uint64 minSubmissionIntervalSecs,
        uint256 maxVolumePerWindow
    ) external onlyAdmin {
        if (sourceChainId == 0 || sourceChainId == block.chainid) revert InvalidChainId();
        if (
            requiredConfirmations < MIN_CONFIRMATIONS ||
            requiredConfirmations > MAX_CONFIRMATIONS ||
            windowDurationSecs < MIN_WINDOW_DURATION_SECS ||
            windowDurationSecs > MAX_WINDOW_DURATION_SECS ||
            maxSubmissionsPerWindow == 0 ||
            maxSubmissionsPerRelayerPerWindow == 0 ||
            maxSubmissionsPerRelayerPerWindow > maxSubmissionsPerWindow ||
            minSubmissionIntervalSecs > windowDurationSecs
        ) {
            revert InvalidRatePolicy();
        }

        if (!isChainRegistered[sourceChainId]) {
            if (configuredChainCount >= MAX_CHAINS) revert TooManyChains();
            isChainRegistered[sourceChainId] = true;
            configuredChainCount += 1;
        }

        uint32 nextVersion = _chainPolicies[sourceChainId].configVersion + 1;
        _chainPolicies[sourceChainId] = SourceChainRatePolicy({
            enabled: enabled,
            configVersion: nextVersion,
            requiredConfirmations: requiredConfirmations,
            windowDurationSecs: windowDurationSecs,
            maxSubmissionsPerWindow: maxSubmissionsPerWindow,
            maxSubmissionsPerRelayerPerWindow: maxSubmissionsPerRelayerPerWindow,
            minSubmissionIntervalSecs: minSubmissionIntervalSecs,
            maxVolumePerWindow: maxVolumePerWindow
        });

        emit SourceChainRatePolicyUpdated(
            sourceChainId,
            enabled,
            nextVersion,
            requiredConfirmations,
            windowDurationSecs,
            maxSubmissionsPerWindow,
            maxSubmissionsPerRelayerPerWindow,
            minSubmissionIntervalSecs,
            maxVolumePerWindow
        );
    }

    function updateFinalizedSourceBlock(
        uint256 sourceChainId,
        uint64 newFinalizedBlock
    ) external onlyAttester whenNotPaused {
        if (!isChainRegistered[sourceChainId]) revert ChainDisabled(sourceChainId);
        uint64 current = finalizedSourceBlock[sourceChainId];
        if (newFinalizedBlock <= current) {
            revert NonMonotonicFinalizedBlock(current, newFinalizedBlock);
        }
        finalizedSourceBlock[sourceChainId] = newFinalizedBlock;
        emit FinalizedSourceBlockUpdated(sourceChainId, current, newFinalizedBlock, msg.sender);
    }

    // =========================================================================
    // Canonical Derivation & Views
    // =========================================================================

    function getSourceChainRatePolicy(
        uint256 sourceChainId
    ) external view returns (SourceChainRatePolicy memory) {
        return _chainPolicies[sourceChainId];
    }

    function getCurrentWindowStatus(
        uint256 sourceChainId,
        address relayer
    )
        external
        view
        returns (
            uint64 windowId,
            uint32 chainCount,
            uint32 chainRemaining,
            uint256 chainVolumeUsed,
            uint32 relayerCount,
            uint32 relayerRemaining,
            uint64 lastRelayerSubmissionTs
        )
    {
        SourceChainRatePolicy storage policy = _chainPolicies[sourceChainId];
        if (!policy.enabled) {
            return (0, 0, 0, 0, 0, 0, 0);
        }

        windowId = uint64(block.timestamp) / policy.windowDurationSecs;

        WindowUsage storage cu = _chainWindowUsage[sourceChainId];
        if (cu.windowId == windowId) {
            chainCount = cu.submissionCount;
            chainVolumeUsed = cu.volumeUsed;
        }
        chainRemaining = chainCount < policy.maxSubmissionsPerWindow
            ? policy.maxSubmissionsPerWindow - chainCount
            : 0;

        RelayerWindowUsage storage ru = _relayerWindowUsage[sourceChainId][relayer];
        if (ru.windowId == windowId) {
            relayerCount = ru.submissionCount;
        }
        relayerRemaining = relayerCount < policy.maxSubmissionsPerRelayerPerWindow
            ? policy.maxSubmissionsPerRelayerPerWindow - relayerCount
            : 0;
        lastRelayerSubmissionTs = ru.lastSubmissionTimestamp;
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

    function hashMessage(
        BridgeMessage calldata message,
        uint32 configVersion
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                RATE_LIMITED_MESSAGE_TYPEHASH,
                message.messageId,
                message.sourceChainId,
                message.targetChainId,
                message.sender,
                message.recipient,
                message.token,
                message.amount,
                message.nonce,
                message.sourceBlockNumber,
                message.deadline,
                message.payloadHash,
                configVersion
            )
        );
    }

    function computeDigest(
        BridgeMessage calldata message,
        uint32 configVersion
    ) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                domainSeparator(message.sourceChainId),
                hashMessage(message, configVersion)
            )
        );
    }

    function verifySubmissionView(
        address relayer,
        BridgeMessage calldata message,
        bytes calldata data,
        bytes calldata packedSignatures
    ) external view returns (bytes32 verifiedMessageId, uint64 windowId, uint32 configVersion) {
        return _validateSubmission(relayer, message, data, packedSignatures);
    }

    // =========================================================================
    // Core Rate-Limited Submission Entry Point
    // =========================================================================

    /// @notice Submit a cross-chain message subject to per-source-chain and per-relayer
    ///         rate limits, independent finality, replay protection, and quorum verification.
    /// @dev Permissionless with respect to relayer transport identity (`msg.sender`):
    ///      any relayer may submit a validly attested message as long as the source chain
    ///      and relayer rate limits permit it.
    function submitMessage(
        BridgeMessage calldata message,
        bytes calldata data,
        bytes calldata packedSignatures
    ) external whenNotPaused returns (bytes32 verifiedMessageId) {
        uint64 windowId;
        uint32 configVersion;
        (verifiedMessageId, windowId, configVersion) = _validateSubmission(
            msg.sender,
            message,
            data,
            packedSignatures
        );

        // Effects (CEI): update per-source-chain window usage
        WindowUsage storage cu = _chainWindowUsage[message.sourceChainId];
        if (cu.windowId != windowId) {
            cu.windowId = windowId;
            cu.submissionCount = 1;
            cu.volumeUsed = message.amount;
        } else {
            cu.submissionCount += 1;
            cu.volumeUsed += message.amount;
        }

        // Update per-(sourceChainId, relayer) window usage and cooldown timestamp
        RelayerWindowUsage storage ru = _relayerWindowUsage[message.sourceChainId][msg.sender];
        if (ru.windowId != windowId) {
            ru.windowId = windowId;
            ru.submissionCount = 1;
        } else {
            ru.submissionCount += 1;
        }
        ru.lastSubmissionTimestamp = uint64(block.timestamp);

        // Consume replay key, advance monotonic nonce, and update accounting
        consumedMessages[verifiedMessageId] = true;
        expectedNonce[message.sourceChainId][message.sender] = message.nonce + 1;
        totalVerifiedMessages += 1;
        verifiedVolumeByChain[message.sourceChainId] += message.amount;

        emit RateLimitedSubmissionAccepted(
            verifiedMessageId,
            message.sourceChainId,
            msg.sender,
            message.sender,
            message.amount,
            message.nonce,
            windowId,
            cu.submissionCount,
            ru.submissionCount,
            configVersion
        );
    }

    // =========================================================================
    // Internal Validation
    // =========================================================================

    function _validateSubmission(
        address relayer,
        BridgeMessage calldata message,
        bytes calldata data,
        bytes calldata packedSignatures
    ) internal view returns (bytes32 canonicalMessageId, uint64 windowId, uint32 configVersion) {
        // 1. Domain & source chain policy
        if (message.targetChainId != block.chainid) {
            revert TargetChainMismatch(block.chainid, message.targetChainId);
        }
        if (message.sourceChainId == 0 || message.sourceChainId == block.chainid) {
            revert InvalidChainId();
        }

        SourceChainRatePolicy storage policy = _chainPolicies[message.sourceChainId];
        if (!policy.enabled) revert ChainDisabled(message.sourceChainId);
        configVersion = policy.configVersion;

        // 2. Basic field sanity
        if (message.sender == address(0) || message.recipient == address(0)) revert ZeroAddress();
        if (message.amount == 0) revert ZeroAmount();
        if (data.length > MAX_PAYLOAD_BYTES) {
            revert PayloadTooLarge(data.length, MAX_PAYLOAD_BYTES);
        }

        // 3. Per-source-chain and per-relayer rate limits (checked before state mutation)
        windowId = _checkRateLimits(relayer, message.sourceChainId, message.amount, policy);

        // 4. Canonical payloadHash & messageId derivation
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

        // 5. Replay protection & monotonic nonce
        if (consumedMessages[canonicalMessageId]) {
            revert MessageAlreadyConsumed(canonicalMessageId);
        }
        uint256 expected = expectedNonce[message.sourceChainId][message.sender];
        if (message.nonce != expected) {
            revert InvalidNonce(expected, message.nonce);
        }

        // 6. Deadline & independent source block finality
        if (block.timestamp >= message.deadline) {
            revert MessageExpired(message.deadline, block.timestamp);
        }
        if (message.sourceBlockNumber == 0) revert ZeroSourceBlockNumber();
        uint64 finalizedBlock = finalizedSourceBlock[message.sourceChainId];
        if (
            finalizedBlock < message.sourceBlockNumber ||
            (finalizedBlock - message.sourceBlockNumber) < policy.requiredConfirmations
        ) {
            revert SourceBlockNotFinalized(
                message.sourceBlockNumber,
                finalizedBlock,
                policy.requiredConfirmations
            );
        }

        // 7. Independent validator quorum attestation (independent of relayer identity)
        bytes32 digest = computeDigest(message, configVersion);
        _verifyQuorumSignatures(digest, packedSignatures);
    }

    function _checkRateLimits(
        address relayer,
        uint256 sourceChainId,
        uint256 amount,
        SourceChainRatePolicy storage policy
    ) internal view returns (uint64 windowId) {
        uint64 nowTs = uint64(block.timestamp);
        windowId = nowTs / policy.windowDurationSecs;

        WindowUsage storage cu = _chainWindowUsage[sourceChainId];
        uint32 currentChainCount = cu.windowId == windowId ? cu.submissionCount : 0;
        uint256 currentChainVolume = cu.windowId == windowId ? cu.volumeUsed : 0;

        if (currentChainCount >= policy.maxSubmissionsPerWindow) {
            revert ChainRateLimitExceeded(
                sourceChainId,
                windowId,
                currentChainCount,
                policy.maxSubmissionsPerWindow
            );
        }
        if (
            policy.maxVolumePerWindow != 0 &&
            currentChainVolume + amount > policy.maxVolumePerWindow
        ) {
            revert ChainVolumeLimitExceeded(
                sourceChainId,
                windowId,
                currentChainVolume + amount,
                policy.maxVolumePerWindow
            );
        }

        RelayerWindowUsage storage ru = _relayerWindowUsage[sourceChainId][relayer];
        uint32 currentRelayerCount = ru.windowId == windowId ? ru.submissionCount : 0;
        if (currentRelayerCount >= policy.maxSubmissionsPerRelayerPerWindow) {
            revert RelayerRateLimitExceeded(
                sourceChainId,
                relayer,
                windowId,
                currentRelayerCount,
                policy.maxSubmissionsPerRelayerPerWindow
            );
        }
        if (policy.minSubmissionIntervalSecs != 0 && ru.lastSubmissionTimestamp != 0) {
            uint64 nextAllowed = ru.lastSubmissionTimestamp + policy.minSubmissionIntervalSecs;
            if (nowTs < nextAllowed) {
                revert RelayerCooldownActive(sourceChainId, relayer, nextAllowed, nowTs);
            }
        }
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
