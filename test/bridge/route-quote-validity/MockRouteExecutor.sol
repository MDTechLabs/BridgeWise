// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @dev Executor stand-in for route execution tests. It can revert to model a
///      provider failure or a reverted on-chain execution.
contract MockRouteExecutor {
    bool public shouldRevert;

    function setShouldRevert(bool value) external {
        shouldRevert = value;
    }

    function execute(address token, address to, uint256 amount) external {
        require(!shouldRevert, "execution reverted");
        require(IERC20Like(token).transfer(to, amount), "transfer failed");
    }
}
