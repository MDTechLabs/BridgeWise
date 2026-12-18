// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CanonicalBurnableWrappedToken} from "./CanonicalBurnableWrappedToken.sol";

/// @title CanonicalBridgeBurnController
/// @notice Canonical bridge escrow & burn/mint/release/refund/fee accounting controller.
/// @dev Enforces strict solvency and accounting invariants:
///
///      Accounting Equation (in underlying token base units):
///        requiredEscrow = activeLockedBacking + pendingReleaseLiability + pendingRefundLiability + accruedProtocolFees
///        INVARIANT: actualUnderlyingBalance >= requiredEscrow
///
///      Wrapped Supply Equation (in wrapped token base units):
///        wrappedToken.totalSupply() == underlyingToWrappedDown(activeLockedBacking)
///        (with any sub-unit dust remainder explicitly tracked in `lockedDustUnderlying`
///         so user principal is never silently erased or over-minted).
///
///      Rounding Policy:
///        - Deposits / Mints: round DOWN wrapped amount minted to user (never over-mint).
///        - Fees: round UP protocol fee (never under-collect fee relative to liability).
///        - Releases: round DOWN underlying released to recipient (never over-release).
///
///      Non-standard token safety:
///        - Actual balance delta is measured on every deposit (handles fee-on-transfer tokens).
///        - Safe low-level ERC-20 calls support missing boolean return values (USDT-style).
///        - Reentrancy guard protects all external token interactions.
///        - Admin/rescue paths can NEVER withdraw backing reserves, pending releases, or refunds.
///        - Reconciliation detects external shrinkage (e.g., rebasing tokens) and safely pauses.
contract CanonicalBridgeBurnController {
    // =========================================================================
    // Constants & Types
    // =========================================================================

    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MAX_FEE_BPS = 500; // 5% hard cap

    enum BurnStatus {
        NONE,
        PENDING,
        FINALIZED,
        REFUNDED
    }

    struct BurnRecord {
        address holder;
        address recipient;
        uint256 destinationChainId;
        uint256 wrappedBurned;
        uint256 underlyingGross;
        uint256 underlyingFee;
        uint256 underlyingNet;
        BurnStatus status;
    }

    struct ReconciliationReport {
        uint256 actualEscrowBalance;
        uint256 activeLockedBacking;
        uint256 pendingReleaseLiability;
        uint256 pendingRefundLiability;
        uint256 accruedProtocolFees;
        uint256 requiredEscrow;
        uint256 wrappedTotalSupply;
        uint256 surplus;
        uint256 deficit;
        bool isSolvent;
    }

    // =========================================================================
    // Immutables & Storage
    // =========================================================================

    address public immutable underlyingToken;
    CanonicalBurnableWrappedToken public immutable wrappedToken;
    uint8 public immutable underlyingDecimals;
    uint8 public immutable wrappedDecimals;

    address public admin;
    address public guardian;
    address public settlementOperator;
    bool public paused;
    uint256 public feeBps;

    uint256 private _reentrancyLock = 1;

    /// @notice Underlying locked backing active wrapped supply.
    uint256 public activeLockedBacking;
    /// @notice Underlying reserved for burns in PENDING state awaiting finalization.
    uint256 public pendingReleaseLiability;
    /// @notice Underlying reserved for user refund claims (e.g. failed release recovery).
    uint256 public pendingRefundLiability;
    /// @notice Protocol fees accrued from completed/initiated burns.
    uint256 public accruedProtocolFees;
    /// @notice Cumulative unmintable dust remainder from decimal down-scaling (belongs to backing).
    uint256 public lockedDustUnderlying;

    uint256 public depositNonce;
    uint256 public burnNonce;
    mapping(bytes32 => BurnRecord) public burnRecords;
    mapping(address => uint256) public claimableUnderlyingRefunds;

    // =========================================================================
    // Events
    // =========================================================================

    event DepositAndMint(
        bytes32 indexed depositId,
        address indexed depositor,
        address indexed recipient,
        uint256 underlyingReceived,
        uint256 wrappedMinted,
        uint256 dustUnderlying
    );
    event BurnInitiated(
        bytes32 indexed burnId,
        address indexed holder,
        address indexed recipient,
        uint256 destinationChainId,
        uint256 wrappedBurned,
        uint256 underlyingGross,
        uint256 underlyingFee,
        uint256 underlyingNet
    );
    event ReleaseFinalized(bytes32 indexed burnId, address indexed recipient, uint256 underlyingNet);
    event BurnRefunded(bytes32 indexed burnId, address indexed holder, uint256 wrappedReminted);
    event UnderlyingRefundCredited(bytes32 indexed burnId, address indexed holder, uint256 amount);
    event UnderlyingRefundClaimed(address indexed holder, uint256 amount);
    event ProtocolFeesWithdrawn(address indexed to, uint256 amount);
    event ExcessTokensRescued(address indexed token, address indexed to, uint256 amount);
    event FeeBpsUpdated(uint256 previousFeeBps, uint256 newFeeBps);
    event PausedStateChanged(bool paused, address indexed actor);
    event ReconciliationDeficitDetected(uint256 requiredEscrow, uint256 actualBalance, uint256 deficit);

    // =========================================================================
    // Errors
    // =========================================================================

    error Unauthorized();
    error ZeroAddress();
    error ZeroAmount();
    error ContractPaused();
    error Reentrancy();
    error FeeTooHigh(uint256 feeBps, uint256 maxFeeBps);
    error UnsupportedDecimals(uint8 decimals);
    error DustAmountZeroOutput();
    error InvalidDestinationChain(uint256 chainId);
    error InvalidBurnState(bytes32 burnId, BurnStatus expected, BurnStatus actual);
    error InsufficientBacking(uint256 available, uint256 required);
    error ExceedsAccruedFees(uint256 requested, uint256 available);
    error ExceedsRescuableSurplus(uint256 requested, uint256 availableSurplus);
    error NothingToClaim();
    error SafeTransferFailed(address token);
    error AccountingInsolvent(uint256 requiredEscrow, uint256 actualBalance);

    // =========================================================================
    // Modifiers
    // =========================================================================

    modifier onlyAdmin() {
        if (msg.sender != admin) revert Unauthorized();
        _;
    }

    modifier onlyGuardianOrAdmin() {
        if (msg.sender != guardian && msg.sender != admin) revert Unauthorized();
        _;
    }

    modifier onlyOperatorOrAdmin() {
        if (msg.sender != settlementOperator && msg.sender != admin) revert Unauthorized();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    modifier nonReentrant() {
        if (_reentrancyLock != 1) revert Reentrancy();
        _reentrancyLock = 2;
        _;
        _reentrancyLock = 1;
    }

    // =========================================================================
    // Constructor
    // =========================================================================

    constructor(
        address underlyingToken_,
        address wrappedToken_,
        uint8 underlyingDecimals_,
        uint8 wrappedDecimals_,
        address initialAdmin,
        address initialGuardian,
        address initialOperator,
        uint256 initialFeeBps
    ) {
        if (
            underlyingToken_ == address(0) ||
            wrappedToken_ == address(0) ||
            initialAdmin == address(0) ||
            initialGuardian == address(0) ||
            initialOperator == address(0)
        ) {
            revert ZeroAddress();
        }
        if (underlyingDecimals_ > 36) revert UnsupportedDecimals(underlyingDecimals_);
        if (wrappedDecimals_ > 36) revert UnsupportedDecimals(wrappedDecimals_);
        if (initialFeeBps > MAX_FEE_BPS) revert FeeTooHigh(initialFeeBps, MAX_FEE_BPS);

        underlyingToken = underlyingToken_;
        wrappedToken = CanonicalBurnableWrappedToken(wrappedToken_);
        underlyingDecimals = underlyingDecimals_;
        wrappedDecimals = wrappedDecimals_;
        admin = initialAdmin;
        guardian = initialGuardian;
        settlementOperator = initialOperator;
        feeBps = initialFeeBps;
    }

    // =========================================================================
    // Governance Controls
    // =========================================================================

    function setFeeBps(uint256 newFeeBps) external onlyAdmin {
        if (newFeeBps > MAX_FEE_BPS) revert FeeTooHigh(newFeeBps, MAX_FEE_BPS);
        uint256 prev = feeBps;
        feeBps = newFeeBps;
        emit FeeBpsUpdated(prev, newFeeBps);
    }

    function setSettlementOperator(address newOperator) external onlyAdmin {
        if (newOperator == address(0)) revert ZeroAddress();
        settlementOperator = newOperator;
    }

    function pause() external onlyGuardianOrAdmin {
        paused = true;
        emit PausedStateChanged(true, msg.sender);
    }

    function unpause() external onlyAdmin {
        ReconciliationReport memory rep = reconcile();
        if (!rep.isSolvent) revert AccountingInsolvent(rep.requiredEscrow, rep.actualEscrowBalance);
        paused = false;
        emit PausedStateChanged(false, msg.sender);
    }

    // =========================================================================
    // Decimal Conversion & Rounding Helpers (Explicit Policy)
    // =========================================================================

    /// @notice Converts underlying base units to wrapped base units, rounding DOWN.
    ///         Returns `(wrappedOut, dustUnderlying)` where `dustUnderlying` is any
    ///         remainder lost to down-scaling.
    function convertUnderlyingToWrapped(
        uint256 underlyingAmount
    ) public view returns (uint256 wrappedOut, uint256 dustUnderlying) {
        if (underlyingDecimals == wrappedDecimals) {
            return (underlyingAmount, 0);
        } else if (underlyingDecimals < wrappedDecimals) {
            uint256 factor = 10 ** uint256(wrappedDecimals - underlyingDecimals);
            return (underlyingAmount * factor, 0);
        } else {
            uint256 factor = 10 ** uint256(underlyingDecimals - wrappedDecimals);
            wrappedOut = underlyingAmount / factor;
            dustUnderlying = underlyingAmount % factor;
        }
    }

    /// @notice Converts wrapped base units to underlying base units, rounding DOWN.
    function convertWrappedToUnderlying(uint256 wrappedAmount) public view returns (uint256 underlyingOut) {
        if (underlyingDecimals == wrappedDecimals) {
            return wrappedAmount;
        } else if (underlyingDecimals < wrappedDecimals) {
            uint256 factor = 10 ** uint256(wrappedDecimals - underlyingDecimals);
            return wrappedAmount / factor;
        } else {
            uint256 factor = 10 ** uint256(underlyingDecimals - wrappedDecimals);
            return wrappedAmount * factor;
        }
    }

    /// @notice Computes protocol fee, rounding UP so the protocol never under-collects.
    function computeFeeUp(uint256 grossAmount) public view returns (uint256) {
        if (feeBps == 0 || grossAmount == 0) return 0;
        return (grossAmount * feeBps + (BPS_DENOMINATOR - 1)) / BPS_DENOMINATOR;
    }

    // =========================================================================
    // Core Bridge Flow: Deposit & Mint
    // =========================================================================

    /// @notice Deposits underlying tokens into escrow and mints canonical wrapped tokens.
    /// @dev Measures actual received balance delta to safely handle fee-on-transfer tokens.
    function depositAndMint(
        uint256 nominalAmount,
        address recipient
    ) external whenNotPaused nonReentrant returns (bytes32 depositId, uint256 wrappedMinted) {
        if (recipient == address(0)) revert ZeroAddress();
        if (nominalAmount == 0) revert ZeroAmount();

        uint256 balBefore = _balanceOf(underlyingToken, address(this));
        _safeTransferFrom(underlyingToken, msg.sender, address(this), nominalAmount);
        uint256 balAfter = _balanceOf(underlyingToken, address(this));

        if (balAfter <= balBefore) revert ZeroAmount();
        uint256 actualReceived = balAfter - balBefore;

        uint256 dustUnderlying;
        (wrappedMinted, dustUnderlying) = convertUnderlyingToWrapped(actualReceived);
        if (wrappedMinted == 0) revert DustAmountZeroOutput();

        uint256 backingCredited = actualReceived - dustUnderlying;
        depositNonce += 1;
        depositId = keccak256(
            abi.encode(block.chainid, address(this), msg.sender, recipient, actualReceived, depositNonce)
        );

        activeLockedBacking += backingCredited;
        lockedDustUnderlying += dustUnderlying;

        wrappedToken.bridgeMint(recipient, wrappedMinted, depositId);

        emit DepositAndMint(
            depositId,
            msg.sender,
            recipient,
            actualReceived,
            wrappedMinted,
            dustUnderlying
        );
    }

    // =========================================================================
    // Core Bridge Flow: Canonical-Bridge-Scoped Burn & Release
    // =========================================================================

    /// @notice Burns caller's wrapped tokens exclusively through this canonical bridge
    ///         and reserves underlying backing for release on `destinationChainId`.
    function initiateBurnForRelease(
        uint256 wrappedAmount,
        address recipient,
        uint256 destinationChainId
    ) external whenNotPaused nonReentrant returns (bytes32 burnId) {
        if (recipient == address(0)) revert ZeroAddress();
        if (wrappedAmount == 0) revert ZeroAmount();
        if (destinationChainId == 0 || destinationChainId == block.chainid) {
            revert InvalidDestinationChain(destinationChainId);
        }

        uint256 underlyingGross = convertWrappedToUnderlying(wrappedAmount);
        if (underlyingGross == 0) revert DustAmountZeroOutput();
        if (underlyingGross > activeLockedBacking) {
            revert InsufficientBacking(activeLockedBacking, underlyingGross);
        }

        uint256 fee = computeFeeUp(underlyingGross);
        if (fee >= underlyingGross) revert DustAmountZeroOutput();
        uint256 underlyingNet = underlyingGross - fee;

        burnNonce += 1;
        burnId = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                msg.sender,
                recipient,
                destinationChainId,
                wrappedAmount,
                burnNonce
            )
        );

        // Effects before interaction
        activeLockedBacking -= underlyingGross;
        pendingReleaseLiability += underlyingNet;
        accruedProtocolFees += fee;

        burnRecords[burnId] = BurnRecord({
            holder: msg.sender,
            recipient: recipient,
            destinationChainId: destinationChainId,
            wrappedBurned: wrappedAmount,
            underlyingGross: underlyingGross,
            underlyingFee: fee,
            underlyingNet: underlyingNet,
            status: BurnStatus.PENDING
        });

        // Burn exclusively as the canonical bridge (requires holder allowance)
        wrappedToken.bridgeBurn(msg.sender, wrappedAmount, burnId);

        emit BurnInitiated(
            burnId,
            msg.sender,
            recipient,
            destinationChainId,
            wrappedAmount,
            underlyingGross,
            fee,
            underlyingNet
        );
    }

    /// @notice Finalizes a pending burn by releasing net underlying tokens to `recipient`.
    function finalizeRelease(bytes32 burnId) external onlyOperatorOrAdmin whenNotPaused nonReentrant {
        BurnRecord storage rec = burnRecords[burnId];
        if (rec.status != BurnStatus.PENDING) {
            revert InvalidBurnState(burnId, BurnStatus.PENDING, rec.status);
        }

        rec.status = BurnStatus.FINALIZED;
        pendingReleaseLiability -= rec.underlyingNet;

        _safeTransfer(underlyingToken, rec.recipient, rec.underlyingNet);
        emit ReleaseFinalized(burnId, rec.recipient, rec.underlyingNet);
    }

    /// @notice Safely refunds a failed burn by re-minting wrapped tokens back to `holder`
    ///         (and reversing the fee back into `activeLockedBacking`), idempotently.
    function refundFailedBurn(bytes32 burnId) external onlyOperatorOrAdmin whenNotPaused nonReentrant {
        BurnRecord storage rec = burnRecords[burnId];
        if (rec.status != BurnStatus.PENDING) {
            revert InvalidBurnState(burnId, BurnStatus.PENDING, rec.status);
        }

        rec.status = BurnStatus.REFUNDED;
        pendingReleaseLiability -= rec.underlyingNet;
        accruedProtocolFees -= rec.underlyingFee;
        activeLockedBacking += rec.underlyingGross;

        bytes32 refundMintId = keccak256(abi.encode("REFUND_MINT", burnId));
        wrappedToken.bridgeMint(rec.holder, rec.wrappedBurned, refundMintId);

        emit BurnRefunded(burnId, rec.holder, rec.wrappedBurned);
    }

    /// @notice Alternative recovery when a recipient cannot receive direct transfer:
    ///         credits pull-based underlying refund claim to the holder.
    function creditUnderlyingRefund(bytes32 burnId) external onlyOperatorOrAdmin nonReentrant {
        BurnRecord storage rec = burnRecords[burnId];
        if (rec.status != BurnStatus.PENDING) {
            revert InvalidBurnState(burnId, BurnStatus.PENDING, rec.status);
        }

        rec.status = BurnStatus.REFUNDED;
        pendingReleaseLiability -= rec.underlyingNet;
        pendingRefundLiability += rec.underlyingNet;
        claimableUnderlyingRefunds[rec.holder] += rec.underlyingNet;

        emit UnderlyingRefundCredited(burnId, rec.holder, rec.underlyingNet);
    }

    /// @notice Pull-based claim for credited underlying refunds (works even while paused).
    function claimUnderlyingRefund() external nonReentrant {
        uint256 amount = claimableUnderlyingRefunds[msg.sender];
        if (amount == 0) revert NothingToClaim();

        claimableUnderlyingRefunds[msg.sender] = 0;
        pendingRefundLiability -= amount;

        _safeTransfer(underlyingToken, msg.sender, amount);
        emit UnderlyingRefundClaimed(msg.sender, amount);
    }

    // =========================================================================
    // Admin Fee Withdrawal & Protected Rescue (Cannot Touch User Backing)
    // =========================================================================

    function withdrawProtocolFees(address to, uint256 amount) external onlyAdmin nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (amount > accruedProtocolFees) revert ExceedsAccruedFees(amount, accruedProtocolFees);

        ReconciliationReport memory rep = reconcile();
        if (!rep.isSolvent) revert AccountingInsolvent(rep.requiredEscrow, rep.actualEscrowBalance);

        accruedProtocolFees -= amount;
        _safeTransfer(underlyingToken, to, amount);
        emit ProtocolFeesWithdrawn(to, amount);
    }

    /// @notice Rescues ONLY unencumbered surplus tokens above all user claims, locked backing,
    ///         locked dust, pending releases, pending refunds, and accrued fees.
    ///         Can NEVER withdraw assets backing outstanding user claims.
    function rescueExcessTokens(
        address token,
        address to,
        uint256 amount
    ) external onlyAdmin nonReentrant {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        if (token == underlyingToken) {
            ReconciliationReport memory rep = reconcile();
            if (!rep.isSolvent || amount > rep.surplus) {
                revert ExceedsRescuableSurplus(amount, rep.surplus);
            }
        }

        _safeTransfer(token, to, amount);
        emit ExcessTokensRescued(token, to, amount);
    }

    // =========================================================================
    // Reconciliation Procedure
    // =========================================================================

    function reconcile() public view returns (ReconciliationReport memory rep) {
        rep.actualEscrowBalance = _balanceOf(underlyingToken, address(this));
        rep.activeLockedBacking = activeLockedBacking;
        rep.pendingReleaseLiability = pendingReleaseLiability;
        rep.pendingRefundLiability = pendingRefundLiability;
        rep.accruedProtocolFees = accruedProtocolFees;
        rep.requiredEscrow =
            activeLockedBacking +
            lockedDustUnderlying +
            pendingReleaseLiability +
            pendingRefundLiability +
            accruedProtocolFees;
        rep.wrappedTotalSupply = wrappedToken.totalSupply();

        if (rep.actualEscrowBalance >= rep.requiredEscrow) {
            rep.surplus = rep.actualEscrowBalance - rep.requiredEscrow;
            rep.deficit = 0;
            rep.isSolvent = true;
        } else {
            rep.surplus = 0;
            rep.deficit = rep.requiredEscrow - rep.actualEscrowBalance;
            rep.isSolvent = false;
        }
    }

    /// @notice Permissionless reconciliation check: if any mismatch/deficit is detected
    ///         (e.g., from a rebasing or slashing underlying token), immediately pauses
    ///         bridge mints/burns/releases to protect solvency.
    function reconcileAndPauseIfInsolvent() external returns (ReconciliationReport memory rep) {
        rep = reconcile();
        if (!rep.isSolvent) {
            paused = true;
            emit ReconciliationDeficitDetected(rep.requiredEscrow, rep.actualEscrowBalance, rep.deficit);
            emit PausedStateChanged(true, msg.sender);
        }
    }

    // =========================================================================
    // Safe Low-Level ERC-20 Helpers (Handles Non-Standard Missing-Bool Returns)
    // =========================================================================

    function _balanceOf(address token, address account) internal view returns (uint256) {
        (bool ok, bytes memory data) = token.staticcall(
            abi.encodeWithSelector(0x70a08231, account) // balanceOf(address)
        );
        if (!ok || data.length < 32) revert SafeTransferFailed(token);
        return abi.decode(data, (uint256));
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(0xa9059cbb, to, amount) // transfer(address,uint256)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) {
            revert SafeTransferFailed(token);
        }
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(0x23b872dd, from, to, amount) // transferFrom(address,address,uint256)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) {
            revert SafeTransferFailed(token);
        }
    }
}
