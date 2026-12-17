// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title SupportedTokenVault
/// @notice Escrow that takes deposits only for reviewed tokens. Rebasing and
///         unreviewed tokens are rejected.
/// @dev Invariant per token: balanceOf(vault) >= liabilities[token], where
///      liabilities is the sum of every account's recorded deposit.
contract SupportedTokenVault is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum TokenBehavior {
        Unsupported,
        Standard,
        FeeOnTransfer,
        Rebasing
    }

    mapping(address => TokenBehavior) public behaviorOf;
    mapping(address => uint256) public liabilities;
    mapping(address => mapping(address => uint256)) public deposits;

    event TokenBehaviorSet(address indexed token, TokenBehavior behavior);
    event Deposited(address indexed token, address indexed account, uint256 credited);
    event Withdrawn(address indexed token, address indexed account, uint256 amount);
    event SurplusSwept(address indexed token, address indexed to, uint256 amount);

    error UnsupportedToken(address token, TokenBehavior behavior);
    error ZeroAmount();
    error UnexpectedTransferAmount(uint256 expected, uint256 received);
    error InsufficientDeposit(uint256 requested, uint256 available);
    error Shortfall(address token, uint256 balance, uint256 owed);

    constructor(address admin) Ownable(admin) {}

    function setTokenBehavior(address token, TokenBehavior behavior) external onlyOwner {
        behaviorOf[token] = behavior;
        emit TokenBehaviorSet(token, behavior);
    }

    /// @notice Credits what actually arrived, never the requested amount.
    function deposit(address token, uint256 amount) external nonReentrant returns (uint256 credited) {
        TokenBehavior behavior = behaviorOf[token];
        if (behavior != TokenBehavior.Standard && behavior != TokenBehavior.FeeOnTransfer) {
            revert UnsupportedToken(token, behavior);
        }
        if (amount == 0) revert ZeroAmount();

        uint256 balanceBefore = _requireSolvent(token);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        credited = IERC20(token).balanceOf(address(this)) - balanceBefore;
        if (credited == 0 || (behavior == TokenBehavior.Standard && credited != amount)) {
            revert UnexpectedTransferAmount(amount, credited);
        }

        deposits[token][msg.sender] += credited;
        liabilities[token] += credited;
        emit Deposited(token, msg.sender, credited);
    }

    /// @notice Open even after a token is delisted, so depositors can always exit.
    function withdraw(address token, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 available = deposits[token][msg.sender];
        if (amount > available) revert InsufficientDeposit(amount, available);
        _requireSolvent(token);

        deposits[token][msg.sender] = available - amount;
        liabilities[token] -= amount;
        IERC20(token).safeTransfer(msg.sender, amount);
        emit Withdrawn(token, msg.sender, amount);
    }

    /// @notice The only admin transfer, limited to what no depositor is owed.
    function sweepSurplus(address token, address to) external onlyOwner nonReentrant {
        uint256 surplus = _requireSolvent(token) - liabilities[token];
        if (surplus == 0) revert ZeroAmount();
        IERC20(token).safeTransfer(to, surplus);
        emit SurplusSwept(token, to, surplus);
    }

    /// @notice How much the vault is missing against its claims. Zero when healthy.
    function shortfall(address token) public view returns (uint256) {
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 owed = liabilities[token];
        return balance >= owed ? 0 : owed - balance;
    }

    function _requireSolvent(address token) private view returns (uint256 balance) {
        balance = IERC20(token).balanceOf(address(this));
        if (balance < liabilities[token]) revert Shortfall(token, balance, liabilities[token]);
    }
}
