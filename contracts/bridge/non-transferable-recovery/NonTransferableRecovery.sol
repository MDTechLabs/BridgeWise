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

/// @title NonTransferableRecovery
/// @notice Escrow accounting that survives tokens becoming non-transferable.
/// @dev Accounting equation (for the escrow token):
///
///          token.balanceOf(this) = totalEscrowed + surplus
///
///      where `totalEscrowed` is the sum of user liabilities. Deposits credit
///      the amount actually received (measured by balance delta), so
///      fee-on-transfer and rebasing-on-transfer tokens cannot over-credit a
///      user. Releases and refunds follow checks-effects-interactions and
///      revert atomically when the token refuses to transfer, leaving the
///      liability untouched and retryable.
///
///      Recovery policy:
///      - When a token becomes non-transferable the admin marks it distressed;
///        this only *blocks* releases, it never grants access to principal.
///      - Users can always attempt a refund to themselves.
///      - No rescue path can move escrowed principal: `rescueSurplus` is
///        limited to the surplus above all outstanding liabilities, or to
///        unrelated assets.
contract NonTransferableRecovery {
    error ZeroAddress();
    error ZeroAmount();
    error NotAdmin();
    error TokenDistressed();
    error InsufficientEscrow(uint256 available, uint256 requested);
    error TokenTransferFailed();
    error Reentrancy();
    error RescueExceedsSurplus(uint256 surplus, uint256 requested);

    event Deposited(
        address indexed user,
        uint256 requested,
        uint256 credited
    );
    event Released(address indexed user, address indexed to, uint256 amount);
    event Refunded(address indexed user, uint256 amount);
    event DistressUpdated(bool distressed);
    event SurplusRescued(address indexed token, address indexed to, uint256 amount);

    IERC20Like public immutable token;
    address public admin;
    bool public distressed;

    mapping(address => uint256) public escrowed;
    uint256 public totalEscrowed;
    uint256 public totalCredited;
    uint256 public totalReleased;
    uint256 public totalRefunded;

    uint256 private _reentrancy = 1;

    modifier nonReentrant() {
        if (_reentrancy != 1) revert Reentrancy();
        _reentrancy = 2;
        _;
        _reentrancy = 1;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    constructor(address token_, address admin_) {
        if (token_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        token = IERC20Like(token_);
        admin = admin_;
    }

    /// @notice Deposits `amount` of the escrow token, crediting the amount that
    ///         actually arrived (fees and rounding are absorbed by the token).
    function deposit(uint256 amount) external nonReentrant returns (uint256 credited) {
        if (amount == 0) revert ZeroAmount();
        uint256 before = token.balanceOf(address(this));
        _safeTransfer(
            address(token),
            abi.encodeCall(
                IERC20Like.transferFrom,
                (msg.sender, address(this), amount)
            )
        );
        credited = token.balanceOf(address(this)) - before;
        if (credited == 0) revert ZeroAmount();

        escrowed[msg.sender] += credited;
        totalEscrowed += credited;
        totalCredited += credited;
        emit Deposited(msg.sender, amount, credited);
    }

    /// @notice Releases escrowed tokens to `to`. Reverts atomically if the
    ///         token is non-transferable, so the liability is never erased.
    function release(address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (distressed) revert TokenDistressed();
        uint256 available = escrowed[msg.sender];
        if (amount == 0 || amount > available)
            revert InsufficientEscrow(available, amount);

        escrowed[msg.sender] = available - amount;
        totalEscrowed -= amount;
        _safeTransfer(
            address(token),
            abi.encodeCall(IERC20Like.transfer, (to, amount))
        );
        totalReleased += amount;
        emit Released(msg.sender, to, amount);
    }

    /// @notice Returns escrowed tokens to the depositor. Allowed even while the
    ///         token is distressed so refund access is never removed.
    function refund(uint256 amount) external nonReentrant {
        uint256 available = escrowed[msg.sender];
        if (amount == 0 || amount > available)
            revert InsufficientEscrow(available, amount);

        escrowed[msg.sender] = available - amount;
        totalEscrowed -= amount;
        _safeTransfer(
            address(token),
            abi.encodeCall(IERC20Like.transfer, (msg.sender, amount))
        );
        totalRefunded += amount;
        emit Refunded(msg.sender, amount);
    }

    /// @notice Flags the escrow token as distressed (non-transferable).
    /// @dev Only gates releases; principal remains fully accounted for.
    function setDistressed(bool distressed_) external onlyAdmin {
        distressed = distressed_;
        emit DistressUpdated(distressed_);
    }

    /// @notice Rescues only assets that do not back outstanding user claims.
    /// @dev For the escrow token the amount is capped at the surplus above
    ///      `totalEscrowed`; unrelated tokens may be rescued in full.
    function rescueSurplus(
        address asset,
        address to,
        uint256 amount
    ) external onlyAdmin nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 balance = IERC20Like(asset).balanceOf(address(this));
        if (asset == address(token)) {
            uint256 surplus = balance > totalEscrowed ? balance - totalEscrowed : 0;
            if (amount > surplus) revert RescueExceedsSurplus(surplus, amount);
        } else {
            if (amount > balance) revert InsufficientEscrow(balance, amount);
        }
        _safeTransfer(
            asset,
            abi.encodeCall(IERC20Like.transfer, (to, amount))
        );
        emit SurplusRescued(asset, to, amount);
    }

    /// @dev Tolerates non-standard tokens: a revert or a false/empty return
    ///      value is surfaced as TokenTransferFailed so callers unwind atomically.
    function _safeTransfer(address asset, bytes memory data) private {
        (bool success, bytes memory result) = asset.call(data);
        if (!success) revert TokenTransferFailed();
        if (result.length > 0 && !abi.decode(result, (bool)))
            revert TokenTransferFailed();
    }

    /// @notice Reconciliation snapshot used by off-chain monitors.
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
        liabilities = totalEscrowed;
        surplus = balance > liabilities ? balance - liabilities : 0;
        healthy = balance >= liabilities;
    }
}
