// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title EnvironmentReplayGuard
/// @notice Binds bridge attestations to a single deployment environment
///         (testnet or mainnet) so a message signed for one environment can
///         never be replayed against the other.
/// @dev The signed digest commits to:
///      - the EIP-712 domain (name, version, chain id, environment tag and the
///        verifying bridge address), and
///      - the message body (message id, sender, recipient, amount, nonce,
///        deadline and payload hash).
///      A testnet attestation therefore cannot be replayed on mainnet even when
///      both deployments share the same chain id, bridge address and message id.
contract EnvironmentReplayGuard {
    enum Environment {
        Testnet,
        Mainnet
    }

    error WrongEnvironment(Environment expected, Environment actual);
    error StaleMessage(uint256 deadline, uint256 nowTimestamp);
    error MessageAlreadyConsumed(bytes32 messageId);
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
        "BridgeWiseEnvironmentDomain(string name,string version,uint256 chainId,uint8 environment,address verifyingContract)"
    );
    bytes32 public constant MESSAGE_TYPEHASH = keccak256(
        "EnvironmentBoundMessage(bytes32 messageId,address sender,address recipient,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)"
    );
    bytes32 public constant DOMAIN_NAME_HASH = keccak256("BridgeWise");
    bytes32 public constant DOMAIN_VERSION_HASH = keccak256("1");

    uint256 private constant SECP256K1_N_DIV_2 =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct Message {
        bytes32 messageId;
        address sender;
        address recipient;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
        bytes32 payloadHash;
    }

    Environment public immutable environment;
    address public immutable bridge;

    address public admin;
    address public guardian;
    bool public paused;

    mapping(address => bool) public isValidator;
    uint32 public validatorCount;

    mapping(bytes32 => bool) public consumed;
    mapping(address => uint256) public nextNonce;

    event ValidatorSet(address indexed validator, bool allowed);
    event MessageConsumed(
        bytes32 indexed messageId,
        address indexed signer,
        Environment environment,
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
        Environment environment_,
        address admin_,
        address guardian_,
        address[] memory validators_
    ) {
        if (admin_ == address(0) || guardian_ == address(0)) revert ZeroAddress();
        environment = environment_;
        bridge = address(this);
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

    /// @notice Domain separator for a given environment. Exposed so off-chain
    ///         signers and tests can reproduce the digest exactly.
    function domainSeparator(Environment env) public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    DOMAIN_TYPEHASH,
                    DOMAIN_NAME_HASH,
                    DOMAIN_VERSION_HASH,
                    block.chainid,
                    uint8(env),
                    bridge
                )
            );
    }

    function structHash(Message memory message) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    MESSAGE_TYPEHASH,
                    message.messageId,
                    message.sender,
                    message.recipient,
                    message.amount,
                    message.nonce,
                    message.deadline,
                    message.payloadHash
                )
            );
    }

    function hashMessage(
        Message memory message,
        Environment env
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(
                    "\x19\x01",
                    domainSeparator(env),
                    structHash(message)
                )
            );
    }

    /// @notice Verifies an attestation for this deployment's environment and
    ///         consumes its message id and signer nonce.
    function verifyAndConsume(
        Message calldata message,
        Environment env,
        bytes calldata signature
    ) external whenNotPaused returns (address signer) {
        if (env != environment) revert WrongEnvironment(environment, env);
        if (message.deadline < block.timestamp)
            revert StaleMessage(message.deadline, block.timestamp);
        if (consumed[message.messageId])
            revert MessageAlreadyConsumed(message.messageId);

        bytes32 digest = hashMessage(message, env);
        signer = _recover(digest, signature);
        if (!isValidator[signer]) revert UnauthorizedSigner(signer);

        uint256 expectedNonce = nextNonce[signer];
        if (message.nonce != expectedNonce)
            revert InvalidNonce(expectedNonce, message.nonce);

        consumed[message.messageId] = true;
        nextNonce[signer] = expectedNonce + 1;
        emit MessageConsumed(message.messageId, signer, env, message.nonce);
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
