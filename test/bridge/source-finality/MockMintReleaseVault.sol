// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IBridgeMintReleaseTarget} from "../../../contracts/bridge/source-finality/SourceBlockFinalityGate.sol";

/// @title MockMintReleaseVault
/// @notice Test harness implementing `IBridgeMintReleaseTarget` to verify that
///         `SourceBlockFinalityGate` never mints or releases when finality checks fail.
contract MockMintReleaseVault is IBridgeMintReleaseTarget {
    address public gate;
    bool public shouldRevertOnCall;

    mapping(address => mapping(address => uint256)) public mintedBalances;
    mapping(address => mapping(address => uint256)) public releasedBalances;
    mapping(bytes32 => bool) public executedMessageIds;
    uint256 public mintCallCount;
    uint256 public releaseCallCount;

    error OnlyGate();
    error ForcedTargetFailure();

    event MockMinted(bytes32 indexed messageId, address indexed token, address indexed recipient, uint256 amount);
    event MockReleased(bytes32 indexed messageId, address indexed token, address indexed recipient, uint256 amount);

    function setGate(address newGate) external {
        gate = newGate;
    }

    function setShouldRevert(bool value) external {
        shouldRevertOnCall = value;
    }

    function mint(
        bytes32 messageId,
        address token,
        address recipient,
        uint256 amount
    ) external override {
        if (gate != address(0) && msg.sender != gate) revert OnlyGate();
        if (shouldRevertOnCall) revert ForcedTargetFailure();
        executedMessageIds[messageId] = true;
        mintedBalances[token][recipient] += amount;
        mintCallCount += 1;
        emit MockMinted(messageId, token, recipient, amount);
    }

    function release(
        bytes32 messageId,
        address token,
        address recipient,
        uint256 amount
    ) external override {
        if (gate != address(0) && msg.sender != gate) revert OnlyGate();
        if (shouldRevertOnCall) revert ForcedTargetFailure();
        executedMessageIds[messageId] = true;
        releasedBalances[token][recipient] += amount;
        releaseCallCount += 1;
        emit MockReleased(messageId, token, recipient, amount);
    }
}
