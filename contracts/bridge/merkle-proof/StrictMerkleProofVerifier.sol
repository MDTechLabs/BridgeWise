// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StrictMerkleProofVerifier
/// @notice Hardened Merkle proof verifier that rejects malformed proof depths,
///         non-canonical or truncated node encodings, zero-hash nodes, out-of-range
///         leaf indices, and second-preimage (leaf-as-internal-node) attacks.
/// @dev Security properties:
///      - Domain-separated hashing (RFC 6962 style):
///          * Leaf: `keccak256(0x00 || leafPayload)`
///          * Internal node: `keccak256(0x01 || left || right)`
///        Positional left/right ordering is driven by `(leafIndex >> level) & 1`.
///      - Canonical encoded proof format:
///        `declaredDepth (uint16 BE) || sibling_0 (32 bytes) || ... || sibling_{d-1} (32 bytes)`
///      - Explicitly rejects:
///          * Proof depth > `MAX_PROOF_DEPTH` (64) or != `expectedDepth`
///          * Byte lengths not matching `2 + declaredDepth * 32` (truncated or trailing bytes)
///          * Raw node byte arrays whose length is not an exact multiple of 32 bytes
///          * `bytes32(0)` roots, empty leaf payloads, or `bytes32(0)` sibling nodes
///          * `leafIndex >= (1 << depth)` (malleable high bits in leaf index)
///      - Anchors finalized Merkle roots per `(sourceChainId, sourceBlockNumber)` via
///        EIP-712 `BridgeWiseDomain` active validator quorum attestations with strictly
///        ascending signers and EIP-2 lower-half `s` malleability rejection.
///      - Persistent leaf replay protection (`consumedLeaves`) and zero accounting
///        mutation on any failed verification.
contract StrictMerkleProofVerifier {
    // =========================================================================
    // Constants
    // =========================================================================

    uint256 public constant VERIFIER_VERSION = 1;
    uint16 public constant MAX_PROOF_DEPTH = 64;
    uint256 public constant NODE_BYTES = 32;
    uint256 public constant ENCODED_DEPTH_HEADER_BYTES = 2;
    uint32 public constant MAX_CHAINS = 32;
    uint32 public constant MAX_VALIDATORS = 32;
    uint256 public constant MAX_LEAF_PAYLOAD_BYTES = 16_384;

    uint8 public constant LEAF_DOMAIN_PREFIX = 0x00;
    uint8 public constant NODE_DOMAIN_PREFIX = 0x01;

    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    bytes32 public constant MERKLE_ROOT_ATTESTATION_TYPEHASH = keccak256(
        "MerkleRootAttestation(uint256 sourceChainId,uint256 targetChainId,uint64 sourceBlockNumber,bytes32 merkleRoot,uint16 expectedDepth)"
    );

    // =========================================================================
    // Types
    // =========================================================================

    struct AnchoredRoot {
        bytes32 root;
        uint16 expectedDepth;
        bool anchored;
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
    mapping(uint256 => bool) public isSourceChainEnabled;
    mapping(uint256 => uint32) public requiredConfirmations;
    mapping(uint256 => uint64) public finalizedSourceBlock;

    /// @notice Finalized Merkle roots anchored per `(sourceChainId, sourceBlockNumber)`.
    mapping(uint256 => mapping(uint64 => AnchoredRoot)) private _anchoredRoots;

    /// @notice Persistent replay protection keyed by `keccak256(sourceChainId, sourceBlockNumber, leafIndex, leafHash)`.
    mapping(bytes32 => bool) public consumedLeaves;

    /// @notice Accounting counters (never mutated on failed verification).
    uint256 public totalVerifiedLeaves;
    mapping(uint256 => uint256) public verifiedLeavesByChain;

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
    event MerkleRootAnchored(
        uint256 indexed sourceChainId,
        uint64 indexed sourceBlockNumber,
        bytes32 merkleRoot,
        uint16 expectedDepth
    );
    event MerkleLeafConsumed(
        bytes32 indexed leafKey,
        uint256 indexed sourceChainId,
        uint64 indexed sourceBlockNumber,
        uint256 leafIndex,
        bytes32 leafHash
    );

    // =========================================================================
    // Errors
    // =========================================================================

    error UnauthorizedAdmin();
    error UnauthorizedGuardian();
    error UnauthorizedAttester();
    error ContractPaused();
    error ZeroAddress();
    error InvalidChainId();
    error ChainDisabled(uint256 sourceChainId);
    error TooManyChains();
    error TooManyValidators();
    error InvalidQuorumThreshold();
    error InvalidConfirmations();
    error NonMonotonicFinalizedBlock(uint64 currentBlock, uint64 suppliedBlock);
    error ZeroSourceBlockNumber();
    error SourceBlockNotFinalized(uint64 sourceBlockNumber, uint64 finalizedBlock, uint32 requiredConfirmations);
    error ZeroMerkleRoot();
    error RootNotAnchored(uint256 sourceChainId, uint64 sourceBlockNumber);
    error EquivocatingMerkleRoot(uint256 sourceChainId, uint64 sourceBlockNumber, bytes32 existingRoot, bytes32 suppliedRoot);
    error InvalidExpectedDepth(uint16 depth, uint16 maxDepth);
    error EncodedProofTooShort(uint256 length, uint256 minimumLength);
    error MalformedNodeEncodingLength(uint256 nodeBytesLength);
    error ProofDepthExceedsMax(uint256 depth, uint16 maxDepth);
    error DeclaredDepthLengthMismatch(uint16 declaredDepth, uint256 actualNodeCount);
    error ProofDepthMismatch(uint16 expectedDepth, uint16 actualDepth);
    error LeafIndexOutOfRange(uint256 leafIndex, uint16 depth);
    error EmptyLeafPayload();
    error LeafPayloadTooLarge(uint256 length, uint256 maxLength);
    error ZeroSiblingNode(uint256 level);
    error InvalidMerkleProof(bytes32 expectedRoot, bytes32 computedRoot);
    error LeafAlreadyConsumed(bytes32 leafKey);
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
    // Governance & Chain Configuration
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
    // Pure Domain-Separated Merkle Hashing & Strict Verification
    // =========================================================================

    /// @notice Domain-separated leaf hash: `keccak256(0x00 || leafPayload)`.
    function hashLeaf(bytes calldata leafPayload) public pure returns (bytes32) {
        if (leafPayload.length == 0) revert EmptyLeafPayload();
        if (leafPayload.length > MAX_LEAF_PAYLOAD_BYTES) {
            revert LeafPayloadTooLarge(leafPayload.length, MAX_LEAF_PAYLOAD_BYTES);
        }
        return keccak256(abi.encodePacked(LEAF_DOMAIN_PREFIX, leafPayload));
    }

    /// @notice Domain-separated internal node hash: `keccak256(0x01 || left || right)`.
    function hashNode(bytes32 left, bytes32 right) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(NODE_DOMAIN_PREFIX, left, right));
    }

    /// @notice Verifies a canonical depth-prefixed encoded Merkle proof:
    ///         `declaredDepth (uint16 BE) || sibling_0 (32 bytes) || ... || sibling_{d-1} (32 bytes)`.
    /// @dev Reverts with actionable custom errors on any malformed depth, node encoding,
    ///      zero node, out-of-range leaf index, or root mismatch.
    function verifyEncodedProof(
        bytes calldata encodedProof,
        uint16 expectedDepth,
        bytes32 root,
        bytes calldata leafPayload,
        uint256 leafIndex
    ) public pure returns (bytes32 leafHash) {
        if (encodedProof.length < ENCODED_DEPTH_HEADER_BYTES) {
            revert EncodedProofTooShort(encodedProof.length, ENCODED_DEPTH_HEADER_BYTES);
        }

        uint16 declaredDepth;
        assembly {
            declaredDepth := shr(240, calldataload(encodedProof.offset))
        }

        bytes calldata rawNodes = encodedProof[ENCODED_DEPTH_HEADER_BYTES:];
        if (rawNodes.length % NODE_BYTES != 0) {
            revert MalformedNodeEncodingLength(rawNodes.length);
        }

        uint256 actualNodeCount = rawNodes.length / NODE_BYTES;
        if (declaredDepth > MAX_PROOF_DEPTH) {
            revert ProofDepthExceedsMax(declaredDepth, MAX_PROOF_DEPTH);
        }
        if (actualNodeCount != uint256(declaredDepth)) {
            revert DeclaredDepthLengthMismatch(declaredDepth, actualNodeCount);
        }

        return verifyRawNodesProof(rawNodes, expectedDepth, root, leafPayload, leafIndex);
    }

    /// @notice Verifies raw concatenated 32-byte sibling nodes against `expectedDepth`,
    ///         `root`, `leafPayload`, and `leafIndex`.
    function verifyRawNodesProof(
        bytes calldata rawNodes,
        uint16 expectedDepth,
        bytes32 root,
        bytes calldata leafPayload,
        uint256 leafIndex
    ) public pure returns (bytes32 leafHash) {
        if (root == bytes32(0)) revert ZeroMerkleRoot();
        if (expectedDepth == 0 || expectedDepth > MAX_PROOF_DEPTH) {
            revert InvalidExpectedDepth(expectedDepth, MAX_PROOF_DEPTH);
        }
        if (rawNodes.length % NODE_BYTES != 0) {
            revert MalformedNodeEncodingLength(rawNodes.length);
        }

        uint256 actualDepth = rawNodes.length / NODE_BYTES;
        if (actualDepth > MAX_PROOF_DEPTH) {
            revert ProofDepthExceedsMax(actualDepth, MAX_PROOF_DEPTH);
        }
        if (actualDepth != uint256(expectedDepth)) {
            revert ProofDepthMismatch(expectedDepth, uint16(actualDepth));
        }

        // Enforce leafIndex < 2^expectedDepth so extra high bits cannot create malleable indices.
        if (expectedDepth < 64) {
            uint256 maxLeaves = uint256(1) << expectedDepth;
            if (leafIndex >= maxLeaves) {
                revert LeafIndexOutOfRange(leafIndex, expectedDepth);
            }
        } else if (leafIndex > type(uint64).max) {
            revert LeafIndexOutOfRange(leafIndex, expectedDepth);
        }

        leafHash = hashLeaf(leafPayload);
        bytes32 computed = leafHash;
        uint256 idx = leafIndex;

        for (uint256 level = 0; level < actualDepth; ) {
            bytes32 sibling;
            assembly {
                sibling := calldataload(add(rawNodes.offset, mul(level, 32)))
            }
            if (sibling == bytes32(0)) {
                revert ZeroSiblingNode(level);
            }

            if ((idx & 1) == 0) {
                computed = hashNode(computed, sibling);
            } else {
                computed = hashNode(sibling, computed);
            }

            idx >>= 1;
            unchecked {
                ++level;
            }
        }

        if (computed != root) {
            revert InvalidMerkleProof(root, computed);
        }
    }

    // =========================================================================
    // Anchored Root & Finalized Leaf Consumption
    // =========================================================================

    function getAnchoredRoot(
        uint256 sourceChainId,
        uint64 sourceBlockNumber
    ) external view returns (AnchoredRoot memory) {
        return _anchoredRoots[sourceChainId][sourceBlockNumber];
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

    function computeRootAttestationDigest(
        uint256 sourceChainId,
        uint64 sourceBlockNumber,
        bytes32 merkleRoot,
        uint16 expectedDepth
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                MERKLE_ROOT_ATTESTATION_TYPEHASH,
                sourceChainId,
                block.chainid,
                sourceBlockNumber,
                merkleRoot,
                expectedDepth
            )
        );
        return keccak256(
            abi.encodePacked("\x19\x01", domainSeparator(sourceChainId), structHash)
        );
    }

    function computeLeafKey(
        uint256 sourceChainId,
        uint64 sourceBlockNumber,
        uint256 leafIndex,
        bytes32 leafHash
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, sourceBlockNumber, leafIndex, leafHash));
    }

    /// @notice Anchor a finalized Merkle root with its exact expected tree depth,
    ///         authorized by the active validator quorum.
    function anchorFinalizedRoot(
        uint256 sourceChainId,
        uint64 sourceBlockNumber,
        bytes32 merkleRoot,
        uint16 expectedDepth,
        bytes calldata packedSignatures
    ) external whenNotPaused {
        if (!isSourceChainEnabled[sourceChainId]) revert ChainDisabled(sourceChainId);
        if (sourceBlockNumber == 0) revert ZeroSourceBlockNumber();
        if (merkleRoot == bytes32(0)) revert ZeroMerkleRoot();
        if (expectedDepth == 0 || expectedDepth > MAX_PROOF_DEPTH) {
            revert InvalidExpectedDepth(expectedDepth, MAX_PROOF_DEPTH);
        }

        uint64 finalizedBlock = finalizedSourceBlock[sourceChainId];
        uint32 reqConfs = requiredConfirmations[sourceChainId];
        if (
            finalizedBlock < sourceBlockNumber ||
            (finalizedBlock - sourceBlockNumber) < reqConfs
        ) {
            revert SourceBlockNotFinalized(sourceBlockNumber, finalizedBlock, reqConfs);
        }

        AnchoredRoot storage existing = _anchoredRoots[sourceChainId][sourceBlockNumber];
        if (existing.anchored) {
            if (existing.root != merkleRoot || existing.expectedDepth != expectedDepth) {
                revert EquivocatingMerkleRoot(
                    sourceChainId,
                    sourceBlockNumber,
                    existing.root,
                    merkleRoot
                );
            }
            return;
        }

        bytes32 digest = computeRootAttestationDigest(
            sourceChainId,
            sourceBlockNumber,
            merkleRoot,
            expectedDepth
        );
        _verifyQuorumSignatures(digest, packedSignatures);

        existing.root = merkleRoot;
        existing.expectedDepth = expectedDepth;
        existing.anchored = true;

        emit MerkleRootAnchored(sourceChainId, sourceBlockNumber, merkleRoot, expectedDepth);
    }

    /// @notice Verifies an encoded Merkle proof against an anchored finalized root and
    ///         consumes the leaf to prevent replay. Never mutates accounting on failure.
    function verifyAndConsumeLeaf(
        uint256 sourceChainId,
        uint64 sourceBlockNumber,
        uint256 leafIndex,
        bytes calldata leafPayload,
        bytes calldata encodedProof
    ) external whenNotPaused returns (bytes32 leafKey, bytes32 leafHash) {
        if (!isSourceChainEnabled[sourceChainId]) revert ChainDisabled(sourceChainId);

        AnchoredRoot storage anchored = _anchoredRoots[sourceChainId][sourceBlockNumber];
        if (!anchored.anchored) {
            revert RootNotAnchored(sourceChainId, sourceBlockNumber);
        }

        leafHash = verifyEncodedProof(
            encodedProof,
            anchored.expectedDepth,
            anchored.root,
            leafPayload,
            leafIndex
        );

        leafKey = computeLeafKey(sourceChainId, sourceBlockNumber, leafIndex, leafHash);
        if (consumedLeaves[leafKey]) {
            revert LeafAlreadyConsumed(leafKey);
        }

        // Effects (CEI)
        consumedLeaves[leafKey] = true;
        totalVerifiedLeaves += 1;
        verifiedLeavesByChain[sourceChainId] += 1;

        emit MerkleLeafConsumed(
            leafKey,
            sourceChainId,
            sourceBlockNumber,
            leafIndex,
            leafHash
        );
    }

    // =========================================================================
    // Internal Quorum Verification
    // =========================================================================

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
