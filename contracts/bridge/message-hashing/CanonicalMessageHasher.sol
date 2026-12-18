// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CanonicalMessageHasher
/// @notice Normative on-chain reference implementation of BridgeWise cross-chain
///         message hashing, domain separation, and EIP-712 quorum verification
///         conforming to `docs/SIGNATURE_SPECIFICATION.md` (v1).
/// @dev Verified byte-for-byte against cross-language test vectors in
///      `test/bridge/message-hashing/vectors/canonical-message-hashing-vectors.json`
///      and `packages/verification/src/message-hashing`.
contract CanonicalMessageHasher {
    // =========================================================================
    // Normative Specification Constants (v1)
    // =========================================================================

    uint8 public constant SPEC_VERSION = 1;
    uint32 public constant MAX_VALIDATORS = 32;

    /// @dev Half of secp256k1 curve order `n` (EIP-2 malleability protection).
    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    /// @dev docs/SIGNATURE_SPECIFICATION.md §3
    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    /// @dev docs/SIGNATURE_SPECIFICATION.md §4
    bytes32 public constant BRIDGE_MESSAGE_TYPEHASH = keccak256(
        "BridgeMessage(bytes32 messageId,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );

    // =========================================================================
    // Types
    // =========================================================================

    struct BridgeWiseDomain {
        uint256 sourceChainId;
        uint256 targetChainId;
        address bridgeAddress;
    }

    struct BridgeMessage {
        bytes32 messageId;
        address sender;
        address recipient;
        address token;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
        bytes32 payloadHash;
    }

    // =========================================================================
    // Errors
    // =========================================================================

    error InvalidSignatureLength(uint256 length);
    error TooManySignatures(uint256 count, uint32 maxAllowed);
    error InvalidSignatureV(uint256 index, uint8 v);
    error MalleableSignatureS(uint256 index, bytes32 s);
    error InvalidRecoveredSigner(uint256 index);
    error NonAscendingOrDuplicateSigner(uint256 index, address previous, address current);
    error UnauthorizedSigner(uint256 index, address signer);
    error InsufficientQuorum(uint256 validCount, uint32 threshold);
    error PayloadHashMismatch(bytes32 expected, bytes32 supplied);
    error MessageIdMismatch(bytes32 expected, bytes32 supplied);
    error SameChainDomain(uint256 chainId);
    error ZeroChainId();
    error ZeroBridgeAddress();

    // =========================================================================
    // Canonical Derivation & Hashing Functions
    // =========================================================================

    /// @notice Derives canonical `messageId = keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce))`.
    function deriveMessageId(
        uint256 sourceChainId,
        uint256 targetChainId,
        address sender,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce));
    }

    /// @notice Computes `payloadHash = keccak256(data)`.
    function hashPayload(bytes calldata data) public pure returns (bytes32) {
        return keccak256(data);
    }

    /// @notice Computes the EIP-712 domain separator for an explicit domain.
    function computeDomainSeparator(
        uint256 sourceChainId,
        uint256 targetChainId,
        address bridgeAddress
    ) public pure returns (bytes32) {
        if (sourceChainId == 0 || targetChainId == 0) revert ZeroChainId();
        if (sourceChainId == targetChainId) revert SameChainDomain(sourceChainId);
        if (bridgeAddress == address(0)) revert ZeroBridgeAddress();

        return keccak256(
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

    /// @notice Computes EIP-712 `hashStruct(BridgeMessage)`.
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

    /// @notice Computes final EIP-712 digest `keccak256("\x19\x01" || domainSeparator || hashStruct)`.
    function computeMessageDigest(
        BridgeWiseDomain calldata domain,
        BridgeMessage calldata message
    ) public pure returns (bytes32 digest, bytes32 domainSep, bytes32 structHash) {
        domainSep = computeDomainSeparator(
            domain.sourceChainId,
            domain.targetChainId,
            domain.bridgeAddress
        );
        structHash = hashBridgeMessage(message);
        digest = keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
    }

    /// @notice Validates payloadHash, canonical messageId, and computes full EIP-712 digest.
    function verifyAndHashMessage(
        BridgeWiseDomain calldata domain,
        BridgeMessage calldata message,
        bytes calldata payload
    ) external pure returns (bytes32 digest, bytes32 domainSep, bytes32 structHash) {
        bytes32 computedPayloadHash = keccak256(payload);
        if (computedPayloadHash != message.payloadHash) {
            revert PayloadHashMismatch(computedPayloadHash, message.payloadHash);
        }
        bytes32 expectedId = deriveMessageId(
            domain.sourceChainId,
            domain.targetChainId,
            message.sender,
            message.nonce
        );
        if (expectedId != message.messageId) {
            revert MessageIdMismatch(expectedId, message.messageId);
        }
        return computeMessageDigest(domain, message);
    }

    /// @notice Verifies a packed 65-byte-per-signature quorum bundle against `digest`
    ///         and an explicit `authorizedValidators` list.
    /// @dev Enforces strict ascending signer order, EIP-2 low-`s`, v in {27, 28},
    ///      non-zero recovery, and threshold >= `threshold`.
    function verifyQuorumSignatures(
        bytes32 digest,
        bytes calldata packedSignatures,
        address[] calldata authorizedValidators,
        uint32 threshold
    ) external pure returns (address[] memory recoveredSigners) {
        uint256 len = packedSignatures.length;
        if (len == 0 || len % 65 != 0) revert InvalidSignatureLength(len);

        uint256 count = len / 65;
        if (count > MAX_VALIDATORS) revert TooManySignatures(count, MAX_VALIDATORS);
        if (threshold == 0 || count < threshold) revert InsufficientQuorum(count, threshold);

        recoveredSigners = new address[](count);
        address lastSigner = address(0);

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

            if (v != 27 && v != 28) revert InvalidSignatureV(i, v);
            if (uint256(s) > SECP256K1_N_DIV_2) revert MalleableSignatureS(i, s);

            address signer = ecrecover(digest, v, r, s);
            if (signer == address(0)) revert InvalidRecoveredSigner(i);
            if (signer <= lastSigner) {
                revert NonAscendingOrDuplicateSigner(i, lastSigner, signer);
            }
            if (!_isAuthorized(signer, authorizedValidators)) {
                revert UnauthorizedSigner(i, signer);
            }

            lastSigner = signer;
            recoveredSigners[i] = signer;

            unchecked {
                ++i;
            }
        }
    }

    function _isAuthorized(
        address signer,
        address[] calldata authorizedValidators
    ) internal pure returns (bool) {
        for (uint256 i = 0; i < authorizedValidators.length; ) {
            if (authorizedValidators[i] == signer) return true;
            unchecked {
                ++i;
            }
        }
        return false;
    }
}
