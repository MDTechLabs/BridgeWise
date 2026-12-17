// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SignatureOrderingVerifier} from "../../../contracts/bridge/signature-ordering/SignatureOrderingVerifier.sol";

contract MockOrderedToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT_BALANCE");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Executor harness proving failed verification cannot release funds or
///         mutate verifier accounting before a quorum is accepted.
contract MockOrderedExecutor {
    SignatureOrderingVerifier public immutable verifier;
    uint256 public totalReleased;

    event Executed(bytes32 indexed messageId, address indexed recipient, uint256 amount);

    constructor(address _verifier) {
        verifier = SignatureOrderingVerifier(_verifier);
    }

    function execute(
        SignatureOrderingVerifier.BridgeMessage calldata m,
        bytes calldata packedSignatures,
        address token
    ) external returns (bytes32 messageId) {
        messageId = verifier.verifyAndConsume(m, packedSignatures);
        require(MockOrderedToken(token).transfer(m.recipient, m.amount), "TRANSFER_FAILED");
        totalReleased += m.amount;
        emit Executed(messageId, m.recipient, m.amount);
    }
}
