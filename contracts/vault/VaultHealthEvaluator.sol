// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IReserveVault
/// @notice Minimal interface for vaults that report per-token locked reserves.
interface IReserveVault {
    /// @notice Total reserves locked for `token`.
    function lockedReserves(address token) external view returns (uint256);

    /// @notice Reserves reserved for in-flight transfers that have not yet
    ///         settled. These reserves back pending user liabilities and must
    ///         never be released to LPs or treasury actions.
    function activeReservations(address token) external view returns (uint256);

    /// @notice Total outstanding transfer obligations for `token` that are
    ///         still pending settlement (in-flight transfers).
    function outstandingTransferObligations(address token) external view returns (uint256);
}

/// @title VaultHealthEvaluator
/// @notice On-chain solvency calculator that compares locked reserves against
///         outstanding wrapped token supply.
contract VaultHealthEvaluator {
    /// @notice Health status tiers expressed in basis points.
    /// @dev Ratio = (TotalLockedReserves * 10_000) / TotalMintedWrapped.
    enum HealthStatus {
        SOLVENT,
        UNDERCOLLATERALIZED,
        CRITICAL
    }

    /// @notice Basis-point denominator used for the ratio.
    uint256 public constant BPS = 10_000;

    /// @notice Ratio below which the vault is considered undercollateralized.
    uint256 public constant UNDERCOLLATERALIZED_THRESHOLD = 10_000; // 100%

    /// @notice Ratio below which the vault is considered critical.
    uint256 public constant CRITICAL_THRESHOLD = 8_000; // 80%

    /// @notice Ratio below which the vault is considered unhealthy due to
    ///         outstanding transfer obligations exceeding available reserves.
    uint256 public constant OBLIGATION_THRESHOLD = 10_000; // 100%

    /// @notice Snapshot of reserve health metrics for a wrapped token.
    /// @param totalLocked Total reserves locked in the vault.
    /// @param activeReservations Reserves reserved for in-flight transfers.
    /// @param outstandingObligations Outstanding transfer obligations.
    /// @param availableReserves Reserves free for LP withdrawals (locked minus reservations).
    /// @param totalMinted Outstanding wrapped token supply.
    /// @param ratioBps Collateralization ratio in basis points.
    /// @param obligationCoverageBps Coverage of outstanding obligations in basis points.
    /// @param status Current health status flag.
    struct ReserveHealth {
        uint256 totalLocked;
        uint256 activeReservations;
        uint256 outstandingObligations;
        uint256 availableReserves;
        uint256 totalMinted;
        uint256 ratioBps;
        uint256 obligationCoverageBps;
        HealthStatus status;
    }

    /// @notice Compute the solvency ratio and health status for `wrappedToken`
    ///         using reserves tracked by `reserveVault`.
    /// @param reserveVault Vault that reports locked reserves for the token.
    /// @param wrappedToken ERC-20 wrapped asset whose total supply represents
    ///        outstanding obligations.
    /// @return ratioBps Collateralization ratio in basis points.
    /// @return status Current health status flag.
    function evaluate(
        address reserveVault,
        address wrappedToken
    ) external view returns (uint256 ratioBps, HealthStatus status) {
        ReserveHealth memory health = evaluateHealth(reserveVault, wrappedToken);
        return (health.ratioBps, health.status);
    }

    /// @notice Compute full reserve health metrics for `wrappedToken`, taking
    ///         into account active reservations and outstanding transfer
    ///         obligations so that solvency reflects pending user liabilities.
    /// @param reserveVault Vault that reports locked reserves for the token.
    /// @param wrappedToken ERC-20 wrapped asset whose total supply represents
    ///        outstanding obligations.
    /// @return health Snapshot of reserve health metrics.
    function evaluateHealth(
        address reserveVault,
        address wrappedToken
    ) public view returns (ReserveHealth memory health) {
        IReserveVault vault = IReserveVault(reserveVault);

        health.totalLocked = vault.lockedReserves(wrappedToken);
        health.activeReservations = vault.activeReservations(wrappedToken);
        health.outstandingObligations = vault.outstandingTransferObligations(wrappedToken);
        health.totalMinted = IERC20(wrappedToken).totalSupply();

        // Available reserves are locked reserves net of active reservations.
        // Underflow is impossible in a well-behaved vault, but guard defensively.
        health.availableReserves = health.totalLocked > health.activeReservations
            ? health.totalLocked - health.activeReservations
            : 0;

        if (health.totalMinted == 0) {
            health.ratioBps = 0;
            health.obligationCoverageBps = BPS;
            health.status = HealthStatus.SOLVENT;
            return health;
        }

        health.ratioBps = (health.totalLocked * BPS) / health.totalMinted;

        // Coverage of outstanding transfer obligations by available reserves.
        if (health.outstandingObligations == 0) {
            health.obligationCoverageBps = BPS;
        } else {
            health.obligationCoverageBps =
                (health.availableReserves * BPS) /
                health.outstandingObligations;
        }

        if (
            health.ratioBps < CRITICAL_THRESHOLD ||
            health.obligationCoverageBps < CRITICAL_THRESHOLD
        ) {
            health.status = HealthStatus.CRITICAL;
        } else if (
            health.ratioBps < UNDERCOLLATERALIZED_THRESHOLD ||
            health.obligationCoverageBps < OBLIGATION_THRESHOLD
        ) {
            health.status = HealthStatus.UNDERCOLLATERALIZED;
        } else {
            health.status = HealthStatus.SOLVENT;
        }
    }

    /// @notice Returns true when the vault is unhealthy (not SOLVENT) for
    ///         `wrappedToken`, suitable for operational alerting.
    function isUnhealthy(
        address reserveVault,
        address wrappedToken
    ) external view returns (bool) {
        (, HealthStatus status) = evaluate(reserveVault, wrappedToken);
        return status != HealthStatus.SOLVENT;
    }
}
