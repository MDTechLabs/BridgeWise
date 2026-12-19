// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title SourceTxInclusionVerifier
/// @notice Verifies cryptographic source-chain transaction and receipt/log inclusion
///         against finalized, quorum-attested source block roots before accepting
///         any cross-chain bridge message.
/// @dev Security invariants:
///      1. A relayer or RPC response is NEVER treated as authorization.
///      2. Source block headers (`transactionsRoot`, `receiptsRoot`, `blockHash`, `timestamp`)
///         must be attested by a valid validator quorum over a domain-separated EIP-712 digest.
///      3. Conflicting headers for the same `(sourceChainId, blockNumber)` are rejected
///         with explicit equivocation diagnostics.
///      4. Both transaction inclusion (against `transactionsRoot`) and receipt/log inclusion
///         (against `receiptsRoot`, with `txStatus == 1` and canonical `sourceBridgeEmitter`)
///         must pass using domain-separated Merkle proofs (`0x00 || leaf`, `0x01 || left || right`)
///         to prevent second-preimage attacks.
///      5. Source block finality depth (`finalizedHead - sourceBlockNumber >= requiredConfirmations`)
///         and header freshness (`block.timestamp - header.timestamp <= maxHeaderAgeSecs`) are
///         enforced at acceptance time.
///      6. Persistent replay protection tracks both `consumedMessages[messageId]` and
///         `consumedSourceLogs[logKey]`, and failures never mutate bridge accounting.
contract SourceTxInclusionVerifier {
    // =========================================================================
    // Constants & Domain Separation
    // =========================================================================

    uint256 public constant VERIFIER_VERSION = 1;
    uint32 public constant MAX_VALIDATORS = 32;
    uint32 public constant MAX_CHAINS = 32;
    uint32 public constant MAX_PROOF_DEPTH = 32;
    uint32 public constant MIN_CONFIRMATIONS = 1;
    uint32 public constant MAX_CONFIRMATIONS = 256;
    uint64 public constant MIN_HEADER_AGE_SECS = 60;
    uint64 public constant MAX_HEADER_AGE_SECS = 30 days;
    uint256 public constant MAX_PAYLOAD_BYTES = 16_384;

    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    /// @dev Domain separation prefixes for Merkle leaves vs internal nodes (RFC 6962 style).
    bytes1 public constant MERKLE_LEAF_PREFIX = 0x00;
    bytes1 public constant MERKLE_NODE_PREFIX = 0x01;

    bytes32 public constant TX_LEAF_TAG = keccak256("BridgeWise.SourceTxLeaf.v1");
    bytes32 public constant RECEIPT_LOG_LEAF_TAG = keccak256("BridgeWise.SourceReceiptLogLeaf.v1");

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    bytes32 public constant SOURCE_HEADER_ATTESTATION_TYPEHASH = keccak256(
        "SourceHeaderAttestation(uint256 sourceChainId,uint64 blockNumber,bytes32 blockHash,bytes32 parentHash,bytes32 transactionsRoot,bytes32 receiptsRoot,uint64 timestamp,uint64 epoch)"
    );

    // =========================================================================
    // Diagnostic Reason Codes (non-sensitive)
    // =========================================================================

    uint8 public constant REASON_OK = 0;
    uint8 public constant REASON_PAUSED = 1;
    uint8 public constant REASON_INVALID_DOMAIN = 2;
    uint8 public constant REASON_CHAIN_DISABLED = 3;
    uint8 public constant REASON_HEADER_NOT_FOUND = 4;
    uint8 public constant REASON_HEADER_NOT_FINALIZED = 5;
    uint8 public constant REASON_HEADER_STALE = 6;
    uint8 public constant REASON_UNAUTHORIZED_EMITTER = 7;
    uint8 public constant REASON_SOURCE_TX_REVERTED = 8;
    uint8 public constant REASON_INVALID_TX_PROOF = 9;
    uint8 public constant REASON_INVALID_RECEIPT_PROOF = 10;
    uint8 public constant REASON_PAYLOAD_MISMATCH = 11;
    uint8 public constant REASON_MESSAGE_ID_MISMATCH = 12;
    uint8 public constant REASON_MESSAGE_EXPIRED = 13;
    uint8 public constant REASON_REPLAYED_OR_BAD_NONCE = 14;
    uint8 public constant REASON_MALFORMED_FIELDS = 15;

    // =========================================================================
    // Types
    // =========================================================================

    struct SourceBlockHeader {
        uint256 sourceChainId;
        uint64 blockNumber;
        bytes32 blockHash;
        bytes32 parentHash;
        bytes32 transactionsRoot;
        bytes32 receiptsRoot;
        uint64 timestamp;
        uint64 epoch;
        bool attested;
    }

    struct SourceChainConfig {
        bool enabled;
        uint32 configVersion;
        uint32 requiredConfirmations;
        uint64 maxHeaderAgeSecs;
        address canonicalSourceBridge;
        uint256 maxAmountPerMessage;
    }

    struct IncludedBridgeMessage {
        bytes32 messageId;
        uint256 sourceChainId;
        uint256 targetChainId;
        address sender;
        address recipient;
        address token;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
        bytes32 payloadHash;
    }

    struct SourceTxInclusionProof {
        uint64 sourceBlockNumber;
        bytes32 txHash;
        uint32 txIndex;
        uint32 logIndex;
        address sourceEmitter;
        uint8 txStatus; // MUST be 1 (succeeded); 0 = reverted
        bytes32[] txMerkleProof;
        bytes32[] receiptMerkleProof;
    }

    // =========================================================================
    // Storage
    // =========================================================================

    address public admin;
    address public guardian;
    bool public paused;

    uint64 public activeEpoch;
    uint32 public validatorCount;
    uint32 public quorumThreshold;
    mapping(uint64 => mapping(address => bool)) public isEpochValidator;
    mapping(uint64 => uint32) public epochThreshold;

    uint32 public configuredChainCount;
    mapping(uint256 => bool) public isChainRegistered;
    mapping(uint256 => SourceChainConfig) private _chainConfigs;

    /// @notice Highest attested source block number per chain.
    mapping(uint256 => uint64) public latestAttestedBlock;
    /// @notice Attested source block headers keyed by (sourceChainId, blockNumber).
    mapping(uint256 => mapping(uint64 => SourceBlockHeader)) private _headers;

    /// @notice Persistent replay protection by messageId and by (sourceChainId, txHash, logIndex).
    mapping(bytes32 => bool) public consumedMessages;
    mapping(bytes32 => bool) public consumedSourceLogs;
    mapping(uint256 => mapping(address => uint256)) public expectedNonce;

    /// @notice Accounting counters (never mutated on failure).
    uint256 public totalAcceptedMessages;
    mapping(uint256 => uint256) public acceptedVolumeByChain;

    // =========================================================================
    // Events
    // =========================================================================

    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event PausedStateChanged(bool paused, address indexed actor);
    event ValidatorEpochRotated(uint64 indexed epoch, uint32 threshold, uint32 validatorCount);
    event SourceChainConfigured(
        uint256 indexed sourceChainId,
        bool enabled,
        uint32 configVersion,
        uint32 requiredConfirmations,
        uint64 maxHeaderAgeSecs,
        address canonicalSourceBridge,
        uint256 maxAmountPerMessage
    );
    event FinalizedHeaderAttested(
        uint256 indexed sourceChainId,
        uint64 indexed blockNumber,
        bytes32 indexed blockHash,
        bytes32 transactionsRoot,
        bytes32 receiptsRoot,
        uint64 epoch
    );
    event MessageAcceptedWithInclusion(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        uint64 indexed sourceBlockNumber,
        bytes32 txHash,
        uint32 logIndex,
        address sender,
        address recipient,
        address token,
        uint256 amount,
        uint256 nonce
    );
    event InclusionVerificationRejected(
        bytes32 indexed messageId,
        uint256 indexed sourceChainId,
        uint64 sourceBlockNumber,
        uint8 reasonCode,
        address indexed submitter
    );

    // =========================================================================
    // Errors
    // =========================================================================

    error Unauthorized();
    error ZeroAddress();
    error ContractPaused();
    error InvalidChainId();
    error InvalidConfig();
    error TooManyChains();
    error TooManyValidators();
    error InvalidThreshold();
    error ChainNotEnabled(uint256 sourceChainId);
    error InvalidHeader();
    error ConflictingHeaderAttestation(uint256 sourceChainId, uint64 blockNumber, bytes32 existingHash, bytes32 suppliedHash);
    error InvalidHeaderEpoch(uint64 expectedEpoch, uint64 suppliedEpoch);
    error InvalidSignatureBundle();
    error QuorumNotMet(uint256 validCount, uint32 required);
    error InclusionVerificationFailed(uint8 reasonCode);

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

    // =========================================================================
    // Constructor
    // =========================================================================

    constructor(
        address initialAdmin,
        address initialGuardian,
        address[] memory initialValidators,
        uint32 initialThreshold
    ) {
        if (initialAdmin == address(0) || initialGuardian == address(0)) revert ZeroAddress();
        admin = initialAdmin;
        guardian = initialGuardian;
        emit AdminTransferred(address(0), initialAdmin);
        emit GuardianUpdated(address(0), initialGuardian);
        _rotateValidators(initialValidators, initialThreshold);
    }

    // =========================================================================
    // Governance & Configuration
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

    function rotateValidators(
        address[] calldata newValidators,
        uint32 newThreshold
    ) external onlyAdmin {
        _rotateValidators(newValidators, newThreshold);
    }

    function configureSourceChain(
        uint256 sourceChainId,
        bool enabled,
        uint32 requiredConfirmations,
        uint64 maxHeaderAgeSecs,
        address canonicalSourceBridge,
        uint256 maxAmountPerMessage
    ) external onlyAdmin {
        if (sourceChainId == 0 || sourceChainId == block.chainid) revert InvalidChainId();
        if (canonicalSourceBridge == address(0)) revert ZeroAddress();
        if (
            requiredConfirmations < MIN_CONFIRMATIONS ||
            requiredConfirmations > MAX_CONFIRMATIONS ||
            maxHeaderAgeSecs < MIN_HEADER_AGE_SECS ||
            maxHeaderAgeSecs > MAX_HEADER_AGE_SECS
        ) {
            revert InvalidConfig();
        }

        if (!isChainRegistered[sourceChainId]) {
            if (configuredChainCount >= MAX_CHAINS) revert TooManyChains();
            isChainRegistered[sourceChainId] = true;
            configuredChainCount += 1;
        }

        uint32 nextVersion = _chainConfigs[sourceChainId].configVersion + 1;
        _chainConfigs[sourceChainId] = SourceChainConfig({
            enabled: enabled,
            configVersion: nextVersion,
            requiredConfirmations: requiredConfirmations,
            maxHeaderAgeSecs: maxHeaderAgeSecs,
            canonicalSourceBridge: canonicalSourceBridge,
            maxAmountPerMessage: maxAmountPerMessage
        });

        emit SourceChainConfigured(
            sourceChainId,
            enabled,
            nextVersion,
            requiredConfirmations,
            maxHeaderAgeSecs,
            canonicalSourceBridge,
            maxAmountPerMessage
        );
    }

    function getSourceChainConfig(uint256 sourceChainId) external view returns (SourceChainConfig memory) {
        return _chainConfigs[sourceChainId];
    }

    function getSourceBlockHeader(
        uint256 sourceChainId,
        uint64 blockNumber
    ) external view returns (SourceBlockHeader memory) {
        return _headers[sourceChainId][blockNumber];
    }

    // =========================================================================
    // Header Attestation (Permissionless Submission, Quorum Verified)
    // =========================================================================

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

    function computeHeaderDigest(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash,
        bytes32 parentHash,
        bytes32 transactionsRoot,
        bytes32 receiptsRoot,
        uint64 timestamp,
        uint64 epoch
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                SOURCE_HEADER_ATTESTATION_TYPEHASH,
                sourceChainId,
                blockNumber,
                blockHash,
                parentHash,
                transactionsRoot,
                receiptsRoot,
                timestamp,
                epoch
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(sourceChainId), structHash));
    }

    /// @notice Submit a quorum-attested source block header.
    /// @dev Permissionless transport: anyone can submit, but validator quorum signatures
    ///      for the active epoch are strictly required. Conflicting headers for an already
    ///      attested (sourceChainId, blockNumber) revert explicitly.
    function submitAttestedHeader(
        uint256 sourceChainId,
        uint64 blockNumber,
        bytes32 blockHash,
        bytes32 parentHash,
        bytes32 transactionsRoot,
        bytes32 receiptsRoot,
        uint64 timestamp,
        uint64 epoch,
        bytes calldata packedSignatures
    ) external {
        if (paused) revert ContractPaused();
        if (!_chainConfigs[sourceChainId].enabled) revert ChainNotEnabled(sourceChainId);
        if (
            blockNumber == 0 ||
            blockHash == bytes32(0) ||
            transactionsRoot == bytes32(0) ||
            receiptsRoot == bytes32(0) ||
            timestamp == 0
        ) {
            revert InvalidHeader();
        }
        if (epoch != activeEpoch) revert InvalidHeaderEpoch(activeEpoch, epoch);

        SourceBlockHeader storage existing = _headers[sourceChainId][blockNumber];
        if (existing.attested) {
            if (
                existing.blockHash != blockHash ||
                existing.transactionsRoot != transactionsRoot ||
                existing.receiptsRoot != receiptsRoot
            ) {
                revert ConflictingHeaderAttestation(
                    sourceChainId,
                    blockNumber,
                    existing.blockHash,
                    blockHash
                );
            }
            return; // Idempotent for identical header
        }

        bytes32 digest = computeHeaderDigest(
            sourceChainId,
            blockNumber,
            blockHash,
            parentHash,
            transactionsRoot,
            receiptsRoot,
            timestamp,
            epoch
        );
        _verifyEpochQuorum(epoch, digest, packedSignatures);

        _headers[sourceChainId][blockNumber] = SourceBlockHeader({
            sourceChainId: sourceChainId,
            blockNumber: blockNumber,
            blockHash: blockHash,
            parentHash: parentHash,
            transactionsRoot: transactionsRoot,
            receiptsRoot: receiptsRoot,
            timestamp: timestamp,
            epoch: epoch,
            attested: true
        });

        if (blockNumber > latestAttestedBlock[sourceChainId]) {
            latestAttestedBlock[sourceChainId] = blockNumber;
        }

        emit FinalizedHeaderAttested(
            sourceChainId,
            blockNumber,
            blockHash,
            transactionsRoot,
            receiptsRoot,
            epoch
        );
    }

    // =========================================================================
    // Canonical Derivation & Domain-Separated Merkle Proof Primitives
    // =========================================================================

    function deriveMessageId(
        uint256 sourceChainId,
        uint256 targetChainId,
        address sender,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce));
    }

    function deriveSourceLogKey(
        uint256 sourceChainId,
        bytes32 txHash,
        uint32 logIndex
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, txHash, logIndex));
    }

    function computeTxLeaf(
        uint256 sourceChainId,
        uint64 sourceBlockNumber,
        bytes32 txHash,
        uint32 txIndex
    ) public pure returns (bytes32) {
        bytes32 raw = keccak256(
            abi.encode(TX_LEAF_TAG, sourceChainId, sourceBlockNumber, txHash, txIndex)
        );
        return keccak256(abi.encodePacked(MERKLE_LEAF_PREFIX, raw));
    }

    function computeReceiptLogLeaf(
        uint256 sourceChainId,
        uint64 sourceBlockNumber,
        bytes32 txHash,
        uint32 txIndex,
        uint32 logIndex,
        address sourceEmitter,
        uint8 txStatus,
        bytes32 messageId,
        bytes32 payloadHash
    ) public pure returns (bytes32) {
        bytes32 raw = keccak256(
            abi.encode(
                RECEIPT_LOG_LEAF_TAG,
                sourceChainId,
                sourceBlockNumber,
                txHash,
                txIndex,
                logIndex,
                sourceEmitter,
                txStatus,
                messageId,
                payloadHash
            )
        );
        return keccak256(abi.encodePacked(MERKLE_LEAF_PREFIX, raw));
    }

    /// @notice Verifies an indexed, domain-separated binary Merkle proof.
    /// @dev Uses `0x01 || left || right` for internal nodes so no internal node can ever
    ///      collide with a `0x00 || rawLeaf` leaf hash (second-preimage resistance).
    function verifyIndexedMerkleProof(
        bytes32 leaf,
        uint256 index,
        bytes32[] calldata proof,
        bytes32 expectedRoot
    ) public pure returns (bool) {
        if (proof.length > MAX_PROOF_DEPTH) return false;
        bytes32 computed = leaf;
        uint256 idx = index;

        for (uint256 i = 0; i < proof.length; ) {
            bytes32 sibling = proof[i];
            if ((idx & 1) == 0) {
                computed = keccak256(abi.encodePacked(MERKLE_NODE_PREFIX, computed, sibling));
            } else {
                computed = keccak256(abi.encodePacked(MERKLE_NODE_PREFIX, sibling, computed));
            }
            idx >>= 1;
            unchecked {
                ++i;
            }
        }

        // Reject proofs where index has stray high bits beyond proof depth
        if (idx != 0) return false;
        return computed == expectedRoot;
    }

    // =========================================================================
    // Core Message Inclusion Verification & Acceptance
    // =========================================================================

    function checkIncludedMessage(
        IncludedBridgeMessage calldata message,
        bytes calldata payload,
        SourceTxInclusionProof calldata proof
    ) public view returns (bool ok, uint8 reasonCode) {
        if (paused) return (false, REASON_PAUSED);

        // 1. Domain & chain config
        if (message.targetChainId != block.chainid) return (false, REASON_INVALID_DOMAIN);
        if (message.sourceChainId == 0 || message.sourceChainId == block.chainid) {
            return (false, REASON_INVALID_DOMAIN);
        }

        SourceChainConfig storage cfg = _chainConfigs[message.sourceChainId];
        if (!cfg.enabled) return (false, REASON_CHAIN_DISABLED);

        // 2. Basic field validation
        if (message.sender == address(0) || message.recipient == address(0) || message.amount == 0) {
            return (false, REASON_MALFORMED_FIELDS);
        }
        if (cfg.maxAmountPerMessage != 0 && message.amount > cfg.maxAmountPerMessage) {
            return (false, REASON_MALFORMED_FIELDS);
        }
        if (payload.length > MAX_PAYLOAD_BYTES || keccak256(payload) != message.payloadHash) {
            return (false, REASON_PAYLOAD_MISMATCH);
        }

        // 3. Canonical messageId & deadline
        bytes32 canonicalId = deriveMessageId(
            message.sourceChainId,
            message.targetChainId,
            message.sender,
            message.nonce
        );
        if (canonicalId != message.messageId) return (false, REASON_MESSAGE_ID_MISMATCH);
        if (block.timestamp >= message.deadline) return (false, REASON_MESSAGE_EXPIRED);

        // 4. Persistent replay & monotonic nonce
        if (consumedMessages[canonicalId]) return (false, REASON_REPLAYED_OR_BAD_NONCE);
        bytes32 logKey = deriveSourceLogKey(message.sourceChainId, proof.txHash, proof.logIndex);
        if (consumedSourceLogs[logKey]) return (false, REASON_REPLAYED_OR_BAD_NONCE);
        if (message.nonce != expectedNonce[message.sourceChainId][message.sender]) {
            return (false, REASON_REPLAYED_OR_BAD_NONCE);
        }

        // 5. Attested header existence, finality depth, and freshness
        SourceBlockHeader storage header = _headers[message.sourceChainId][proof.sourceBlockNumber];
        if (!header.attested) return (false, REASON_HEADER_NOT_FOUND);

        uint64 head = latestAttestedBlock[message.sourceChainId];
        if (head < proof.sourceBlockNumber || (head - proof.sourceBlockNumber) < cfg.requiredConfirmations) {
            return (false, REASON_HEADER_NOT_FINALIZED);
        }
        if (
            block.timestamp > header.timestamp &&
            (block.timestamp - header.timestamp) > cfg.maxHeaderAgeSecs
        ) {
            return (false, REASON_HEADER_STALE);
        }

        // 6. Source emitter & execution status check (reverted source txs MUST fail)
        if (proof.sourceEmitter != cfg.canonicalSourceBridge) {
            return (false, REASON_UNAUTHORIZED_EMITTER);
        }
        if (proof.txStatus != 1 || proof.txHash == bytes32(0)) {
            return (false, REASON_SOURCE_TX_REVERTED);
        }

        // 7. Cryptographic Merkle inclusion proof against attested transactionsRoot
        bytes32 txLeaf = computeTxLeaf(
            message.sourceChainId,
            proof.sourceBlockNumber,
            proof.txHash,
            proof.txIndex
        );
        if (
            !verifyIndexedMerkleProof(
                txLeaf,
                proof.txIndex,
                proof.txMerkleProof,
                header.transactionsRoot
            )
        ) {
            return (false, REASON_INVALID_TX_PROOF);
        }

        // 8. Cryptographic Merkle inclusion proof against attested receiptsRoot
        bytes32 receiptLeaf = computeReceiptLogLeaf(
            message.sourceChainId,
            proof.sourceBlockNumber,
            proof.txHash,
            proof.txIndex,
            proof.logIndex,
            proof.sourceEmitter,
            proof.txStatus,
            canonicalId,
            message.payloadHash
        );
        if (
            !verifyIndexedMerkleProof(
                receiptLeaf,
                proof.logIndex,
                proof.receiptMerkleProof,
                header.receiptsRoot
            )
        ) {
            return (false, REASON_INVALID_RECEIPT_PROOF);
        }

        return (true, REASON_OK);
    }

    function verifyAndAcceptIncludedMessage(
        IncludedBridgeMessage calldata message,
        bytes calldata payload,
        SourceTxInclusionProof calldata proof
    ) external returns (bytes32 verifiedMessageId) {
        (bool ok, uint8 reasonCode) = checkIncludedMessage(message, payload, proof);
        if (!ok) revert InclusionVerificationFailed(reasonCode);

        verifiedMessageId = _commitAcceptance(message, proof);
    }

    /// @notice Non-reverting diagnostic entry point: emits actionable, non-sensitive
    ///         diagnostics on failure and never mutates bridge accounting.
    function tryVerifyAndAcceptIncludedMessage(
        IncludedBridgeMessage calldata message,
        bytes calldata payload,
        SourceTxInclusionProof calldata proof
    ) external returns (bool accepted, uint8 reasonCode, bytes32 verifiedMessageId) {
        (accepted, reasonCode) = checkIncludedMessage(message, payload, proof);
        if (!accepted) {
            emit InclusionVerificationRejected(
                message.messageId,
                message.sourceChainId,
                proof.sourceBlockNumber,
                reasonCode,
                msg.sender
            );
            return (false, reasonCode, bytes32(0));
        }

        verifiedMessageId = _commitAcceptance(message, proof);
        return (true, REASON_OK, verifiedMessageId);
    }

    // =========================================================================
    // Internal Helpers
    // =========================================================================

    function _rotateValidators(address[] memory validators, uint32 threshold) internal {
        if (validators.length == 0 || validators.length > MAX_VALIDATORS) revert TooManyValidators();
        uint64 nextEpoch = activeEpoch + 1;
        uint32 unique = 0;

        for (uint256 i = 0; i < validators.length; i++) {
            address val = validators[i];
            if (val == address(0)) revert ZeroAddress();
            if (!isEpochValidator[nextEpoch][val]) {
                isEpochValidator[nextEpoch][val] = true;
                unique += 1;
            }
        }
        if (threshold == 0 || threshold > unique) revert InvalidThreshold();

        activeEpoch = nextEpoch;
        validatorCount = unique;
        quorumThreshold = threshold;
        epochThreshold[nextEpoch] = threshold;

        emit ValidatorEpochRotated(nextEpoch, threshold, unique);
    }

    function _verifyEpochQuorum(
        uint64 epoch,
        bytes32 digest,
        bytes calldata packedSignatures
    ) internal view {
        uint256 len = packedSignatures.length;
        if (len == 0 || len % 65 != 0) revert InvalidSignatureBundle();

        uint256 count = len / 65;
        if (count > MAX_VALIDATORS) revert InvalidSignatureBundle();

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

            if (v != 27 && v != 28) revert InvalidSignatureBundle();
            if (uint256(s) > SECP256K1_N_DIV_2) revert InvalidSignatureBundle();

            address signer = ecrecover(digest, v, r, s);
            if (signer == address(0) || signer <= lastSigner) revert InvalidSignatureBundle();
            lastSigner = signer;

            if (isEpochValidator[epoch][signer]) {
                unchecked {
                    ++validCount;
                }
            }

            unchecked {
                ++i;
            }
        }

        uint32 required = epochThreshold[epoch];
        if (validCount < required) revert QuorumNotMet(validCount, required);
    }

    function _commitAcceptance(
        IncludedBridgeMessage calldata message,
        SourceTxInclusionProof calldata proof
    ) internal returns (bytes32 verifiedMessageId) {
        verifiedMessageId = message.messageId;
        bytes32 logKey = deriveSourceLogKey(message.sourceChainId, proof.txHash, proof.logIndex);

        consumedMessages[verifiedMessageId] = true;
        consumedSourceLogs[logKey] = true;
        expectedNonce[message.sourceChainId][message.sender] = message.nonce + 1;
        totalAcceptedMessages += 1;
        acceptedVolumeByChain[message.sourceChainId] += message.amount;

        emit MessageAcceptedWithInclusion(
            verifiedMessageId,
            message.sourceChainId,
            proof.sourceBlockNumber,
            proof.txHash,
            proof.logIndex,
            message.sender,
            message.recipient,
            message.token,
            message.amount,
            message.nonce
        );
    }
}
