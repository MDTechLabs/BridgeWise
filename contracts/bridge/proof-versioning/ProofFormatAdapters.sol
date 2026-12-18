// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    IProofFormatAdapter,
    IValidatorSetView,
    VersionedMessage
} from "./VersionedProofVerifier.sol";

/// @dev Shared ECDSA quorum verification helper for versioned proof adapters.
abstract contract BaseQuorumProofAdapter is IProofFormatAdapter {
    uint32 public constant MAX_VALIDATORS = 32;
    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant BRIDGEWISE_DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)"
    );

    error InvalidSignatureLength();
    error TooManySignatures(uint256 supplied, uint256 maxAllowed);
    error InvalidSignatureV(uint256 index, uint8 v);
    error MalleableSignatureS(uint256 index);
    error InvalidRecoveredSigner(uint256 index);
    error UnsortedOrDuplicateSigner(uint256 index);
    error QuorumNotMet(uint256 validSignatures, uint256 requiredThreshold);

    function _domainSeparator(
        bytes32 versionHash,
        uint256 sourceChainId,
        address verifyingBridge
    ) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                BRIDGEWISE_DOMAIN_TYPEHASH,
                DOMAIN_NAME_HASH,
                versionHash,
                sourceChainId,
                block.chainid,
                verifyingBridge
            )
        );
    }

    function _verifyQuorum(
        address verifyingBridge,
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

        IValidatorSetView validatorSet = IValidatorSetView(verifyingBridge);
        uint32 threshold = validatorSet.quorumThreshold();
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

            if (validatorSet.isValidator(signer)) {
                unchecked {
                    ++validCount;
                }
            }

            unchecked {
                ++i;
            }
        }

        if (validCount < threshold) {
            revert QuorumNotMet(validCount, threshold);
        }
    }
}

/// @title ProofFormatV1Adapter
/// @notice Proof format V1: EIP-712 domain version `"1"` with raw packed 65-byte ECDSA quorum signatures.
contract ProofFormatV1Adapter is BaseQuorumProofAdapter {
    uint16 public constant VERSION = 1;
    uint8 public constant PROOF_TYPE_QUORUM = 1;

    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");
    bytes32 public constant MESSAGE_V1_TYPEHASH = keccak256(
        "VersionedBridgeMessageV1(bytes32 messageId,uint256 sourceChainId,uint256 targetChainId,uint64 sourceBlockNumber,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );

    function proofFormatVersion() external pure override returns (uint16) {
        return VERSION;
    }

    function supportsProofType(uint8 proofType) external pure override returns (bool) {
        return proofType == PROOF_TYPE_QUORUM;
    }

    function computeDigestV1(
        address verifyingBridge,
        VersionedMessage calldata message
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                MESSAGE_V1_TYPEHASH,
                message.messageId,
                message.sourceChainId,
                message.targetChainId,
                message.sourceBlockNumber,
                message.sender,
                message.recipient,
                message.token,
                message.amount,
                message.nonce,
                message.deadline,
                message.payloadHash
            )
        );
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                _domainSeparator(DOMAIN_VERSION_HASH, message.sourceChainId, verifyingBridge),
                structHash
            )
        );
    }

    function verifyProofPayload(
        address verifyingBridge,
        VersionedMessage calldata message,
        uint8,
        uint8,
        bytes calldata proofPayload
    ) external view override returns (bytes32 proofDigest) {
        proofDigest = computeDigestV1(verifyingBridge, message);
        _verifyQuorum(verifyingBridge, proofDigest, proofPayload);
    }
}

/// @title ProofFormatV2Adapter
/// @notice Proof format V2: EIP-712 domain version `"2"` binding `proofFormatVersion`,
///         `proofType`, `flags`, and a 32-byte `stateRoot` commitment into the signed digest.
/// @dev Proof payload layout: `stateRoot (32 bytes) || packedSignatures (65 * k bytes)`.
contract ProofFormatV2Adapter is BaseQuorumProofAdapter {
    uint16 public constant VERSION = 2;
    uint8 public constant PROOF_TYPE_QUORUM = 1;
    uint8 public constant PROOF_TYPE_STATE_BOUND_QUORUM = 2;

    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("2");
    bytes32 public constant MESSAGE_V2_TYPEHASH = keccak256(
        "VersionedBridgeMessageV2(uint16 proofFormatVersion,uint8 proofType,uint8 flags,bytes32 stateRoot,bytes32 messageId,uint256 sourceChainId,uint256 targetChainId,uint64 sourceBlockNumber,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );

    error MalformedV2ProofPayload(uint256 length);
    error ZeroStateRoot();

    function proofFormatVersion() external pure override returns (uint16) {
        return VERSION;
    }

    function supportsProofType(uint8 proofType) external pure override returns (bool) {
        return proofType == PROOF_TYPE_QUORUM || proofType == PROOF_TYPE_STATE_BOUND_QUORUM;
    }

    function computeDigestV2(
        address verifyingBridge,
        VersionedMessage calldata message,
        uint8 proofType,
        uint8 flags,
        bytes32 stateRoot
    ) public view returns (bytes32) {
        bytes memory head = abi.encode(
            MESSAGE_V2_TYPEHASH,
            VERSION,
            proofType,
            flags,
            stateRoot,
            message.messageId,
            message.sourceChainId,
            message.targetChainId
        );
        bytes memory tail = abi.encode(
            message.sourceBlockNumber,
            message.sender,
            message.recipient,
            message.token,
            message.amount,
            message.nonce,
            message.deadline,
            message.payloadHash
        );
        bytes32 structHash = keccak256(bytes.concat(head, tail));
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                _domainSeparator(DOMAIN_VERSION_HASH, message.sourceChainId, verifyingBridge),
                structHash
            )
        );
    }

    function verifyProofPayload(
        address verifyingBridge,
        VersionedMessage calldata message,
        uint8 proofType,
        uint8 flags,
        bytes calldata proofPayload
    ) external view override returns (bytes32 proofDigest) {
        if (proofPayload.length < 32 + 65) {
            revert MalformedV2ProofPayload(proofPayload.length);
        }

        bytes32 stateRoot;
        assembly {
            stateRoot := calldataload(proofPayload.offset)
        }
        if (stateRoot == bytes32(0)) revert ZeroStateRoot();

        bytes calldata packedSignatures = proofPayload[32:];
        proofDigest = computeDigestV2(verifyingBridge, message, proofType, flags, stateRoot);
        _verifyQuorum(verifyingBridge, proofDigest, packedSignatures);
    }
}
