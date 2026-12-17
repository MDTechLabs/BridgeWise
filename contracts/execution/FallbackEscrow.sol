// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title FallbackEscrow
/// @notice User-claimable escrow vault that holds tokens diverted when a cross-chain
///         destination call fails. Recipients can withdraw escrowed funds via a
///         claim function using their message ID as the key.
/// @dev Tokens are stored per-recipient. Each failed message deposits into the
///      recipient's escrow balance. Claims are keyed by messageId for auditability.
///      Emergency withdrawals can never bypass user entitlement accounting.
contract FallbackEscrow is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct EscrowEntry {
        uint256 amount;
        address token;
        bool claimed;
        address recipient;
    }

    /// @notice Mapping from message ID to escrow entry.
    mapping(bytes32 => EscrowEntry) public escrows;

    /// @notice Mapping from recipient address to total claimable amount per token.
    mapping(address => mapping(address => uint256)) public claimable;

    /// @notice Total active user entitlements per token that cannot be bypassed.
    mapping(address => uint256) public totalEntitlements;

    /// @notice Outstanding obligations per token that are reserved and cannot be
    ///         withdrawn as surplus (e.g. in-flight or pending liabilities).
    mapping(address => uint256) public totalObligations;

    /// @notice Smallest amount accepted into escrow per token. Zero disables it.
    mapping(address => uint256) public minimumEscrowAmount;

    /// @notice List of escrowed message IDs per recipient (for enumeration).
    mapping(address => bytes32[]) public recipientMessages;

    /// @notice Emitted when tokens are escrowed.
    event TokensEscrowed(
        bytes32 indexed messageId,
        address indexed recipient,
        address token,
        uint256 amount
    );

    /// @notice Emitted when a recipient claims escrowed tokens.
    event TokensClaimed(
        bytes32 indexed messageId,
        address indexed recipient,
        uint256 amount
    );

    /// @notice Emitted when unencumbered surplus funds are withdrawn in an emergency.
    event EmergencyWithdrawalExecuted(
        address indexed token,
        address indexed to,
        uint256 amount,
        uint256 remainingSurplus,
        uint256 protectedEntitlements
    );

    /// @notice Emitted when outstanding obligations are reserved or released.
    event ObligationsUpdated(
        address indexed token,
        uint256 previousObligations,
        uint256 newObligations
    );

    /// @notice Thrown when a message has already been escrowed.
    error AlreadyEscrowed(bytes32 messageId);

    /// @notice Thrown when no escrowed tokens are available to claim.
    error NothingToClaim(bytes32 messageId);

    /// @notice Thrown when the caller is not the escrowed recipient.
    error NotRecipient();

    /// @notice Thrown when zero address is passed.
    error ZeroAddress();

    /// @notice Thrown when zero amount is passed.
    error ZeroAmount();

    /// @notice Thrown when an emergency withdrawal would exceed unencumbered surplus or infringe on entitlements.
    error CannotBypassUserEntitlements(address token, uint256 requested, uint256 availableSurplus);

    /// @notice Thrown when the physical balance is below total entitlements.
    error SolvencyDeficit(address token, uint256 held, uint256 entitlements);

    /// @notice Thrown when an obligation release exceeds the reserved obligations.
    error InsufficientObligations(address token, uint256 requested, uint256 reserved);

    /// @notice Thrown when the received amount differs from the amount requested.
    error UnsupportedToken(address token, uint256 expected, uint256 received);

    /// @notice Thrown when reserving more than the unencumbered balance.
    error InsufficientLiquidity(address token, uint256 requested, uint256 available);

    /// @notice Emitted when a token's dust threshold changes.
    event MinimumEscrowAmountUpdated(address indexed token, uint256 previous, uint256 current);

    /// @notice Thrown when a deposit is below the token's dust threshold.
    error AmountBelowMinimum(address token, uint256 amount, uint256 minimum);

    /// @param admin Address granted ownership.
    constructor(address admin) Ownable(admin) {}

    /// @notice Deposit tokens into escrow for a failed destination call.
    /// @dev Called by the MessageReceiverCore when a target call reverts.
    /// @param messageId The cross-chain message identifier.
    /// @param recipient The intended recipient who can later claim.
    /// @param token     The ERC-20 token being escrowed.
    /// @param amount    The amount to escrow.
    function escrowTokens(
        bytes32 messageId,
        address recipient,
        address token,
        uint256 amount
    ) external onlyOwner nonReentrant {
        if (escrows[messageId].amount > 0) revert AlreadyEscrowed(messageId);
        // Only the recipient can claim, so a zero recipient would lock the funds.
        if (recipient == address(0)) revert ZeroAddress();

        // Nothing moves, so nothing is recorded. The event is kept for observers.
        if (amount == 0) {
            emit TokensEscrowed(messageId, recipient, token, 0);
            return;
        }

        // Dust is refused, never absorbed, so the sender keeps it.
        uint256 minimum = minimumEscrowAmount[token];
        if (amount < minimum) revert AmountBelowMinimum(token, amount, minimum);

        // A liability is recorded only if the tokens behind it actually arrived.
        uint256 balanceBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert UnsupportedToken(token, amount, received);

        escrows[messageId] = EscrowEntry({
            amount: amount,
            token: token,
            claimed: false,
            recipient: recipient
        });

        claimable[recipient][token] += amount;
        totalEntitlements[token] += amount;
        recipientMessages[recipient].push(messageId);

        emit TokensEscrowed(messageId, recipient, token, amount);
    }

    /// @notice Set the dust threshold for a token. Existing entries stay claimable.
    function setMinimumEscrowAmount(address token, uint256 minimum) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        emit MinimumEscrowAmountUpdated(token, minimumEscrowAmount[token], minimum);
        minimumEscrowAmount[token] = minimum;
    }

    /// @notice Claim escrowed tokens for a specific message ID.
    /// @param messageId The message ID to claim.
    function claimEscrowedTokens(bytes32 messageId) external nonReentrant {
        EscrowEntry storage entry = escrows[messageId];
        if (entry.amount == 0) revert NothingToClaim(messageId);
        if (entry.claimed) revert NothingToClaim(messageId);
        if (msg.sender != entry.recipient) revert NotRecipient();

        entry.claimed = true;
        uint256 amount = entry.amount;
        address token = entry.token;
        address rec = entry.recipient;

        totalEntitlements[token] -= amount;
        claimable[rec][token] -= amount;

        IERC20(token).safeTransfer(msg.sender, amount);

        emit TokensClaimed(messageId, msg.sender, amount);
    }

    /// @notice Reserve outstanding obligations for a token so they cannot be withdrawn as surplus.
    /// @dev Obligations are tracked separately from user entitlements and are additive to the
    ///      protected reserve. Only the owner (escrow operator) may reserve obligations.
    /// @param token  The ERC-20 token being reserved.
    /// @param amount The amount to add to outstanding obligations.
    function reserveObligations(address token, uint256 amount) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        (, , uint256 available, ) = liquidityPosition(token);
        if (amount > available) revert InsufficientLiquidity(token, amount, available);

        uint256 previous = totalObligations[token];
        totalObligations[token] = previous + amount;

        emit ObligationsUpdated(token, previous, previous + amount);
    }

    /// @notice Release previously reserved obligations for a token.
    /// @dev Cannot release more than currently reserved. Releasing obligations does not
    ///      alter user entitlements; it only frees the obligation reserve.
    /// @param token  The ERC-20 token whose obligations are released.
    /// @param amount The amount to release.
    function releaseObligations(address token, uint256 amount) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        uint256 reserved = totalObligations[token];
        if (amount > reserved) revert InsufficientObligations(token, amount, reserved);

        uint256 previous = reserved;
        totalObligations[token] = reserved - amount;

        emit ObligationsUpdated(token, previous, reserved - amount);
    }

    /// @notice Withdraw unencumbered surplus funds in an emergency without affecting user entitlements
    ///         or reserves backing outstanding obligations.
    /// @dev Invariant EW-1 & EW-2: Physical Balance - amount >= totalEntitlements[token] + totalObligations[token].
    /// @param token Address of the token.
    /// @param to Destination address for surplus funds.
    /// @param amount Amount to withdraw.
    function emergencyWithdraw(
        address token,
        address to,
        uint256 amount
    ) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        uint256 held = IERC20(token).balanceOf(address(this));
        uint256 entitlements = totalEntitlements[token];
        uint256 obligations = totalObligations[token];
        uint256 protectedReserve = entitlements + obligations;

        if (held < protectedReserve) revert SolvencyDeficit(token, held, protectedReserve);
        uint256 availableSurplus = held - protectedReserve;

        if (amount > availableSurplus) {
            revert CannotBypassUserEntitlements(token, amount, availableSurplus);
        }

        IERC20(token).safeTransfer(to, amount);

        emit EmergencyWithdrawalExecuted(token, to, amount, availableSurplus - amount, protectedReserve);
    }

    /// @notice Check claimable balance for a recipient and token.
    function getClaimableAmount(
        address recipient,
        address token
    ) external view returns (uint256) {
        return claimable[recipient][token];
    }

    /// @notice Balance held, what is owed from it, and the difference either way.
    /// @dev `available` and `shortfall` are never both non-zero.
    function liquidityPosition(
        address token
    ) public view returns (uint256 held, uint256 liabilities, uint256 available, uint256 shortfall) {
        held = IERC20(token).balanceOf(address(this));
        liabilities = totalEntitlements[token] + totalObligations[token];
        if (held >= liabilities) available = held - liabilities;
        else shortfall = liabilities - held;
    }

    /// @notice Get unencumbered surplus available for emergency withdrawal.
    /// @dev Surplus excludes both user entitlements and reserved outstanding obligations.
    function getAvailableSurplus(address token) external view returns (uint256 available) {
        (, , available, ) = liquidityPosition(token);
    }

    /// @notice Get all escrowed message IDs for a recipient.
    function getRecipientMessages(
        address recipient
    ) external view returns (bytes32[] memory) {
        return recipientMessages[recipient];
    }
}
