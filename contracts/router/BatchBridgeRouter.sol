// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title IBridgeVault
/// @notice Minimal interface for the core bridge vault used by routers.
interface IBridgeVault {
    function lock(
        uint32 destinationChainId,
        address token,
        uint256 amount,
        bytes32 recipient
    ) external;
}

/// @title ISupportedAssetRegistry
/// @notice Registry of supported destination chains and the assets that may be
///         bridged to each of them.
interface ISupportedAssetRegistry {
    function isChainSupported(uint32 chainId) external view returns (bool);

    function isAssetSupported(uint32 chainId, address token) external view returns (bool);
}

/// @title BatchBridgeRouter
/// @notice Allows users to bridge multiple distinct token types to one or more
///         destination chains in a single atomic transaction.
contract BatchBridgeRouter {
    using SafeERC20 for IERC20;

    /// @notice Maximum number of bridge hops permitted in a single batch.
    uint256 public constant MAX_BATCH_SIZE = 32;

    /// @notice Emitted once per batch with an aggregated payload describing all
    ///         individual bridge operations.
    event BatchBridgeDispatched(
        address indexed sender,
        uint256 count,
        uint256 totalAmount,
        bytes payload
    );

    /// @notice Core bridge vault that receives token deposits.
    IBridgeVault public immutable vault;

    /// @notice Registry used to validate every hop against supported chains/assets.
    ISupportedAssetRegistry public immutable registry;

    error LengthMismatch();
    error EmptyBatch();
    error BatchTooLarge(uint256 count, uint256 maxBatchSize);
    error ZeroAddress();
    error UnsupportedChain(uint32 chainId);
    error UnsupportedAsset(uint32 chainId, address token);
    error InvalidRecipient(uint256 index);
    error ZeroAmount(uint256 index);

    constructor(address _vault, address _registry) {
        if (_vault == address(0) || _registry == address(0)) revert ZeroAddress();
        vault = IBridgeVault(_vault);
        registry = ISupportedAssetRegistry(_registry);
    }

    /// @notice Deposit multiple tokens into the bridge vault in one transaction.
    /// @param tokens              ERC-20 tokens to bridge.
    /// @param amounts             Amounts to bridge for each token.
    /// @param destinationChainIds Destination chain for each token.
    /// @param recipients          32-byte normalized recipients for each token.
    /// @dev The entire batch reverts if any individual `safeTransferFrom` or
    ///      `lock` call fails, preserving atomicity.
    function batchDeposit(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint32[] calldata destinationChainIds,
        bytes32[] calldata recipients
    ) external {
        uint256 count = tokens.length;
        if (count == 0) revert EmptyBatch();
        if (count > MAX_BATCH_SIZE) revert BatchTooLarge(count, MAX_BATCH_SIZE);
        if (
            amounts.length != count ||
            destinationChainIds.length != count ||
            recipients.length != count
        ) revert LengthMismatch();

        uint256 totalAmount = 0;

        // Validate every hop against the supported asset/chain registry before
        // any token transfer occurs, so unsupported or malformed hops revert
        // the whole batch atomically.
        for (uint256 i = 0; i < count;) {
            address token = tokens[i];
            uint256 amount = amounts[i];
            uint32 destinationChainId = destinationChainIds[i];
            bytes32 recipient = recipients[i];

            if (token == address(0)) revert UnsupportedAsset(destinationChainId, token);
            if (amount == 0) revert ZeroAmount(i);
            if (recipient == bytes32(0)) revert InvalidRecipient(i);
            if (!registry.isChainSupported(destinationChainId)) {
                revert UnsupportedChain(destinationChainId);
            }
            if (!registry.isAssetSupported(destinationChainId, token)) {
                revert UnsupportedAsset(destinationChainId, token);
            }

            unchecked {
                ++i;
            }
        }

        for (uint256 i = 0; i < count;) {
            address token = tokens[i];
            uint256 amount = amounts[i];
            uint32 destinationChainId = destinationChainIds[i];
            bytes32 recipient = recipients[i];

            // Pull tokens from the caller and forward directly to the vault.
            // SafeERC20 reverts automatically on transfer failures.
            IERC20(token).safeTransferFrom(msg.sender, address(vault), amount);
            vault.lock(destinationChainId, token, amount, recipient);

            totalAmount += amount;

            unchecked {
                ++i;
            }
        }

        bytes memory payload = abi.encode(tokens, amounts, destinationChainIds, recipients);
        emit BatchBridgeDispatched(msg.sender, count, totalAmount, payload);
    }
}