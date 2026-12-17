// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);

    function transferFrom(
        address from,
        address to,
        uint256 amount
    ) external returns (bool);
}

/// @title CanonicalAssetRegistry
/// @notice Keeps an asset's canonical identity stable across metadata updates.
/// @dev Canonical identity is `keccak256(chainId, tokenAddress)` and is fixed
///      at registration. Symbol, name and decimals are mutable presentation
///      metadata only: updating them bumps a version counter but can never
///      change the identity, the token address or the chain id. Escrow
///      accounting is keyed by identity, so a metadata refresh cannot strand
///      or re-attribute user backing.
contract CanonicalAssetRegistry {
    error ZeroAddress();
    error NotAdmin();
    error AssetAlreadyRegistered(bytes32 identity);
    error UnknownAsset(bytes32 identity);
    error InvalidDecimals(uint8 decimals);
    error TokenTransferFailed();
    error InsufficientLocked(uint256 available, uint256 requested);
    error Reentrancy();

    struct Asset {
        address token;
        uint256 chainId;
        string symbol;
        string name;
        uint8 decimals;
        uint64 metadataVersion;
        bool registered;
    }

    address public immutable admin;

    mapping(bytes32 => Asset) private _assets;
    mapping(address => bytes32) public identityByToken;
    mapping(bytes32 => mapping(address => uint256)) public lockedBy;
    mapping(bytes32 => uint256) public totalLocked;

    uint256 private _reentrancy = 1;

    event AssetRegistered(
        bytes32 indexed identity,
        address indexed token,
        uint256 indexed chainId,
        string symbol,
        uint8 decimals
    );
    event MetadataUpdated(
        bytes32 indexed identity,
        uint64 metadataVersion,
        string symbol,
        string name,
        uint8 decimals
    );
    event Locked(bytes32 indexed identity, address indexed user, uint256 amount);
    event Released(bytes32 indexed identity, address indexed user, uint256 amount);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier nonReentrant() {
        if (_reentrancy != 1) revert Reentrancy();
        _reentrancy = 2;
        _;
        _reentrancy = 1;
    }

    constructor(address admin_) {
        if (admin_ == address(0)) revert ZeroAddress();
        admin = admin_;
    }

    /// @notice Canonical identity for a chain/token pair. Deliberately does not
    ///         include mutable metadata such as symbol or decimals.
    function identityFor(
        uint256 chainId,
        address token
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(chainId, token));
    }

    function registerAsset(
        address token,
        string calldata symbol,
        string calldata name,
        uint8 decimals
    ) external onlyAdmin returns (bytes32 identity) {
        if (token == address(0)) revert ZeroAddress();
        identity = identityFor(block.chainid, token);
        if (_assets[identity].registered) revert AssetAlreadyRegistered(identity);

        _assets[identity] = Asset({
            token: token,
            chainId: block.chainid,
            symbol: symbol,
            name: name,
            decimals: decimals,
            metadataVersion: 1,
            registered: true
        });
        identityByToken[token] = identity;
        emit AssetRegistered(identity, token, block.chainid, symbol, decimals);
    }

    /// @notice Updates presentation metadata. The canonical identity, token
    ///         address and chain id are intentionally not parameters.
    function updateMetadata(
        bytes32 identity,
        string calldata symbol,
        string calldata name,
        uint8 decimals
    ) external onlyAdmin {
        Asset storage asset = _assets[identity];
        if (!asset.registered) revert UnknownAsset(identity);

        asset.symbol = symbol;
        asset.name = name;
        asset.decimals = decimals;
        asset.metadataVersion += 1;
        emit MetadataUpdated(
            identity,
            asset.metadataVersion,
            symbol,
            name,
            decimals
        );
    }

    function getAsset(bytes32 identity) external view returns (Asset memory) {
        if (!_assets[identity].registered) revert UnknownAsset(identity);
        return _assets[identity];
    }

    /// @notice Locks backing under the canonical identity, not the metadata.
    function lockAsset(bytes32 identity, uint256 amount) external nonReentrant {
        Asset storage asset = _assets[identity];
        if (!asset.registered) revert UnknownAsset(identity);
        (bool success, bytes memory result) = asset.token.call(
            abi.encodeCall(
                IERC20Like.transferFrom,
                (msg.sender, address(this), amount)
            )
        );
        if (!success || (result.length > 0 && !abi.decode(result, (bool))))
            revert TokenTransferFailed();
        lockedBy[identity][msg.sender] += amount;
        totalLocked[identity] += amount;
        emit Locked(identity, msg.sender, amount);
    }

    function releaseAsset(
        bytes32 identity,
        uint256 amount
    ) external nonReentrant {
        uint256 available = lockedBy[identity][msg.sender];
        if (amount == 0 || amount > available)
            revert InsufficientLocked(available, amount);
        Asset storage asset = _assets[identity];
        lockedBy[identity][msg.sender] = available - amount;
        totalLocked[identity] -= amount;
        (bool success, bytes memory result) = asset.token.call(
            abi.encodeCall(IERC20Like.transfer, (msg.sender, amount))
        );
        if (!success || (result.length > 0 && !abi.decode(result, (bool))))
            revert TokenTransferFailed();
        emit Released(identity, msg.sender, amount);
    }
}
