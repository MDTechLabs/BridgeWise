// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title SignatureOrderingVerifier
/// @notice Enforces canonical, strictly ascending signer ordering and explicit
///         duplicate-signer rejection for BridgeWise validator quorums.
/// @dev Security properties:
///      - EIP-712 `BridgeWiseDomain` (name/version/sourceChainId/targetChainId/bridgeAddress)
///        so attestations cannot be replayed across lanes, chains, or deployments.
///      - Signatures are 65-byte `(r, s, v)` tuples with `v in {27, 28}` and EIP-2
///        lower-half `s` (malleability rejection).
///      - Every signature bundle MUST list signers in strictly ascending address order.
///      - Duplicate signers are rejected explicitly (`DuplicateSigner`) even when the
///        duplicate appears non-adjacently, using an O(n^2) seen-set bounded by
///        `MAX_VALIDATORS = 32`.
///      - Quorum is evaluated against the active validator set only; removed validators
///        cannot authorize new messages.
///      - Source-chain finality is checked against an independently maintained,
///        monotonically increasing `finalizedSourceBlock[sourceChainId]` checkpoint.
///      - All state transitions (consumed message, nonce, accounting) happen only after
///        every check passes, so failed verification never mutates bridge accounting.
contract SignatureOrderingVerifier {
    // =========================================================================
    // Constants & Versioning
    // =========================================================================

    uint256 public constant VERIFIER_VERSION = 1;
    uint32 public constant MAX_VALIDATORS = 32;
    uint32 public constant MAX_CHAINS = 32;

    /// @dev Half of secp256k1 curve order `n` for EIP-2 signature malleability rejection.
    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    /// @dev Extends the normative message struct with `sourceBlockNumber` so finality
    ///      evidence is itself covered by the validator quorum signature.
    bytes32 public constant ORDERED_BRIDGE_MESSAGE_TYPEHASH = keccak256(
        "OrderedBridgeMessage(bytes32 messageId,uint256 sourceChainId,uint256 targetChainId,uint64 sourceBlockNumber,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );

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

    // =========================================================================
    // Storage
    // =========================================================================

    address public admin;
    address public guardian;
    bool public paused;

    uint32 public validatorCount;
    uint32 public quorumThreshold;
    mapping(address => bool) public isValidator;
    mapping(address => bool) public isExecutor;
    mapping(address => bool) public isCheckpointAttester;

    uint32 public configuredChainCount;
    mapping(uint256 => bool) public isSourceChainEnabled;

    /// @notice Independently attested finalized block height per source chain.
    /// @dev Strictly monotonic; never inferred from untrusted relayer input.
    mapping(uint256 => uint64) public finalizedSourceBlock;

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
    event ExecutorUpdated(address indexed executor, bool allowed);
    event CheckpointAttesterUpdated(address indexed attester, bool allowed);
    event ValidatorUpdated(address indexed validator, bool active, uint32 newValidatorCount);
    event QuorumThresholdUpdated(uint32 previousThreshold, uint32 newThreshold);
    event SourceChainUpdated(uint256 indexed sourceChainId, bool enabled);
    event FinalizedSourceBlockUpdated(
        uint256 indexed sourceChainId,
        uint64 previousBlockNumber,
        uint64 newBlockNumber,
        address indexed attester
    );
    event OrderedMessageVerified(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        address indexed sender,
        uint64 sourceBlockNumber,
        uint256 nonce,
        uint32 signerCount
    );

    // =========================================================================
    // Errors (actionable, non-sensitive diagnostics)
    // =========================================================================

    error Unauthorized();
    error ZeroAddress();
    error ContractPaused();
    error InvalidChainId(uint256 chainId);
    error SameChainMessage(uint256 chainId);
    error SourceChainDisabled(uint256 sourceChainId);
    error MaxChainsExceeded(uint32 maxChains);
    error MaxValidatorsExceeded(uint32 maxValidators);
    error InvalidQuorumThreshold(uint32 threshold, uint32 validatorCount);
    error TargetChainMismatch(uint256 expected, uint256 actual);
    error MessageExpired(uint256 deadline, uint256 currentTimestamp);
    error InvalidSourceBlock(uint64 sourceBlockNumber);
    error SourceBlockNotFinalized(uint64 sourceBlockNumber, uint64 finalizedBlock, uint256 sourceChainId);
    error NonMonotonicFinalizedBlock(uint64 currentBlock, uint64 newBlock);
    error MessageIdMismatch(bytes32 expected, bytes32 supplied);
    error MessageAlreadyConsumed(bytes32 messageId);
    error InvalidNonce(uint256 expected, uint256 actual);
    error InvalidSignatureLength(uint256 length);
    error TooManySignatures(uint256 supplied, uint256 maxAllowed);
    error InsufficientQuorum(uint256 validCount, uint32 required);
    error InvalidSignatureV(uint256 index, uint8 v);
    error MalleableSignatureS(uint256 index);
    error InvalidRecoveredSigner(uint256 index);
    error DuplicateSigner(uint256 index, address signer);
    error UnauthorizedSigner(uint256 index, address signer);
    error NonAscendingSigners(uint256 index, address previous, address current);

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

    modifier onlyExecutor() {
        if (!isExecutor[msg.sender]) revert Unauthorized();
        _;
    }

    modifier onlyAttesterOrAdmin() {
        if (msg.sender != admin && !isCheckpointAttester[msg.sender]) revert Unauthorized();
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
        address _admin,
        address _guardian,
        address[] memory _initialValidators,
        uint32 _quorumThreshold
    ) {
        if (_admin == address(0) || _guardian == address(0)) revert ZeroAddress();
        if (_initialValidators.length == 0 || _initialValidators.length > MAX_VALIDATORS) {
            revert MaxValidatorsExceeded(MAX_VALIDATORS);
        }

        admin = _admin;
        guardian = _guardian;

        uint32 count = 0;
        for (uint256 i = 0; i < _initialValidators.length; i++) {
            address val = _initialValidators[i];
            if (val == address(0)) revert ZeroAddress();
            if (!isValidator[val]) {
                isValidator[val] = true;
                count++;
                emit ValidatorUpdated(val, true, count);
            }
        }
        validatorCount = count;

        if (_quorumThreshold == 0 || _quorumThreshold > count) {
            revert InvalidQuorumThreshold(_quorumThreshold, count);
        }
        quorumThreshold = _quorumThreshold;
        emit QuorumThresholdUpdated(0, _quorumThreshold);
    }

    // =========================================================================
    // Governance & Emergency Controls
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

    function setExecutor(address executor, bool allowed) external onlyAdmin {
        if (executor == address(0)) revert ZeroAddress();
        isExecutor[executor] = allowed;
        emit ExecutorUpdated(executor, allowed);
    }

    function setCheckpointAttester(address attester, bool allowed) external onlyAdmin {
        if (attester == address(0)) revert ZeroAddress();
        isCheckpointAttester[attester] = allowed;
        emit CheckpointAttesterUpdated(attester, allowed);
    }

    function setValidator(address validator, bool active) external onlyAdmin {
        if (validator == address(0)) revert ZeroAddress();
        bool currently = isValidator[validator];
        if (currently == active) return;

        if (active) {
            if (validatorCount >= MAX_VALIDATORS) revert MaxValidatorsExceeded(MAX_VALIDATORS);
            isValidator[validator] = true;
            validatorCount += 1;
        } else {
            if (validatorCount - 1 < quorumThreshold) {
                revert InvalidQuorumThreshold(quorumThreshold, validatorCount - 1);
            }
            isValidator[validator] = false;
            validatorCount -= 1;
        }
        emit ValidatorUpdated(validator, active, validatorCount);
    }

    function setQuorumThreshold(uint32 newThreshold) external onlyAdmin {
        if (newThreshold == 0 || newThreshold > validatorCount) {
            revert InvalidQuorumThreshold(newThreshold, validatorCount);
        }
        uint32 prev = quorumThreshold;
        quorumThreshold = newThreshold;
        emit QuorumThresholdUpdated(prev, newThreshold);
    }

    function setSourceChainEnabled(uint256 sourceChainId, bool enabled) external onlyAdmin {
        if (sourceChainId == 0) revert InvalidChainId(sourceChainId);
        if (sourceChainId == block.chainid) revert SameChainMessage(sourceChainId);

        bool wasRegistered = isSourceChainEnabled[sourceChainId];
        if (wasRegistered == enabled) return;

        if (enabled) {
            if (configuredChainCount >= MAX_CHAINS) revert MaxChainsExceeded(MAX_CHAINS);
            configuredChainCount += 1;
            isSourceChainEnabled[sourceChainId] = true;
        } else {
            configuredChainCount -= 1;
            isSourceChainEnabled[sourceChainId] = false;
        }
        emit SourceChainUpdated(sourceChainId, enabled);
    }

    /// @notice Publishes an independently attested, strictly monotonic finalized block height.
    function setFinalizedSourceBlock(uint256 sourceChainId, uint64 newBlockNumber)
        external
        onlyAttesterOrAdmin
    {
        if (sourceChainId == 0) revert InvalidChainId(sourceChainId);
        if (sourceChainId == block.chainid) revert SameChainMessage(sourceChainId);
        if (newBlockNumber == 0) revert InvalidSourceBlock(newBlockNumber);
        uint64 current = finalizedSourceBlock[sourceChainId];
        if (newBlockNumber <= current) revert NonMonotonicFinalizedBlock(current, newBlockNumber);
        finalizedSourceBlock[sourceChainId] = newBlockNumber;
        emit FinalizedSourceBlockUpdated(sourceChainId, current, newBlockNumber, msg.sender);
    }

    // =========================================================================
    // Canonical Hashing
    // =========================================================================

    function domainSeparator(uint256 sourceChainId) public view returns (bytes32) {
        return computeDomainSeparator(sourceChainId, block.chainid, address(this));
    }

    function computeDomainSeparator(
        uint256 sourceChainId,
        uint256 targetChainId,
        address bridgeAddress
    ) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    BRIDGEWISE_DOMAIN_TYPEHASH,
                    DOMAIN_NAME_HASH,
                    DOMAIN_VERSION_HASH,
                    sourceChainId,
                    targetChainId,
                    bridgeAddress
                )
            );
    }

    function computeMessageId(
        uint256 sourceChainId,
        uint256 targetChainId,
        address sender,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce));
    }

    function hashMessage(BridgeMessage calldata m) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    ORDERED_BRIDGE_MESSAGE_TYPEHASH,
                    m.messageId,
                    m.sourceChainId,
                    m.targetChainId,
                    m.sourceBlockNumber,
                    m.sender,
                    m.recipient,
                    m.token,
                    m.amount,
                    m.nonce,
                    m.deadline,
                    m.payloadHash
                )
            );
    }

    function computeDigest(BridgeMessage calldata m) public view returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(
                    "\x19\x01",
                    domainSeparator(m.sourceChainId),
                    hashMessage(m)
                )
            );
    }

    // =========================================================================
    // Signature Ordering Helpers
    // =========================================================================

    /// @notice Pure helper returning true when `signers` is strictly ascending.
    function isStrictlyAscending(address[] calldata signers) external pure returns (bool) {
        for (uint256 i = 1; i < signers.length; i++) {
            if (signers[i] <= signers[i - 1]) return false;
        }
        return true;
    }

    /// @notice Validates an ordered signature bundle without mutating state.
    /// @dev Reverts with the same actionable errors as `verifyAndConsume` so operators
    ///      can simulate a submission before broadcasting it.
    function verifyOrderedSignatures(bytes32 digest, bytes calldata packedSignatures)
        external
        view
        returns (address[] memory signers)
    {
        return _verifyOrderedQuorum(digest, packedSignatures);
    }

    // =========================================================================
    // Core Verification & Consumption
    // =========================================================================

    /// @notice Verifies finality, canonical identity, replay/nonce state, and an ordered
    ///         validator quorum over the signed message, then consumes the message.
    function verifyAndConsume(BridgeMessage calldata m, bytes calldata packedSignatures)
        external
        onlyExecutor
        whenNotPaused
        returns (bytes32 messageId)
    {
        // 1. Domain / chain boundary
        if (m.targetChainId != block.chainid) {
            revert TargetChainMismatch(block.chainid, m.targetChainId);
        }
        if (m.sourceChainId == 0) revert InvalidChainId(m.sourceChainId);
        if (m.sourceChainId == block.chainid) revert SameChainMessage(m.sourceChainId);
        if (!isSourceChainEnabled[m.sourceChainId]) revert SourceChainDisabled(m.sourceChainId);

        // 2. Liveness
        if (m.deadline <= block.timestamp) {
            revert MessageExpired(m.deadline, block.timestamp);
        }

        // 3. Finality evidence (explicit checkpoint, not relayer-asserted)
        if (m.sourceBlockNumber == 0) revert InvalidSourceBlock(m.sourceBlockNumber);
        uint64 finalized = finalizedSourceBlock[m.sourceChainId];
        if (m.sourceBlockNumber > finalized) {
            revert SourceBlockNotFinalized(m.sourceBlockNumber, finalized, m.sourceChainId);
        }

        // 4. Canonical identity is derived, never trusted from the calldata field
        messageId = computeMessageId(m.sourceChainId, m.targetChainId, m.sender, m.nonce);
        if (m.messageId != messageId) revert MessageIdMismatch(messageId, m.messageId);

        // 5. Replay and strictly monotonic per-(sourceChain, sender) nonce
        if (consumedMessages[messageId]) revert MessageAlreadyConsumed(messageId);
        uint256 expected = expectedNonce[m.sourceChainId][m.sender];
        if (m.nonce != expected) revert InvalidNonce(expected, m.nonce);

        // 6. Ordered quorum signature verification
        address[] memory signers = _verifyOrderedQuorum(computeDigest(m), packedSignatures);

        // 7. Commit state only after every check has passed
        consumedMessages[messageId] = true;
        expectedNonce[m.sourceChainId][m.sender] = expected + 1;
        totalVerifiedMessages += 1;
        verifiedVolumeByChain[m.sourceChainId] += m.amount;

        emit OrderedMessageVerified(
            messageId,
            m.sourceChainId,
            m.sender,
            m.sourceBlockNumber,
            m.nonce,
            uint32(signers.length)
        );
    }

    // =========================================================================
    // Internal Signature Verification
    // =========================================================================

    function _verifyOrderedQuorum(bytes32 digest, bytes calldata packedSignatures)
        internal
        view
        returns (address[] memory signers)
    {
        uint256 sigBytes = packedSignatures.length;
        if (sigBytes == 0 || sigBytes % 65 != 0) {
            revert InvalidSignatureLength(sigBytes);
        }

        uint256 sigCount = sigBytes / 65;
        if (sigCount > MAX_VALIDATORS) {
            revert TooManySignatures(sigCount, MAX_VALIDATORS);
        }
        if (sigCount < quorumThreshold) {
            revert InsufficientQuorum(sigCount, quorumThreshold);
        }

        signers = new address[](sigCount);
        address lastSigner = address(0);

        for (uint256 i = 0; i < sigCount; i++) {
            (bytes32 r, bytes32 s, uint8 v) = _decodeSignature(packedSignatures, i * 65);

            if (v != 27 && v != 28) revert InvalidSignatureV(i, v);
            if (uint256(s) > SECP256K1_N_DIV_2) revert MalleableSignatureS(i);

            address recovered = ecrecover(digest, v, r, s);
            if (recovered == address(0)) revert InvalidRecoveredSigner(i);

            // Explicit duplicate detection independent of ordering.
            for (uint256 j = 0; j < i; j++) {
                if (signers[j] == recovered) revert DuplicateSigner(i, recovered);
            }

            if (!isValidator[recovered]) revert UnauthorizedSigner(i, recovered);

            // Canonical ordering: strictly ascending signer addresses.
            if (recovered <= lastSigner) {
                revert NonAscendingSigners(i, lastSigner, recovered);
            }

            signers[i] = recovered;
            lastSigner = recovered;
        }
    }

    function _decodeSignature(bytes calldata packedSignatures, uint256 offset)
        internal
        pure
        returns (bytes32 r, bytes32 s, uint8 v)
    {
        assembly {
            r := calldataload(add(packedSignatures.offset, offset))
            s := calldataload(add(packedSignatures.offset, add(offset, 32)))
            v := byte(0, calldataload(add(packedSignatures.offset, add(offset, 64))))
        }
    }
}
