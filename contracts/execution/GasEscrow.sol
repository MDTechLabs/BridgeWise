// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SafeNativeTransfer} from "../utils/SafeNativeTransfer.sol";
import {BitmaskVerifierYul} from "../crypto/BitmaskVerifierYul.sol";

contract GasEscrow {
    uint256 public immutable overhead;
    /// @notice The only account that may reserve the escrow's balance for a refund.
    address public immutable operator;

    /// @notice Total native balance held by this contract (available + reserved).
    uint256 public totalBalance;
    /// @notice Native balance reserved to back pending refund obligations.
    uint256 public reservedRefunds;

    event GasRefunded(address indexed refundAddress, uint256 gasUsed, uint256 refundAmount);
    event EscrowDeposited(address indexed sender, uint256 amount);
    event RefundReserved(address indexed refundAddress, uint256 amount, uint256 expiresAt);
    event RefundReleased(address indexed refundAddress, uint256 amount);
    event RefundExpired(address indexed refundAddress, uint256 amount);
    event RefundClaimed(address indexed refundAddress, uint256 amount);

    struct RefundObligation {
        uint256 amount;
        uint256 expiresAt;
        bool claimed;
        bool released;
    }

    mapping(address => RefundObligation) public refundObligations;

    constructor(uint256 _overhead) {
        overhead = _overhead;
        operator = msg.sender;
    }

    receive() external payable {
        totalBalance += msg.value;
        emit EscrowDeposited(msg.sender, msg.value);
    }

    /// @notice Native balance not reserved for pending refund obligations.
    function availableBalance() public view returns (uint256) {
        return totalBalance > reservedRefunds ? totalBalance - reservedRefunds : 0;
    }

    /// @notice Reserve a refund obligation for a refund address. Caller must have funded the escrow.
    function reserveRefund(address refundAddress, uint256 amount, uint256 expiresAt) external {
        require(msg.sender == operator, "GasEscrow: not operator");
        require(refundAddress != address(0), "GasEscrow: zero refund address");
        require(amount > 0, "GasEscrow: zero amount");
        require(expiresAt > block.timestamp, "GasEscrow: invalid expiry");
        require(availableBalance() >= amount, "GasEscrow: insufficient available balance");
        RefundObligation storage obligation = refundObligations[refundAddress];
        require(!obligation.claimed && !obligation.released, "GasEscrow: obligation already settled");
        // Overwriting a live obligation would leave its amount reserved forever.
        require(obligation.amount == 0, "GasEscrow: obligation already active");
        obligation.amount = amount;
        obligation.expiresAt = expiresAt;
        obligation.claimed = false;
        obligation.released = false;
        reservedRefunds += amount;
        emit RefundReserved(refundAddress, amount, expiresAt);
    }

    /// @notice Claim a reserved refund obligation before expiry.
    function claimRefund(address payable refundAddress) external {
        RefundObligation storage obligation = refundObligations[refundAddress];
        require(obligation.amount > 0, "GasEscrow: no obligation");
        require(!obligation.claimed && !obligation.released, "GasEscrow: obligation already settled");
        require(block.timestamp <= obligation.expiresAt, "GasEscrow: obligation expired");
        uint256 amount = obligation.amount;
        obligation.claimed = true;
        reservedRefunds -= amount;
        totalBalance -= amount;
        SafeNativeTransfer.safeTransferNative(refundAddress, amount);
        emit RefundClaimed(refundAddress, amount);
    }

    /// @notice Release an expired refund obligation back to available balance.
    function releaseExpiredRefund(address refundAddress) external {
        RefundObligation storage obligation = refundObligations[refundAddress];
        require(obligation.amount > 0, "GasEscrow: no obligation");
        require(!obligation.claimed && !obligation.released, "GasEscrow: obligation already settled");
        require(block.timestamp > obligation.expiresAt, "GasEscrow: obligation not expired");
        uint256 amount = obligation.amount;
        obligation.released = true;
        reservedRefunds -= amount;
        emit RefundExpired(refundAddress, amount);
    }

    function executeWithGasEscrow(address target, bytes calldata data, address payable refundAddress) external payable returns (bool success, bytes memory returnData, uint256 gasUsed, uint256 refundAmount) {
        if (msg.value > 0) {
            totalBalance += msg.value;
        }
        uint256 gasStart = gasleft();
        (success, returnData) = target.call(data);
        uint256 gasEnd = gasleft();
        uint256 gasConsumed = (gasStart > gasEnd) ? (gasStart - gasEnd) : 0;
        gasUsed = gasConsumed + overhead;
        uint256 executionCost = gasUsed * tx.gasprice;
        if (msg.value > executionCost) {
            refundAmount = msg.value - executionCost;
            if (refundAmount > 0 && refundAddress != address(0)) {
                require(availableBalance() >= refundAmount, "GasEscrow: insufficient available balance");
                totalBalance -= refundAmount;
                SafeNativeTransfer.safeTransferNative(refundAddress, refundAmount);
            }
        } else {
            refundAmount = 0;
        }
        emit GasRefunded(refundAddress, gasUsed, refundAmount);
    }
}

contract BitmaskVerifierYulWrapper {
    function verifyThreshold(bytes calldata packedSignatures, uint256 validatorBitmask, address[] calldata validatorAddresses, uint256 threshold) external view returns (bool) {
        return BitmaskVerifierYul.verifyThreshold(packedSignatures, validatorBitmask, validatorAddresses, threshold);
    }

    function countSetBits(uint256 bitmask) external pure returns (uint256) {
        return BitmaskVerifierYul.countSetBits(bitmask);
    }
}
