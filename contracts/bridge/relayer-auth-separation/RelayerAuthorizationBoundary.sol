// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RelayerAuthorizationBoundary
/// @notice Enforces strict separation between untrusted relayer transport identity
///         and cryptographic cross-chain message authorization.
/// @dev Trust boundary guarantees:
///      1. Transport identity (`msg.sender`) is NEVER mixed into canonical message IDs,
///         EIP-712 domain separators, struct hashes, or authorization decisions.
///      2. Transport-layer controls (optional allowlist mode, per-relayer rate-limit,
///         gas-fee reimbursement recipient) are strictly operational and can NEVER
///         bypass, weaken, or substitute for cryptographic quorum and finality checks.
///      3. Validator sets rotate across explicit epochs with a bounded overlap window;
///         quorum bundles MUST NOT mix validators across epochs.
///      4. Validator equivocation (signing two conflicting payloads for the same
///         canonical `(sourceChainId, targetChainId, sender, nonce)`) can be proven
///         permissionlessly and immediately revokes the equivocating validator.
///      5. Non-reverting diagnostic verification (`tryVerifyMessage`) emits actionable,
///         non-sensitive reason codes on failure and NEVER mutates bridge accounting.
contract RelayerAuthorizationBoundary {
    // =========================================================================
    // Constants & Domain Types
    // =========================================================================

    uint256 public constant VERIFIER_VERSION = 1;
    uint32 public constant MAX_VALIDATORS = 32;
    uint32 public constant MAX_CHAINS = 32;
    uint32 public constant MIN_CONFIRMATIONS = 1;
    uint32 public constant MAX_CONFIRMATIONS = 256;
    uint64 public constant MAX_OVERLAP_WINDOW = 7 days;
    uint256 public constant MAX_PAYLOAD_BYTES = 16_384;

    /// @dev Half of secp256k1 curve order `n` for EIP-2 lower-half `s` check.
    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    /// @dev Matches docs/SIGNATURE_SPECIFICATION.md §3.
    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    /// @dev Matches docs/SIGNATURE_SPECIFICATION.md §4.
    bytes32 public constant BRIDGE_MESSAGE_TYPEHASH = keccak256(
        "BridgeMessage(bytes32 messageId,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );

    // =========================================================================
    // Diagnostic Reason Codes (non-sensitive, actionable)
    // =========================================================================

    uint8 public constant REASON_OK = 0;
    uint8 public constant REASON_PAUSED = 1;
    uint8 public constant REASON_TRANSPORT_RESTRICTED = 2;
    uint8 public constant REASON_TRANSPORT_RATE_LIMITED = 3;
    uint8 public constant REASON_INVALID_DOMAIN = 4;
    uint8 public constant REASON_CHAIN_DISABLED = 5;
    uint8 public constant REASON_MALFORMED_FIELDS = 6;
    uint8 public constant REASON_PAYLOAD_MISMATCH = 7;
    uint8 public constant REASON_MESSAGE_ID_MISMATCH = 8;
    uint8 public constant REASON_MESSAGE_EXPIRED = 9;
    uint8 public constant REASON_REPLAYED_OR_BAD_NONCE = 10;
    uint8 public constant REASON_INSUFFICIENT_FINALITY = 11;
    uint8 public constant REASON_STALE_OR_INVALID_EPOCH = 12;
    uint8 public constant REASON_INVALID_SIGNATURES = 13;
    uint8 public constant REASON_QUORUM_NOT_MET = 14;

    // =========================================================================
    // Types
    // =========================================================================

    struct BridgeMessage {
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

    /// @notice Operational transport-layer settings for a relayer (ZERO message auth power).
    struct TransportRelayerProfile {
        bool registered;
        bool suspended;
        uint64 minSubmitIntervalSecs;
        uint64 lastSubmitAt;
        address feeRecipient;
        uint256 successfulDeliveries;
    }

    struct ChainAuthorizationPolicy {
        bool enabled;
        uint32 configVersion;
        uint32 requiredConfirmations;
        uint256 maxAmountPerMessage;
    }

    struct ValidatorEpoch {
        uint32 threshold;
        uint32 validatorCount;
        uint64 activatedAt;
        uint64 validUntil; // 0 for active epoch; >0 for outgoing epoch during overlap
        bool exists;
    }

    // =========================================================================
    // Storage — Governance & Transport Layer (decoupled from auth)
    // =========================================================================

    address public admin;
    address public guardian;
    bool public paused;

    /// @notice When false (default), ANY relayer address may submit validly authorized messages.
    ///         When true, only non-suspended registered transport relayers may submit,
    ///         still subject to the exact same cryptographic & finality verification.
    bool public transportAllowlistEnabled;
    mapping(address => TransportRelayerProfile) public transportRelayers;

    // =========================================================================
    // Storage — Cryptographic Authorization Layer
    // =========================================================================

    uint64 public activeEpoch;
    uint64 public overlapWindowSecs;
    mapping(uint64 => ValidatorEpoch) public epochs;
    mapping(uint64 => mapping(address => bool)) public isEpochValidator;
    mapping(address => bool) public isEquivocatedValidator;

    mapping(address => bool) public isFinalityAttester;
    mapping(uint256 => uint64) public finalizedSourceBlock;

    uint32 public configuredChainCount;
    mapping(uint256 => bool) public isChainRegistered;
    mapping(uint256 => ChainAuthorizationPolicy) private _chainPolicies;

    /// @notice Persistent replay protection & monotonic per-(sourceChainId, sender) nonce.
    mapping(bytes32 => bool) public consumedMessages;
    mapping(uint256 => mapping(address => uint256)) public expectedNonce;

    /// @notice Accounting counters (mutated ONLY upon full cryptographic authorization).
    uint256 public totalAuthorizedMessages;
    mapping(uint256 => uint256) public authorizedVolumeByChain;

    // =========================================================================
    // Events
    // =========================================================================

    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event PausedStateChanged(bool paused, address indexed actor);
    event TransportAllowlistModeUpdated(bool enabled);
    event TransportRelayerUpdated(
        address indexed relayer,
        bool registered,
        bool suspended,
        uint64 minSubmitIntervalSecs,
        address feeRecipient
    );
    event FinalityAttesterUpdated(address indexed attester, bool allowed);
    event FinalizedSourceBlockUpdated(
        uint256 indexed sourceChainId,
        uint64 previousBlock,
        uint64 newBlock,
        address indexed attester
    );
    event ChainPolicyUpdated(
        uint256 indexed sourceChainId,
        bool enabled,
        uint32 configVersion,
        uint32 requiredConfirmations,
        uint256 maxAmountPerMessage
    );
    event ValidatorEpochActivated(
        uint64 indexed epoch,
        uint32 threshold,
        uint32 validatorCount,
        uint64 previousEpochValidUntil
    );
    event ValidatorEquivocationProven(
        address indexed validator,
        uint64 indexed epoch,
        bytes32 indexed messageId,
        bytes32 digestA,
        bytes32 digestB,
        address reporter
    );
    event MessageAuthorized(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        address indexed sender,
        address recipient,
        address token,
        uint256 amount,
        uint256 nonce,
        uint64 epoch,
        address transportRelayer
    );
    event VerificationRejected(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        uint8 reasonCode,
        address indexed transportRelayer
    );

    // =========================================================================
    // Errors
    // =========================================================================

    error Unauthorized();
    error ZeroAddress();
    error ContractPaused();
    error InvalidOverlapWindow();
    error InvalidChainId();
    error InvalidPolicy();
    error TooManyChains();
    error TooManyValidators();
    error InvalidThreshold();
    error NonMonotonicFinalizedBlock(uint64 currentBlock, uint64 suppliedBlock);
    error ChainNotRegistered(uint256 sourceChainId);
    error VerificationFailed(uint8 reasonCode);
    error InvalidEquivocationProof();
    error ValidatorAlreadyEquivocated(address validator);

    // =========================================================================
    // Modifiers
    // =========================================================================

    modifier onlyAdmin() {
        if (msg.sender != admin) revert Unauthorized();
        _;
    }

    modifier onlyGuardianOrAdmin() {
        if (msg.sender != guardian && msg.sender != admin) revert Unauthorized();
        _;
    }

    modifier onlyFinalityAttester() {
        if (!isFinalityAttester[msg.sender]) revert Unauthorized();
        _;
    }

    // =========================================================================
    // Constructor
    // =========================================================================

    constructor(
        address initialAdmin,
        address initialGuardian,
        address[] memory initialValidators,
        uint32 initialThreshold,
        uint64 initialOverlapWindowSecs
    ) {
        if (initialAdmin == address(0) || initialGuardian == address(0)) revert ZeroAddress();
        if (initialOverlapWindowSecs > MAX_OVERLAP_WINDOW) revert InvalidOverlapWindow();

        admin = initialAdmin;
        guardian = initialGuardian;
        overlapWindowSecs = initialOverlapWindowSecs;
        emit AdminTransferred(address(0), initialAdmin);
        emit GuardianUpdated(address(0), initialGuardian);

        _activateEpoch(initialValidators, initialThreshold);
    }

    // =========================================================================
    // Governance & Transport Layer Controls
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

    function setTransportAllowlistEnabled(bool enabled) external onlyAdmin {
        transportAllowlistEnabled = enabled;
        emit TransportAllowlistModeUpdated(enabled);
    }

    /// @notice Configures operational transport metadata for a relayer.
    /// @dev This NEVER grants message authorization privileges.
    function configureTransportRelayer(
        address relayer,
        bool registered,
        bool suspended,
        uint64 minSubmitIntervalSecs,
        address feeRecipient
    ) external onlyAdmin {
        if (relayer == address(0)) revert ZeroAddress();
        TransportRelayerProfile storage p = transportRelayers[relayer];
        p.registered = registered;
        p.suspended = suspended;
        p.minSubmitIntervalSecs = minSubmitIntervalSecs;
        p.feeRecipient = feeRecipient == address(0) ? relayer : feeRecipient;
        emit TransportRelayerUpdated(relayer, registered, suspended, minSubmitIntervalSecs, p.feeRecipient);
    }

    function setFinalityAttester(address attester, bool allowed) external onlyAdmin {
        if (attester == address(0)) revert ZeroAddress();
        isFinalityAttester[attester] = allowed;
        emit FinalityAttesterUpdated(attester, allowed);
    }

    function setChainPolicy(
        uint256 sourceChainId,
        bool enabled,
        uint32 requiredConfirmations,
        uint256 maxAmountPerMessage
    ) external onlyAdmin {
        if (sourceChainId == 0 || sourceChainId == block.chainid) revert InvalidChainId();
        if (requiredConfirmations < MIN_CONFIRMATIONS || requiredConfirmations > MAX_CONFIRMATIONS) {
            revert InvalidPolicy();
        }
        if (!isChainRegistered[sourceChainId]) {
            if (configuredChainCount >= MAX_CHAINS) revert TooManyChains();
            isChainRegistered[sourceChainId] = true;
            configuredChainCount += 1;
        }
        uint32 nextVersion = _chainPolicies[sourceChainId].configVersion + 1;
        _chainPolicies[sourceChainId] = ChainAuthorizationPolicy({
            enabled: enabled,
            configVersion: nextVersion,
            requiredConfirmations: requiredConfirmations,
            maxAmountPerMessage: maxAmountPerMessage
        });
        emit ChainPolicyUpdated(
            sourceChainId,
            enabled,
            nextVersion,
            requiredConfirmations,
            maxAmountPerMessage
        );
    }

    function getChainPolicy(uint256 sourceChainId) external view returns (ChainAuthorizationPolicy memory) {
        return _chainPolicies[sourceChainId];
    }

    function updateFinalizedSourceBlock(
        uint256 sourceChainId,
        uint64 newFinalizedBlock
    ) external onlyFinalityAttester {
        if (paused) revert ContractPaused();
        if (!isChainRegistered[sourceChainId]) revert ChainNotRegistered(sourceChainId);
        uint64 current = finalizedSourceBlock[sourceChainId];
        if (newFinalizedBlock <= current) {
            revert NonMonotonicFinalizedBlock(current, newFinalizedBlock);
        }
        finalizedSourceBlock[sourceChainId] = newFinalizedBlock;
        emit FinalizedSourceBlockUpdated(sourceChainId, current, newFinalizedBlock, msg.sender);
    }

    // =========================================================================
    // Validator Rotation & Equivocation Handling
    // =========================================================================

    function rotateValidatorSet(
        address[] calldata newValidators,
        uint32 newThreshold
    ) external onlyAdmin {
        _activateEpoch(newValidators, newThreshold);
    }

    function setOverlapWindow(uint64 newWindowSecs) external onlyAdmin {
        if (newWindowSecs > MAX_OVERLAP_WINDOW) revert InvalidOverlapWindow();
        overlapWindowSecs = newWindowSecs;
    }

    /// @notice Permissionlessly prove that a validator signed two conflicting digests
    ///         for the same canonical messageId (same sourceChainId, targetChainId, sender, nonce)
    ///         with different payload/amount/recipient fields.
    /// @dev Immediately revokes the validator across all epochs via `isEquivocatedValidator`.
    function reportEquivocation(
        uint64 epoch,
        BridgeMessage calldata msgA,
        BridgeMessage calldata msgB,
        bytes calldata sigA,
        bytes calldata sigB
    ) external {
        if (!epochs[epoch].exists) revert InvalidEquivocationProof();
        if (sigA.length != 65 || sigB.length != 65) revert InvalidEquivocationProof();

        bytes32 idA = deriveMessageId(msgA.sourceChainId, msgA.targetChainId, msgA.sender, msgA.nonce);
        bytes32 idB = deriveMessageId(msgB.sourceChainId, msgB.targetChainId, msgB.sender, msgB.nonce);
        if (idA != idB || msgA.messageId != idA || msgB.messageId != idB) {
            revert InvalidEquivocationProof();
        }

        bytes32 digestA = computeDigest(msgA);
        bytes32 digestB = computeDigest(msgB);
        if (digestA == digestB) revert InvalidEquivocationProof();

        address signerA = _recoverSingle(digestA, sigA);
        address signerB = _recoverSingle(digestB, sigB);
        if (signerA == address(0) || signerA != signerB) revert InvalidEquivocationProof();
        if (!isEpochValidator[epoch][signerA]) revert InvalidEquivocationProof();
        if (isEquivocatedValidator[signerA]) revert ValidatorAlreadyEquivocated(signerA);

        isEquivocatedValidator[signerA] = true;
        emit ValidatorEquivocationProven(signerA, epoch, idA, digestA, digestB, msg.sender);
    }

    // =========================================================================
    // Canonical Hashing & EIP-712 Digest (Transport-Independent)
    // =========================================================================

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

    function hashBridgeMessage(BridgeMessage calldata message) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                BRIDGE_MESSAGE_TYPEHASH,
                message.messageId,
                message.sender,
                message.recipient,
                message.token,
                message.amount,
                message.nonce,
                message.deadline,
                message.payloadHash
            )
        );
    }

    /// @notice Computes the EIP-712 digest. Notice `msg.sender` (transport relayer) is
    ///         deliberately excluded so authorization is 100% transport-independent.
    function computeDigest(BridgeMessage calldata message) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                domainSeparator(message.sourceChainId),
                hashBridgeMessage(message)
            )
        );
    }

    // =========================================================================
    // Core Verification (Reverting & Non-Reverting Diagnostic Paths)
    // =========================================================================

    /// @notice Preflight check returning (ok, reasonCode) without mutating state.
    function checkMessageAuthorization(
        BridgeMessage calldata message,
        bytes calldata payload,
        uint64 epoch,
        bytes calldata packedSignatures,
        address relayer
    ) public view returns (bool ok, uint8 reasonCode) {
        // Layer 1: Operational transport checks (rate-limit / optional allowlist)
        reasonCode = _checkTransportLayer(relayer);
        if (reasonCode != REASON_OK) return (false, reasonCode);

        // Layer 2: Independent cryptographic & finality authorization
        reasonCode = _checkAuthorizationLayer(message, payload, epoch, packedSignatures);
        if (reasonCode != REASON_OK) return (false, reasonCode);

        return (true, REASON_OK);
    }

    /// @notice Strict reverting entry point: verifies transport + cryptographic authorization
    ///         and commits replay/nonce/accounting state atomically.
    function verifyAndConsumeMessage(
        BridgeMessage calldata message,
        bytes calldata payload,
        uint64 epoch,
        bytes calldata packedSignatures
    ) external returns (bytes32 verifiedMessageId) {
        (bool ok, uint8 reasonCode) = checkMessageAuthorization(
            message,
            payload,
            epoch,
            packedSignatures,
            msg.sender
        );
        if (!ok) revert VerificationFailed(reasonCode);

        verifiedMessageId = _commitAuthorization(message, epoch, msg.sender);
    }

    /// @notice Non-reverting diagnostic entry point: on failure emits `VerificationRejected`
    ///         with an actionable, non-sensitive reason code and does NOT mutate bridge accounting.
    function tryVerifyAndConsumeMessage(
        BridgeMessage calldata message,
        bytes calldata payload,
        uint64 epoch,
        bytes calldata packedSignatures
    ) external returns (bool accepted, uint8 reasonCode, bytes32 verifiedMessageId) {
        (accepted, reasonCode) = checkMessageAuthorization(
            message,
            payload,
            epoch,
            packedSignatures,
            msg.sender
        );
        if (!accepted) {
            emit VerificationRejected(message.messageId, message.sourceChainId, reasonCode, msg.sender);
            return (false, reasonCode, bytes32(0));
        }

        verifiedMessageId = _commitAuthorization(message, epoch, msg.sender);
        return (true, REASON_OK, verifiedMessageId);
    }

    // =========================================================================
    // Internal Implementation
    // =========================================================================

    function _activateEpoch(address[] memory validators, uint32 threshold) internal {
        if (validators.length == 0 || validators.length > MAX_VALIDATORS) revert TooManyValidators();

        uint64 prevEpoch = activeEpoch;
        uint64 nextEpoch = prevEpoch + 1;
        uint64 prevValidUntil = 0;

        if (prevEpoch > 0) {
            prevValidUntil = uint64(block.timestamp) + overlapWindowSecs;
            epochs[prevEpoch].validUntil = prevValidUntil;
        }

        uint32 uniqueCount = 0;
        for (uint256 i = 0; i < validators.length; i++) {
            address val = validators[i];
            if (val == address(0)) revert ZeroAddress();
            if (isEquivocatedValidator[val]) revert ValidatorAlreadyEquivocated(val);
            if (!isEpochValidator[nextEpoch][val]) {
                isEpochValidator[nextEpoch][val] = true;
                uniqueCount += 1;
            }
        }

        if (threshold == 0 || threshold > uniqueCount) revert InvalidThreshold();

        epochs[nextEpoch] = ValidatorEpoch({
            threshold: threshold,
            validatorCount: uniqueCount,
            activatedAt: uint64(block.timestamp),
            validUntil: 0,
            exists: true
        });
        activeEpoch = nextEpoch;

        emit ValidatorEpochActivated(nextEpoch, threshold, uniqueCount, prevValidUntil);
    }

    function _checkTransportLayer(address relayer) internal view returns (uint8) {
        if (paused) return REASON_PAUSED;

        TransportRelayerProfile storage profile = transportRelayers[relayer];
        if (profile.suspended) return REASON_TRANSPORT_RESTRICTED;
        if (transportAllowlistEnabled && !profile.registered) {
            return REASON_TRANSPORT_RESTRICTED;
        }
        if (
            profile.minSubmitIntervalSecs > 0 &&
            profile.lastSubmitAt > 0 &&
            block.timestamp < uint256(profile.lastSubmitAt) + uint256(profile.minSubmitIntervalSecs)
        ) {
            return REASON_TRANSPORT_RATE_LIMITED;
        }
        return REASON_OK;
    }

    function _checkAuthorizationLayer(
        BridgeMessage calldata message,
        bytes calldata payload,
        uint64 epoch,
        bytes calldata packedSignatures
    ) internal view returns (uint8) {
        // 1. Domain & chain boundary
        if (message.targetChainId != block.chainid) return REASON_INVALID_DOMAIN;
        if (message.sourceChainId == 0 || message.sourceChainId == block.chainid) {
            return REASON_INVALID_DOMAIN;
        }

        ChainAuthorizationPolicy storage policy = _chainPolicies[message.sourceChainId];
        if (!policy.enabled) return REASON_CHAIN_DISABLED;

        // 2. Field & payload validation
        if (message.sender == address(0) || message.recipient == address(0) || message.amount == 0) {
            return REASON_MALFORMED_FIELDS;
        }
        if (policy.maxAmountPerMessage != 0 && message.amount > policy.maxAmountPerMessage) {
            return REASON_MALFORMED_FIELDS;
        }
        if (payload.length > MAX_PAYLOAD_BYTES) return REASON_PAYLOAD_MISMATCH;
        if (keccak256(payload) != message.payloadHash) return REASON_PAYLOAD_MISMATCH;

        // 3. Canonical messageId
        bytes32 canonicalId = deriveMessageId(
            message.sourceChainId,
            message.targetChainId,
            message.sender,
            message.nonce
        );
        if (canonicalId != message.messageId) return REASON_MESSAGE_ID_MISMATCH;

        // 4. Deadline
        if (block.timestamp >= message.deadline) return REASON_MESSAGE_EXPIRED;

        // 5. Persistent replay & monotonic nonce
        if (consumedMessages[canonicalId]) return REASON_REPLAYED_OR_BAD_NONCE;
        if (message.nonce != expectedNonce[message.sourceChainId][message.sender]) {
            return REASON_REPLAYED_OR_BAD_NONCE;
        }

        // 6. Finality threshold check against independently attested finalized block
        if (message.sourceBlockNumber == 0) return REASON_INSUFFICIENT_FINALITY;
        uint64 finalizedBlock = finalizedSourceBlock[message.sourceChainId];
        if (
            finalizedBlock < message.sourceBlockNumber ||
            (finalizedBlock - message.sourceBlockNumber) < policy.requiredConfirmations
        ) {
            return REASON_INSUFFICIENT_FINALITY;
        }

        // 7. Epoch validity check (active epoch or within overlap window)
        ValidatorEpoch storage ve = epochs[epoch];
        if (!ve.exists) return REASON_STALE_OR_INVALID_EPOCH;
        if (epoch != activeEpoch) {
            if (ve.validUntil == 0 || block.timestamp > ve.validUntil) {
                return REASON_STALE_OR_INVALID_EPOCH;
            }
        }

        // 8. Cryptographic quorum verification strictly within `epoch`
        bytes32 digest = computeDigest(message);
        return _verifyEpochQuorum(epoch, ve.threshold, digest, packedSignatures);
    }

    function _verifyEpochQuorum(
        uint64 epoch,
        uint32 threshold,
        bytes32 digest,
        bytes calldata packedSignatures
    ) internal view returns (uint8) {
        uint256 len = packedSignatures.length;
        if (len == 0 || len % 65 != 0) return REASON_INVALID_SIGNATURES;

        uint256 count = len / 65;
        if (count > MAX_VALIDATORS) return REASON_INVALID_SIGNATURES;

        address lastSigner = address(0);
        uint256 validCount = 0;

        for (uint256 i = 0; i < count; ) {
            bytes32 r;
            bytes32 s;
            uint8 v;
            assembly {
                let offset := add(packedSignatures.offset, mul(i, 65))
                r := calldataload(offset)
                s := calldataload(add(offset, 32))
                v := byte(0, calldataload(add(offset, 64)))
            }

            if (v != 27 && v != 28) return REASON_INVALID_SIGNATURES;
            if (uint256(s) > SECP256K1_N_DIV_2) return REASON_INVALID_SIGNATURES;

            address signer = ecrecover(digest, v, r, s);
            if (signer == address(0)) return REASON_INVALID_SIGNATURES;
            if (signer <= lastSigner) return REASON_INVALID_SIGNATURES;
            lastSigner = signer;

            // Signer must belong to THIS epoch (no cross-epoch mixing) and must not be equivocated
            if (isEpochValidator[epoch][signer] && !isEquivocatedValidator[signer]) {
                unchecked {
                    ++validCount;
                }
            }

            unchecked {
                ++i;
            }
        }

        if (validCount < threshold) return REASON_QUORUM_NOT_MET;
        return REASON_OK;
    }

    function _recoverSingle(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v != 27 && v != 28) return address(0);
        if (uint256(s) > SECP256K1_N_DIV_2) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _commitAuthorization(
        BridgeMessage calldata message,
        uint64 epoch,
        address relayer
    ) internal returns (bytes32 verifiedMessageId) {
        verifiedMessageId = message.messageId;
        consumedMessages[verifiedMessageId] = true;
        expectedNonce[message.sourceChainId][message.sender] = message.nonce + 1;
        totalAuthorizedMessages += 1;
        authorizedVolumeByChain[message.sourceChainId] += message.amount;

        TransportRelayerProfile storage profile = transportRelayers[relayer];
        profile.lastSubmitAt = uint64(block.timestamp);
        profile.successfulDeliveries += 1;

        emit MessageAuthorized(
            verifiedMessageId,
            message.sourceChainId,
            message.sender,
            message.recipient,
            message.token,
            message.amount,
            message.nonce,
            epoch,
            relayer
        );
    }
}
