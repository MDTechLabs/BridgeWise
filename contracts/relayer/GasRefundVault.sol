// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title GasRefundVault
/// @notice Automated gas refund distribution engine that reimburses relayer addresses
///         for actual gas consumed when executing destination-chain state transactions.
/// @dev Tracks gas usage with gasleft() before and after execution, calculates refund
///      amount with overhead, and enforces ceiling bounds to prevent over-reimbursement.
contract GasRefundVault is AccessControl, Pausable {
    /// @notice Role permitted to execute relayer transactions and claim gas refunds.
    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");

    /// @notice Role permitted to pause/unpause the contract (guardian).
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    /// @notice Fixed overhead gas units added to consumed gas for refund calculation.
    uint256 public immutable overhead;

    /// @notice Maximum refund amount per transaction to prevent over-reimbursement attacks.
    uint256 public maxRefundPerTx;

    /// @notice Total gas refunded to relayers (for accounting).
    uint256 public totalGasRefunded;

    /// @notice Total native tokens disbursed as refunds (for accounting).
    uint256 public totalNativeDisbursed;

    /// @notice Total native tokens currently reserved to back pending refund obligations.
    uint256 public totalReserved;

    /// @notice Default lifetime of a refund reservation before it can be released.
    uint256 public reservationTtl;

    /// @notice Gas refunded per relayer address.
    mapping(address => uint256) public gasRefundedByRelayer;

    /// @notice Native tokens disbursed per relayer address.
    mapping(address => uint256) public nativeDisbursedByRelayer;

    /// @notice Reservation record backing a pending refund obligation.
    struct Reservation {
        address relayer;
        uint256 amount;
        uint256 expiresAt;
        bool released;
    }

    /// @notice Reservations keyed by unique reservation id.
    mapping(bytes32 => Reservation) public reservations;

    /// @notice Total amount reserved per relayer address.
    mapping(address => uint256) public reservedByRelayer;

    /// @notice Thrown when the caller is not an authorized relayer.
    error UnauthorizedRelayer();

    /// @notice Thrown when refund amount exceeds maximum allowed.
    error RefundExceedsMaximum();

    /// @notice Thrown when contract has insufficient balance for refund.
    error InsufficientBalance();

    /// @notice Thrown when a reservation does not exist or is already released.
    error InvalidReservation();

    /// @notice Thrown when a reservation has not yet expired.
    error ReservationNotExpired();

    /// @notice Thrown when a reservation has expired and can no longer be claimed.
    error ReservationExpired();

    /// @notice Thrown when the requested amount exceeds the relayer's reserved balance.
    error InsufficientReservation();

    /// @notice Thrown when a withdrawal would consume reserves backing pending obligations.
    error InsufficientFreeLiquidity();

    /// @notice Thrown when a zero address or invalid configuration value is supplied.
    error InvalidConfiguration();

    /// @notice Emitted when a relayer is successfully refunded for gas.
    event GasRefunded(
        address indexed relayer,
        uint256 gasUsed,
        uint256 gasPrice,
        uint256 refundAmount
    );

    /// @notice Emitted when a refund obligation is reserved against vault liquidity.
    event RefundReserved(
        bytes32 indexed reservationId,
        address indexed relayer,
        uint256 amount,
        uint256 expiresAt
    );

    /// @notice Emitted when an expired reservation is released back to free liquidity.
    event ReservationReleased(
        bytes32 indexed reservationId,
        address indexed relayer,
        uint256 amount
    );

    /// @notice Emitted when a reservation is settled and paid out.
    event ReservationSettled(
        bytes32 indexed reservationId,
        address indexed relayer,
        uint256 amount
    );

    /// @notice Emitted when the maximum refund per transaction is updated.
    event MaxRefundUpdated(uint256 oldMax, uint256 newMax);

    /// @notice Emitted when the reservation TTL is updated.
    event ReservationTtlUpdated(uint256 oldTtl, uint256 newTtl);

    /// @notice Emitted when the vault receives native tokens.
    event VaultDeposited(address indexed from, uint256 amount);

    /// @notice Emitted when free liquidity is withdrawn by an admin.
    event LiquidityWithdrawn(address indexed to, uint256 amount);

    /// @param admin              Initial admin with DEFAULT_ADMIN_ROLE.
    /// @param guardian           Guardian address with GUARDIAN_ROLE.
    /// @param initialRelayer     Initial relayer address with RELAYER_ROLE.
    /// @param _overhead          Fixed overhead gas units for refund calculation.
    /// @param _maxRefundPerTx    Maximum refund amount per transaction.
    /// @param _reservationTtl    Default lifetime of a refund reservation.
    constructor(
        address admin,
        address guardian,
        address initialRelayer,
        uint256 _overhead,
        uint256 _maxRefundPerTx,
        uint256 _reservationTtl
    ) {
        if (
            admin == address(0) ||
            guardian == address(0) ||
            initialRelayer == address(0) ||
            _reservationTtl == 0
        ) {
            revert InvalidConfiguration();
        }
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(GUARDIAN_ROLE, guardian);
        _grantRole(RELAYER_ROLE, initialRelayer);
        overhead = _overhead;
        maxRefundPerTx = _maxRefundPerTx;
        reservationTtl = _reservationTtl;
    }

    /// @notice Receive native tokens to fund the refund vault.
    receive() external payable {
        emit VaultDeposited(msg.sender, msg.value);
    }

    /// @notice Execute a target call and refund the relayer for gas consumed.
    /// @dev Tracks gas before and after execution, calculates refund, and transfers
    ///      native tokens to msg.sender (the relayer). Only callable by RELAYER_ROLE.
    /// @param target  The target contract to call.
    /// @param data    The calldata to send to the target.
    /// @return success Whether the target call succeeded.
    /// @return returnData The return data from the target call.
    /// @return gasUsed The total gas consumed including overhead.
    /// @return refundAmount The native token amount refunded to the relayer.
    function executeWithGasRefund(
        address target,
        bytes calldata data
    )
        external
        onlyRole(RELAYER_ROLE)
        whenNotPaused
        returns (
            bool success,
            bytes memory returnData,
            uint256 gasUsed,
            uint256 refundAmount
        )
    {
        uint256 gasStart = gasleft();

        // Execute the target call
        (success, returnData) = target.call(data);

        uint256 gasEnd = gasleft();
        uint256 gasConsumed = (gasStart > gasEnd) ? (gasStart - gasEnd) : 0;
        gasUsed = gasConsumed + overhead;

        // Calculate refund amount: gasUsed * tx.gasprice
        refundAmount = gasUsed * tx.gasprice;

        // Enforce maximum refund ceiling
        if (refundAmount > maxRefundPerTx) {
            refundAmount = maxRefundPerTx;
        }

        // Ensure sufficient free balance (balance minus outstanding reservations)
        if (freeLiquidity() < refundAmount) {
            revert InsufficientBalance();
        }

        // Transfer refund to relayer (msg.sender)
        if (refundAmount > 0) {
            (bool transferSuccess, ) = msg.sender.call{value: refundAmount}("");
            require(transferSuccess, "Refund transfer failed");
        }

        // Update accounting
        totalGasRefunded += gasUsed;
        totalNativeDisbursed += refundAmount;
        gasRefundedByRelayer[msg.sender] += gasUsed;
        nativeDisbursedByRelayer[msg.sender] += refundAmount;

        emit GasRefunded(msg.sender, gasUsed, tx.gasprice, refundAmount);
    }

    /// @notice Claim gas refund for a manually reported gas usage.
    /// @dev Allows relayers to claim refunds for gas consumed in external calls.
    ///      Enforces ceiling bounds and requires sufficient vault balance.
    /// @param gasUsed The gas consumed (including overhead).
    /// @param gasPrice The gas price at time of execution.
    /// @return refundAmount The native token amount refunded.
    function claimGasRefund(
        uint256 gasUsed,
        uint256 gasPrice
    ) external onlyRole(RELAYER_ROLE) whenNotPaused returns (uint256 refundAmount) {
        refundAmount = gasUsed * gasPrice;

        // Enforce maximum refund ceiling
        if (refundAmount > maxRefundPerTx) {
            refundAmount = maxRefundPerTx;
        }

        // Ensure sufficient free balance (balance minus outstanding reservations)
        if (freeLiquidity() < refundAmount) {
            revert InsufficientBalance();
        }

        // Transfer refund to relayer
        if (refundAmount > 0) {
            (bool transferSuccess, ) = msg.sender.call{value: refundAmount}("");
            require(transferSuccess, "Refund transfer failed");
        }

        // Update accounting
        totalGasRefunded += gasUsed;
        totalNativeDisbursed += refundAmount;
        gasRefundedByRelayer[msg.sender] += gasUsed;
        nativeDisbursedByRelayer[msg.sender] += refundAmount;

        emit GasRefunded(msg.sender, gasUsed, gasPrice, refundAmount);
    }

    /// @notice Reserve native liquidity to back a pending refund obligation.
    /// @dev Only callable by RELAYER_ROLE. Reserved funds cannot be withdrawn or
    ///      consumed by other claims until the reservation is settled or released.
    /// @param amount The amount of native tokens to reserve.
    /// @param ttl    Lifetime of the reservation in seconds (0 uses the default TTL).
    /// @return reservationId The unique identifier of the created reservation.
    function reserveRefund(
        uint256 amount,
        uint256 ttl
    ) external onlyRole(RELAYER_ROLE) whenNotPaused returns (bytes32 reservationId) {
        if (amount == 0) {
            revert InvalidConfiguration();
        }
        if (amount > maxRefundPerTx) {
            revert RefundExceedsMaximum();
        }
        if (freeLiquidity() < amount) {
            revert InsufficientBalance();
        }

        uint256 lifetime = ttl == 0 ? reservationTtl : ttl;
        if (lifetime == 0) {
            revert InvalidConfiguration();
        }

        reservationId = keccak256(
            abi.encode(msg.sender, amount, block.timestamp, block.number, totalReserved)
        );
        if (reservations[reservationId].relayer != address(0)) {
            revert InvalidConfiguration();
        }

        uint256 expiresAt = block.timestamp + lifetime;
        reservations[reservationId] = Reservation({
            relayer: msg.sender,
            amount: amount,
            expiresAt: expiresAt,
            released: false
        });
        totalReserved += amount;
        reservedByRelayer[msg.sender] += amount;

        emit RefundReserved(reservationId, msg.sender, amount, expiresAt);
    }

    /// @notice Settle a reservation by paying out the reserved refund to its relayer.
    /// @dev Only callable by RELAYER_ROLE. Reverts if the reservation has expired.
    /// @param reservationId The reservation to settle.
    function settleReservation(bytes32 reservationId) external onlyRole(RELAYER_ROLE) whenNotPaused {
        Reservation storage reservation = reservations[reservationId];
        if (reservation.relayer == address(0) || reservation.released) {
            revert InvalidReservation();
        }
        if (reservation.relayer != msg.sender) {
            revert UnauthorizedRelayer();
        }
        if (block.timestamp > reservation.expiresAt) {
            revert ReservationExpired();
        }

        uint256 amount = reservation.amount;
        reservation.released = true;
        totalReserved -= amount;
        reservedByRelayer[msg.sender] -= amount;

        if (address(this).balance < amount) {
            revert InsufficientBalance();
        }

        if (amount > 0) {
            (bool transferSuccess, ) = msg.sender.call{value: amount}("");
            require(transferSuccess, "Refund transfer failed");
        }

        totalNativeDisbursed += amount;
        nativeDisbursedByRelayer[msg.sender] += amount;

        emit ReservationSettled(reservationId, msg.sender, amount);
    }

    /// @notice Release an expired reservation back to free liquidity.
    /// @dev Callable by anyone once the reservation has expired.
    /// @param reservationId The reservation to release.
    function releaseExpiredReservation(bytes32 reservationId) external {
        Reservation storage reservation = reservations[reservationId];
        if (reservation.relayer == address(0) || reservation.released) {
            revert InvalidReservation();
        }
        if (block.timestamp <= reservation.expiresAt) {
            revert ReservationNotExpired();
        }

        uint256 amount = reservation.amount;
        reservation.released = true;
        totalReserved -= amount;
        reservedByRelayer[reservation.relayer] -= amount;

        emit ReservationReleased(reservationId, reservation.relayer, amount);
    }

    /// @notice Withdraw free liquidity that is not backing pending refund obligations.
    /// @dev Only callable by DEFAULT_ADMIN_ROLE. Reverts if the amount would
    ///      consume reserves backing outstanding reservations.
    /// @param to     Recipient of the withdrawn native tokens.
    /// @param amount Amount to withdraw.
    function withdrawFreeLiquidity(address to, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (to == address(0)) {
            revert InvalidConfiguration();
        }
        if (amount == 0) {
            revert InvalidConfiguration();
        }
        if (freeLiquidity() < amount) {
            revert InsufficientFreeLiquidity();
        }

        (bool transferSuccess, ) = to.call{value: amount}("");
        require(transferSuccess, "Withdrawal transfer failed");

        emit LiquidityWithdrawn(to, amount);
    }

    /// @notice Update the maximum refund amount per transaction.
    /// @dev Only callable by DEFAULT_ADMIN_ROLE.
    /// @param _maxRefundPerTx New maximum refund amount.
    function setMaxRefundPerTx(uint256 _maxRefundPerTx) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint256 oldMax = maxRefundPerTx;
        maxRefundPerTx = _maxRefundPerTx;
        emit MaxRefundUpdated(oldMax, _maxRefundPerTx);
    }

    /// @notice Update the default reservation TTL.
    /// @dev Only callable by DEFAULT_ADMIN_ROLE. Does not retroactively alter
    ///      the expiry of already created reservations.
    /// @param _reservationTtl New default reservation lifetime in seconds.
    function setReservationTtl(uint256 _reservationTtl) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_reservationTtl == 0) {
            revert InvalidConfiguration();
        }
        uint256 oldTtl = reservationTtl;
        reservationTtl = _reservationTtl;
        emit ReservationTtlUpdated(oldTtl, _reservationTtl);
    }

    /// @notice Pause the contract to halt refund operations.
    /// @dev Only callable by GUARDIAN_ROLE.
    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    /// @notice Unpause the contract to resume refund operations.
    /// @dev Only callable by GUARDIAN_ROLE.
    function unpause() external onlyRole(GUARDIAN_ROLE) {
        _unpause();
    }

    /// @notice Get the current vault balance.
    /// @return The native token balance of the contract.
    function getVaultBalance() external view returns (uint256) {
        return address(this).balance;
    }

    /// @notice Get the free liquidity available for new refunds or withdrawals.
    /// @return The vault balance minus outstanding reserved obligations.
    function freeLiquidity() public view returns (uint256) {
        uint256 balance = address(this).balance;
        return balance > totalReserved ? balance - totalReserved : 0;
    }

    /// @notice Get refund statistics for a specific relayer.
    /// @param relayer The relayer address.
    /// @return gasRefunded Total gas refunded to the relayer.
    /// @return nativeDisbursed Total native tokens disbursed to the relayer.
    function getRelayerStats(
        address relayer
    ) external view returns (uint256 gasRefunded, uint256 nativeDisbursed) {
        return (
            gasRefundedByRelayer[relayer],
            nativeDisbursedByRelayer[relayer]
        );
    }
}