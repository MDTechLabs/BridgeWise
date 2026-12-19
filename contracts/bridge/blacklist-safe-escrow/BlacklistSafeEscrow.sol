// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);

    function transferFrom(
        address from,
        address to,
        uint256 amount
    ) external returns (bool);

    function balanceOf(address account) external view returns (uint256);
}

/// @title BlacklistSafeEscrow
/// @notice Escrow that keeps user principal safe when a destination token
///         recipient is blacklisted (or otherwise unable to receive tokens).
/// @dev Accounting equation (escrow token):
///
///          token.balanceOf(this) = totalEscrowed + totalClaimable + surplus
///
///      - `totalEscrowed` belongs to depositors who have not initiated payout.
///      - `totalClaimable` belongs to recipients whose payout could not be
///        delivered. It is a liability to the recipient, never to the
///        depositor or the admin.
///      - A blocked payout never reverts the initiation and never erases the
///        recipient's claim. The recipient can redirect it to an alternate
///        address (`claim(to)`), which is the only recovery path.
///      - No admin/rescue path can touch assets backing either liability.
///      - While the balance is below the liabilities (rebase, seizure), new
///        deposits are refused so they cannot pay for the existing gap.
contract BlacklistSafeEscrow {
    error ZeroAddress();
    error ZeroAmount();
    error NotAdmin();
    error InsufficientEscrow(uint256 available, uint256 requested);
    error NothingToClaim();
    error TokenTransferFailed();
    error RescueExceedsSurplus(uint256 surplus, uint256 requested);
    error Reentrancy();
    error Shortfall(uint256 balance, uint256 liabilities);

    event Deposited(address indexed user, uint256 requested, uint256 credited);
    event PayoutInitiated(
        address indexed depositor,
        address indexed recipient,
        uint256 amount
    );
    event PayoutDelivered(address indexed recipient, address indexed to, uint256 amount);
    event PayoutBlocked(address indexed recipient, uint256 amount);
    event SurplusRescued(address indexed token, address indexed to, uint256 amount);

    IERC20Like public immutable token;
    address public immutable admin;

    mapping(address => uint256) public escrowed;
    mapping(address => uint256) public claimable;
    uint256 public totalEscrowed;
    uint256 public totalClaimable;
    uint256 public totalPaid;

    uint256 private _reentrancy = 1;

    modifier nonReentrant() {
        if (_reentrancy != 1) revert Reentrancy();
        _reentrancy = 2;
        _;
        _reentrancy = 1;
    }

    constructor(address token_, address admin_) {
        if (token_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        token = IERC20Like(token_);
        admin = admin_;
    }

    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 before = token.balanceOf(address(this));
        uint256 owed = totalEscrowed + totalClaimable;
        if (before < owed) revert Shortfall(before, owed);
        _safeTransfer(
            address(token),
            abi.encodeCall(
                IERC20Like.transferFrom,
                (msg.sender, address(this), amount)
            )
        );
        uint256 credited = token.balanceOf(address(this)) - before;
        if (credited == 0) revert ZeroAmount();
        escrowed[msg.sender] += credited;
        totalEscrowed += credited;
        emit Deposited(msg.sender, amount, credited);
    }

    /// @notice Converts a depositor's escrow into a claim for `recipient` and
    ///         attempts delivery. A failing token transfer leaves the claim
    ///         intact instead of reverting the whole initiation.
    function initiatePayout(
        address recipient,
        uint256 amount
    ) external nonReentrant returns (bool delivered) {
        if (recipient == address(0)) revert ZeroAddress();
        uint256 available = escrowed[msg.sender];
        if (amount == 0 || amount > available)
            revert InsufficientEscrow(available, amount);

        escrowed[msg.sender] = available - amount;
        totalEscrowed -= amount;
        claimable[recipient] += amount;
        totalClaimable += amount;
        emit PayoutInitiated(msg.sender, recipient, amount);

        delivered = _attemptPayout(recipient);
    }

    /// @notice Recipient-controlled recovery: delivers the caller's claim to
    ///         `to` (typically an alternate, non-blacklisted address).
    function claim(address to) external nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        amount = claimable[msg.sender];
        if (amount == 0) revert NothingToClaim();

        claimable[msg.sender] = 0;
        totalClaimable -= amount;
        _safeTransfer(
            address(token),
            abi.encodeCall(IERC20Like.transfer, (to, amount))
        );
        totalPaid += amount;
        emit PayoutDelivered(msg.sender, to, amount);
    }

    /// @notice Retries delivery to the recipient themselves.
    function retry() external nonReentrant returns (bool delivered) {
        delivered = _attemptPayout(msg.sender);
    }

    /// @notice Rescues only assets above all outstanding user liabilities.
    function rescueSurplus(
        address asset,
        address to,
        uint256 amount
    ) external nonReentrant {
        if (msg.sender != admin) revert NotAdmin();
        if (to == address(0)) revert ZeroAddress();
        uint256 balance = IERC20Like(asset).balanceOf(address(this));
        if (asset == address(token)) {
            uint256 liabilities = totalEscrowed + totalClaimable;
            uint256 surplus = balance > liabilities ? balance - liabilities : 0;
            if (amount > surplus) revert RescueExceedsSurplus(surplus, amount);
        } else if (amount > balance) {
            revert InsufficientEscrow(balance, amount);
        }
        _safeTransfer(asset, abi.encodeCall(IERC20Like.transfer, (to, amount)));
        emit SurplusRescued(asset, to, amount);
    }

    function reconcile()
        external
        view
        returns (
            uint256 balance,
            uint256 liabilities,
            uint256 surplus,
            bool healthy
        )
    {
        balance = token.balanceOf(address(this));
        liabilities = totalEscrowed + totalClaimable;
        surplus = balance > liabilities ? balance - liabilities : 0;
        healthy = balance >= liabilities;
    }

    /// @notice Amount missing against outstanding claims. Zero when healthy.
    ///         Anyone can close a gap by transferring tokens to the escrow.
    function shortfall() external view returns (uint256) {
        uint256 balance = token.balanceOf(address(this));
        uint256 owed = totalEscrowed + totalClaimable;
        return balance >= owed ? 0 : owed - balance;
    }

    function _attemptPayout(address recipient) internal returns (bool delivered) {
        uint256 amount = claimable[recipient];
        if (amount == 0) return true;
        (bool success, bytes memory result) = address(token).call(
            abi.encodeCall(IERC20Like.transfer, (recipient, amount))
        );
        bool transferred = success &&
            (result.length == 0 || abi.decode(result, (bool)));
        if (!transferred) {
            emit PayoutBlocked(recipient, amount);
            return false;
        }
        claimable[recipient] = 0;
        totalClaimable -= amount;
        totalPaid += amount;
        emit PayoutDelivered(recipient, recipient, amount);
        return true;
    }

    function _safeTransfer(address asset, bytes memory data) private {
        (bool success, bytes memory result) = asset.call(data);
        if (!success) revert TokenTransferFailed();
        if (result.length > 0 && !abi.decode(result, (bool)))
            revert TokenTransferFailed();
    }
}
