// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title IWETH Minimal interface for wrapped native token.
interface IWETH {
    function deposit() external payable;
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title IBridgeVault Minimal interface for the core bridge vault.
interface IBridgeVault {
    function lock(
        uint32 destinationChainId,
        address token,
        uint256 amount,
        bytes32 recipient
    ) external;
}

/// @title IAssetRegistry Minimal interface for the supported asset/chain registry.
interface IAssetRegistry {
    function isSupportedChain(uint32 chainId) external view returns (bool);
    function isSupportedAsset(uint32 chainId, address asset) external view returns (bool);
    function wrappedNative(uint32 chainId) external view returns (address);
}

/// @title NativeBridgeRouter
/// @notice Accepts native gas tokens (ETH, XLM), auto-wraps them to
///         ERC-20/WETH, and dispatches cross-chain lock events in a single
///         transaction — removing the need for users to manually deposit
///         into wrapped token contracts before bridging.
contract NativeBridgeRouter is ReentrancyGuard {
    event NativeBridged(
        uint32 indexed destinationChainId,
        address indexed sender,
        uint256 amount,
        bytes32 recipient
    );

    IWETH public immutable weth;
    IBridgeVault public immutable vault;
    IAssetRegistry public immutable registry;
    uint32 public immutable localChainId;

    error ZeroValue();
    error InsufficientBalance();
    error RefundFailed();
    error UnsupportedChain(uint32 chainId);
    error UnsupportedAsset(address asset);
    error InvalidWrappedNative(address expected, address actual);
    error InvalidRecipient();
    error InvalidRegistry();
    error InvalidChainId();
    error WrapFailed();
    error ApprovalFailed();

    constructor(address _weth, address _vault, address _registry, uint32 _localChainId) {
        if (_weth == address(0) || _vault == address(0) || _registry == address(0)) {
            revert InvalidRegistry();
        }
        if (_localChainId == 0) {
            revert InvalidChainId();
        }
        weth = IWETH(_weth);
        vault = IBridgeVault(_vault);
        registry = IAssetRegistry(_registry);
        localChainId = _localChainId;
    }

    /// @notice Receive native ETH (e.g. from a plain transfer).
    receive() external payable {}

    /// @notice Wrap native ETH and bridge it in a single call.
    /// @param destinationChainId Target chain for the cross-chain transfer.
    /// @param recipient          32-byte normalized recipient on destination.
    function depositNative(
        uint32 destinationChainId,
        bytes32 recipient
    ) external payable nonReentrant {
        uint256 value = msg.value;
        if (value == 0) revert ZeroValue();
        if (recipient == bytes32(0)) revert InvalidRecipient();

        // Validate the hop against the supported chain/asset registry.
        if (!registry.isSupportedChain(destinationChainId)) {
            revert UnsupportedChain(destinationChainId);
        }
        if (!registry.isSupportedChain(localChainId)) {
            revert UnsupportedChain(localChainId);
        }

        // Normalize native -> wrapped-native identifiers for both ends of the hop.
        address localWrapped = registry.wrappedNative(localChainId);
        if (localWrapped != address(weth)) {
            revert InvalidWrappedNative(address(weth), localWrapped);
        }
        address destWrapped = registry.wrappedNative(destinationChainId);
        if (destWrapped == address(0)) {
            revert UnsupportedAsset(destWrapped);
        }
        if (!registry.isSupportedAsset(localChainId, address(weth))) {
            revert UnsupportedAsset(address(weth));
        }
        if (!registry.isSupportedAsset(destinationChainId, destWrapped)) {
            revert UnsupportedAsset(destWrapped);
        }

        // Wrap native -> WETH and verify balance increased by msg.value.
        uint256 balanceBefore = weth.balanceOf(address(this));
        weth.deposit{value: value}();
        if (weth.balanceOf(address(this)) < balanceBefore + value) {
            revert WrapFailed();
        }

        // Approve the vault to pull WETH.
        if (!weth.approve(address(vault), value)) {
            revert ApprovalFailed();
        }

        // Lock in the bridge vault using the normalized wrapped-native asset.
        vault.lock(destinationChainId, address(weth), value, recipient);

        emit NativeBridged(destinationChainId, msg.sender, value, recipient);
    }
}