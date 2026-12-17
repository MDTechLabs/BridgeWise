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

/// @title AssetAllowlistTimelock
/// @notice Delays every change to the set of bridgeable assets so users can
///         exit before a new asset is enabled or an existing one is removed.
/// @dev Properties:
///      - Only the admin can schedule or cancel; execution is permissionless
///        once the delay has elapsed.
///      - At most one pending change exists per asset. Cancelling and
///        rescheduling restarts the full delay (no bypass by overwrite).
///      - Already-locked assets remain accounted for after de-listing; the
///        allowlist gates new locks only and can never move user backing.
contract AssetAllowlistTimelock {
    error ZeroAddress();
    error NotAdmin();
    error DelayTooShort(uint256 minimum, uint256 actual);
    error ChangeAlreadyPending(address asset, uint256 changeId);
    error UnknownChange(uint256 changeId);
    error ChangeNotReady(uint256 eta, uint256 nowTimestamp);
    error ChangeAlreadyFinalized(uint256 changeId);
    error AssetNotBridgeable(address asset);
    error TokenTransferFailed();
    error InsufficientLocked(uint256 available, uint256 requested);
    error Reentrancy();

    struct PendingChange {
        address asset;
        bool allowed;
        uint64 eta;
        bool executed;
        bool cancelled;
    }

    IERC20Like public immutable token;
    address public immutable admin;
    uint64 public immutable minDelay;

    uint256 public nextChangeId = 1;
    mapping(uint256 => PendingChange) public changes;
    mapping(address => uint256) public pendingChangeForAsset;
    mapping(address => bool) public isBridgeable;

    mapping(address => uint256) public locked;
    uint256 public totalLocked;

    uint256 private _reentrancy = 1;

    event ChangeScheduled(
        uint256 indexed changeId,
        address indexed asset,
        bool allowed,
        uint64 eta
    );
    event ChangeCancelled(uint256 indexed changeId, address indexed asset);
    event ChangeExecuted(
        uint256 indexed changeId,
        address indexed asset,
        bool allowed
    );
    event Locked(address indexed asset, address indexed user, uint256 amount);
    event Released(address indexed asset, address indexed to, uint256 amount);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier nonReentrant() {
        if (_reentrancy != 1) revert Reentrancy();
        _reentrancy = 2;
        _;
        _reentrancy = 1;
    }

    constructor(address token_, address admin_, uint64 minDelay_) {
        if (token_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (minDelay_ == 0) revert DelayTooShort(1, 0);
        token = IERC20Like(token_);
        admin = admin_;
        minDelay = minDelay_;
    }

    function scheduleAllowlistChange(
        address asset,
        bool allowed
    ) external onlyAdmin returns (uint256 changeId) {
        if (asset == address(0)) revert ZeroAddress();
        uint256 pending = pendingChangeForAsset[asset];
        if (pending != 0 && !changes[pending].executed && !changes[pending].cancelled)
            revert ChangeAlreadyPending(asset, pending);

        changeId = nextChangeId++;
        uint64 eta = uint64(block.timestamp) + minDelay;
        changes[changeId] = PendingChange({
            asset: asset,
            allowed: allowed,
            eta: eta,
            executed: false,
            cancelled: false
        });
        pendingChangeForAsset[asset] = changeId;
        emit ChangeScheduled(changeId, asset, allowed, eta);
    }

    function executeAllowlistChange(uint256 changeId) external {
        PendingChange storage change = changes[changeId];
        if (change.asset == address(0)) revert UnknownChange(changeId);
        if (change.executed || change.cancelled)
            revert ChangeAlreadyFinalized(changeId);
        if (block.timestamp < change.eta)
            revert ChangeNotReady(change.eta, block.timestamp);

        change.executed = true;
        isBridgeable[change.asset] = change.allowed;
        pendingChangeForAsset[change.asset] = 0;
        emit ChangeExecuted(changeId, change.asset, change.allowed);
    }

    function cancelAllowlistChange(uint256 changeId) external onlyAdmin {
        PendingChange storage change = changes[changeId];
        if (change.asset == address(0)) revert UnknownChange(changeId);
        if (change.executed || change.cancelled)
            revert ChangeAlreadyFinalized(changeId);
        change.cancelled = true;
        pendingChangeForAsset[change.asset] = 0;
        emit ChangeCancelled(changeId, change.asset);
    }

    /// @notice Locks an allowlisted asset. De-listing later does not move or
    ///         unlock existing backing.
    function lockAsset(uint256 amount) external nonReentrant {
        if (!isBridgeable[address(token)]) revert AssetNotBridgeable(address(token));
        uint256 before = token.balanceOf(address(this));
        (bool success, bytes memory result) = address(token).call(
            abi.encodeCall(
                IERC20Like.transferFrom,
                (msg.sender, address(this), amount)
            )
        );
        if (!success || (result.length > 0 && !abi.decode(result, (bool))))
            revert TokenTransferFailed();
        uint256 received = token.balanceOf(address(this)) - before;
        locked[msg.sender] += received;
        totalLocked += received;
        emit Locked(address(token), msg.sender, received);
    }

    /// @notice Releases locked backing to its owner. There is deliberately no
    ///         admin rescue: locked balances are user liabilities.
    function releaseAsset(uint256 amount) external nonReentrant {
        uint256 available = locked[msg.sender];
        if (amount == 0 || amount > available)
            revert InsufficientLocked(available, amount);
        locked[msg.sender] = available - amount;
        totalLocked -= amount;
        (bool success, bytes memory result) = address(token).call(
            abi.encodeCall(IERC20Like.transfer, (msg.sender, amount))
        );
        if (!success || (result.length > 0 && !abi.decode(result, (bool))))
            revert TokenTransferFailed();
        emit Released(address(token), msg.sender, amount);
    }
}
