// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title DestinationBindingVerifier
/// @notice Binds every bridge intent to an explicit destination contract and
///         bridge domain so an attestation cannot be executed against another
///         deployment, chain or bridge instance.
/// @dev The signed digest commits to the destination contract address and the
///      bridge domain id in addition to the usual message fields. Verification
///      rejects intents whose declared destination/domain do not match this
///      deployment, even if the signature over the declared values is valid.
contract DestinationBindingVerifier {
    error WrongDestination(address expected, address actual);
    error WrongBridgeDomain(bytes32 expected, bytes32 actual);
    error WrongChain(uint256 expected, uint256 actual);
    error StaleIntent(uint256 deadline, uint256 nowTimestamp);
    error IntentAlreadyConsumed(bytes32 intentId);
    error InvalidNonce(uint256 expected, uint256 actual);
    error InvalidSignatureLength(uint256 length);
    error InvalidSignatureV(uint8 v);
    error MalleableSignature();
    error InvalidSignature();
    error UnauthorizedSigner(address signer);
    error ContractPaused();
    error NotAdmin();
    error NotGuardian();
    error ZeroAddress();

    bytes32 public constant DOMAIN_TYPEHASH = keccak256(
        "BridgeWiseDestinationDomain(string name,string version,uint256 chainId,address verifyingContract,bytes32 bridgeDomain)"
    );
    bytes32 public constant INTENT_TYPEHASH = keccak256(
        "BridgeIntent(bytes32 intentId,uint256 sourceChainId,address sourceSender,address destinationContract,bytes32 bridgeDomain,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );
    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct BridgeIntent {
        bytes32 intentId;
        uint256 sourceChainId;
        address sourceSender;
        address destinationContract;
        bytes32 bridgeDomain;
        address token;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
        bytes32 payloadHash;
    }

    bytes32 public immutable bridgeDomain;
    uint256 public immutable destinationChainId;
    address public immutable destinationContract;

    address public admin;
    address public guardian;
    bool public paused;

    mapping(address => bool) public isValidator;
    uint32 public validatorCount;
    mapping(bytes32 => bool) public consumed;
    mapping(address => uint256) public nextNonce;

    event ValidatorSet(address indexed validator, bool allowed);
    event IntentConsumed(
        bytes32 indexed intentId,
        address indexed signer,
        address indexed destinationContract,
        bytes32 bridgeDomain,
        uint256 nonce
    );
    event Paused(address indexed account);
    event Unpaused(address indexed account);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    constructor(
        bytes32 bridgeDomain_,
        uint256 destinationChainId_,
        address admin_,
        address guardian_,
        address[] memory validators_
    ) {
        if (admin_ == address(0) || guardian_ == address(0)) revert ZeroAddress();
        if (bridgeDomain_ == bytes32(0)) revert WrongBridgeDomain(bridgeDomain_, bytes32(0));
        bridgeDomain = bridgeDomain_;
        destinationChainId = destinationChainId_;
        destinationContract = address(this);
        admin = admin_;
        guardian = guardian_;
        for (uint256 i = 0; i < validators_.length; i++) {
            if (validators_[i] == address(0)) revert ZeroAddress();
            if (!isValidator[validators_[i]]) {
                isValidator[validators_[i]] = true;
                validatorCount++;
                emit ValidatorSet(validators_[i], true);
            }
        }
    }

    function setValidator(address validator, bool allowed) external onlyAdmin {
        if (validator == address(0)) revert ZeroAddress();
        if (isValidator[validator] != allowed) {
            isValidator[validator] = allowed;
            validatorCount = allowed ? validatorCount + 1 : validatorCount - 1;
            emit ValidatorSet(validator, allowed);
        }
    }

    function pause() external {
        if (msg.sender != admin && msg.sender != guardian) revert NotGuardian();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external {
        if (msg.sender != admin && msg.sender != guardian) revert NotGuardian();
        paused = false;
        emit Unpaused(msg.sender);
    }

    function domainSeparator() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    DOMAIN_TYPEHASH,
                    DOMAIN_NAME_HASH,
                    DOMAIN_VERSION_HASH,
                    block.chainid,
                    destinationContract,
                    bridgeDomain
                )
            );
    }

    function structHash(BridgeIntent memory intent) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    INTENT_TYPEHASH,
                    intent.intentId,
                    intent.sourceChainId,
                    intent.sourceSender,
                    intent.destinationContract,
                    intent.bridgeDomain,
                    intent.token,
                    intent.amount,
                    intent.nonce,
                    intent.deadline,
                    intent.payloadHash
                )
            );
    }

    function hashIntent(BridgeIntent memory intent) public view returns (bytes32) {
        return
            keccak256(
                abi.encodePacked("\x19\x01", domainSeparator(), structHash(intent))
            );
    }

    /// @notice Verifies that an intent targets this contract, chain and bridge
    ///         domain, then consumes it.
    function verifyAndConsume(
        BridgeIntent calldata intent,
        bytes calldata signature
    ) external whenNotPaused returns (address signer) {
        if (intent.destinationContract != destinationContract)
            revert WrongDestination(destinationContract, intent.destinationContract);
        if (intent.bridgeDomain != bridgeDomain)
            revert WrongBridgeDomain(bridgeDomain, intent.bridgeDomain);
        if (destinationChainId != block.chainid)
            revert WrongChain(block.chainid, destinationChainId);
        if (intent.deadline < block.timestamp)
            revert StaleIntent(intent.deadline, block.timestamp);
        if (consumed[intent.intentId]) revert IntentAlreadyConsumed(intent.intentId);

        signer = _recover(hashIntent(intent), signature);
        if (!isValidator[signer]) revert UnauthorizedSigner(signer);

        uint256 expectedNonce = nextNonce[signer];
        if (intent.nonce != expectedNonce)
            revert InvalidNonce(expectedNonce, intent.nonce);

        consumed[intent.intentId] = true;
        nextNonce[signer] = expectedNonce + 1;
        emit IntentConsumed(
            intent.intentId,
            signer,
            intent.destinationContract,
            intent.bridgeDomain,
            intent.nonce
        );
    }

    function _recover(
        bytes32 digest,
        bytes calldata signature
    ) internal pure returns (address) {
        if (signature.length != 65)
            revert InvalidSignatureLength(signature.length);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidSignatureV(v);
        if (uint256(s) > SECP256K1_N_DIV_2) revert MalleableSignature();
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
        return signer;
    }
}
