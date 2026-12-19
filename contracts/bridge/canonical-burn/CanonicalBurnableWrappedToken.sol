// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CanonicalBurnableWrappedToken
/// @notice ERC-20 wrapped bridge token whose mint and burn authorization is strictly
///         scoped to a SINGLE canonical bridge contract.
/// @dev Security invariants:
///      - Direct `burn()` and `burnFrom()` are permanently disabled (`DirectBurnDisabled`).
///      - Only `canonicalBridge` may call `bridgeMint` and `bridgeBurn`.
///      - `canonicalBridge` migration requires a 2-step timelocked proposal (`MIGRATION_DELAY`)
///        and can never be hijacked atomically or granted to multiple burners simultaneously.
///      - Idempotent `consumedMintIds` and `consumedBurnIds` prevent duplicate mints/burns.
///      - Exact accounting invariant: `totalMinted - totalBurned == totalSupply()`.
contract CanonicalBurnableWrappedToken {
    // =========================================================================
    // Constants
    // =========================================================================

    uint64 public constant MIGRATION_DELAY = 2 days;

    // =========================================================================
    // ERC-20 Metadata & State
    // =========================================================================

    string public name;
    string public symbol;
    uint8 public immutable decimals;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    // =========================================================================
    // Canonical Bridge Scope & Accounting State
    // =========================================================================

    address public admin;
    address public canonicalBridge;
    address public pendingCanonicalBridge;
    uint64 public migrationExecutableAt;

    uint256 public totalMinted;
    uint256 public totalBurned;

    mapping(bytes32 => bool) public consumedMintIds;
    mapping(bytes32 => bool) public consumedBurnIds;

    // =========================================================================
    // Events
    // =========================================================================

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event CanonicalBridgeProposed(address indexed currentBridge, address indexed proposedBridge, uint64 executableAt);
    event CanonicalBridgeMigrationCancelled(address indexed cancelledBridge);
    event CanonicalBridgeMigrated(address indexed previousBridge, address indexed newBridge);
    event BridgeMint(bytes32 indexed mintId, address indexed to, uint256 amount, address indexed bridge);
    event BridgeBurn(bytes32 indexed burnId, address indexed from, uint256 amount, address indexed bridge);

    // =========================================================================
    // Errors
    // =========================================================================

    error UnauthorizedAdmin();
    error UnauthorizedBridge(address caller, address expectedBridge);
    error DirectBurnDisabled();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientBalance(address account, uint256 available, uint256 required);
    error InsufficientAllowance(address spender, uint256 available, uint256 required);
    error DuplicateMintId(bytes32 mintId);
    error DuplicateBurnId(bytes32 burnId);
    error NoPendingMigration();
    error MigrationTimelockActive(uint64 executableAt, uint64 currentTimestamp);
    error SameBridgeAddress();

    // =========================================================================
    // Modifiers
    // =========================================================================

    modifier onlyAdmin() {
        if (msg.sender != admin) revert UnauthorizedAdmin();
        _;
    }

    modifier onlyCanonicalBridge() {
        if (msg.sender != canonicalBridge) {
            revert UnauthorizedBridge(msg.sender, canonicalBridge);
        }
        _;
    }

    // =========================================================================
    // Constructor
    // =========================================================================

    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_,
        address initialAdmin,
        address initialCanonicalBridge
    ) {
        if (initialAdmin == address(0) || initialCanonicalBridge == address(0)) revert ZeroAddress();
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
        admin = initialAdmin;
        canonicalBridge = initialCanonicalBridge;
        emit AdminTransferred(address(0), initialAdmin);
        emit CanonicalBridgeMigrated(address(0), initialCanonicalBridge);
    }

    // =========================================================================
    // Governance & 2-Step Timelocked Canonical Bridge Migration
    // =========================================================================

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        address prev = admin;
        admin = newAdmin;
        emit AdminTransferred(prev, newAdmin);
    }

    function proposeCanonicalBridge(address newBridge) external onlyAdmin {
        if (newBridge == address(0)) revert ZeroAddress();
        if (newBridge == canonicalBridge) revert SameBridgeAddress();
        uint64 execAt = uint64(block.timestamp) + MIGRATION_DELAY;
        pendingCanonicalBridge = newBridge;
        migrationExecutableAt = execAt;
        emit CanonicalBridgeProposed(canonicalBridge, newBridge, execAt);
    }

    function cancelCanonicalBridgeMigration() external onlyAdmin {
        if (pendingCanonicalBridge == address(0)) revert NoPendingMigration();
        address cancelled = pendingCanonicalBridge;
        pendingCanonicalBridge = address(0);
        migrationExecutableAt = 0;
        emit CanonicalBridgeMigrationCancelled(cancelled);
    }

    function executeCanonicalBridgeMigration() external onlyAdmin {
        address nextBridge = pendingCanonicalBridge;
        if (nextBridge == address(0)) revert NoPendingMigration();
        if (uint64(block.timestamp) < migrationExecutableAt) {
            revert MigrationTimelockActive(migrationExecutableAt, uint64(block.timestamp));
        }

        address prev = canonicalBridge;
        canonicalBridge = nextBridge;
        pendingCanonicalBridge = address(0);
        migrationExecutableAt = 0;

        emit CanonicalBridgeMigrated(prev, nextBridge);
    }

    // =========================================================================
    // Standard ERC-20 Transfers & Approvals
    // =========================================================================

    function approve(address spender, uint256 amount) external returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance(msg.sender, allowed, amount);
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    // =========================================================================
    // Explicitly Disabled Direct Burn Surfaces
    // =========================================================================

    /// @notice Direct self-burn is permanently disabled to protect bridge liability accounting.
    function burn(uint256) external pure {
        revert DirectBurnDisabled();
    }

    /// @notice Arbitrary burnFrom is permanently disabled; all burns must go through `bridgeBurn`.
    function burnFrom(address, uint256) external pure {
        revert DirectBurnDisabled();
    }

    // =========================================================================
    // Canonical-Bridge-Scoped Mint & Burn
    // =========================================================================

    function bridgeMint(
        address to,
        uint256 amount,
        bytes32 mintId
    ) external onlyCanonicalBridge {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (consumedMintIds[mintId]) revert DuplicateMintId(mintId);

        consumedMintIds[mintId] = true;
        totalMinted += amount;
        totalSupply += amount;
        balanceOf[to] += amount;

        emit Transfer(address(0), to, amount);
        emit BridgeMint(mintId, to, amount, msg.sender);
    }

    /// @notice Burns `amount` from `from` exclusively when invoked by `canonicalBridge`.
    ///         Requires holder allowance to `canonicalBridge` so even a compromised relayer
    ///         cannot force-burn tokens a holder did not approve for bridging.
    function bridgeBurn(
        address from,
        uint256 amount,
        bytes32 burnId
    ) external onlyCanonicalBridge {
        if (from == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (consumedBurnIds[burnId]) revert DuplicateBurnId(burnId);

        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance(msg.sender, allowed, amount);
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
        }

        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance(from, bal, amount);

        consumedBurnIds[burnId] = true;
        unchecked {
            balanceOf[from] = bal - amount;
            totalSupply -= amount;
        }
        totalBurned += amount;

        emit Transfer(from, address(0), amount);
        emit BridgeBurn(burnId, from, amount, msg.sender);
    }

    /// @notice Verifies exact supply accounting invariant.
    function checkSupplyInvariant() external view returns (bool ok, uint256 expectedSupply) {
        expectedSupply = totalMinted - totalBurned;
        ok = (expectedSupply == totalSupply);
    }

    // =========================================================================
    // Internal Helpers
    // =========================================================================

    function _transfer(address from, address to, uint256 amount) internal {
        if (from == address(0) || to == address(0)) revert ZeroAddress();
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance(from, bal, amount);
        unchecked {
            balanceOf[from] = bal - amount;
            balanceOf[to] += amount;
        }
        emit Transfer(from, to, amount);
    }
}
