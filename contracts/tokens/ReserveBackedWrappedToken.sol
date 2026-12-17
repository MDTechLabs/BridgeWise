// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {BridgeWrappedToken} from "./BridgeWrappedToken.sol";

/// @title ReserveBackedWrappedToken
/// @notice Wrapped token whose supply can never exceed the underlying recorded
///         as locked for it.
/// @dev Invariant: totalSupply() + totalPending <= provenReserve. All are in
///      token base units, so there is no conversion or rounding. Burning retires
///      supply and the matching reserve together. This contract cannot see the
///      source chain: it trusts RESERVE_ROLE for the deposit data and checks only
///      that the reported depth is enough.
contract ReserveBackedWrappedToken is BridgeWrappedToken {
    /// @notice Role allowed to record locked underlying. Keep it separate from
    ///         the minter in production.
    bytes32 public constant RESERVE_ROLE = keccak256("RESERVE_ROLE");

    uint256 public provenReserve;
    /// @notice Blocks a source deposit must be buried under before it counts.
    uint256 public minConfirmations = 64;
    /// @notice Recorded deposits that have not been minted yet.
    mapping(bytes32 => uint256) public pendingDeposit;
    uint256 public totalPending;
    /// @notice Never cleared, so a resubmitted proof cannot be counted again.
    mapping(bytes32 => bool) public recordedDeposits;

    event MinConfirmationsSet(uint256 minConfirmations);
    event DepositRecorded(bytes32 indexed depositId, uint256 amount);
    event DepositMinted(bytes32 indexed depositId, address indexed to, uint256 amount);

    error ReserveExceeded(uint256 committed, uint256 reserve);
    error DirectMintDisabled();
    error ZeroAmount();
    error DepositNotFinalized(uint256 depositBlock, uint256 sourceHead);
    error NothingToMint(bytes32 depositId);
    error DepositAlreadyRecorded(bytes32 depositId);

    constructor(
        string memory name_,
        string memory symbol_,
        address bridgeVault,
        address admin,
        bytes32 assetId_,
        uint256 underlyingChainId_,
        address underlyingAsset_,
        bool isWrappedNative_,
        uint8 underlyingDecimals_
    )
        BridgeWrappedToken(
            name_,
            symbol_,
            bridgeVault,
            admin,
            assetId_,
            underlyingChainId_,
            underlyingAsset_,
            isWrappedNative_,
            underlyingDecimals_
        )
    {
        _grantRole(RESERVE_ROLE, admin);
    }

    function setMinConfirmations(uint256 value) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(value != 0, "ReserveBackedWrappedToken: zero confirmations");
        minConfirmations = value;
        emit MinConfirmationsSet(value);
    }

    /// @notice Identifier of one deposit log on the underlying chain.
    function depositIdOf(bytes32 txHash, uint256 logIndex) public view returns (bytes32) {
        return keccak256(abi.encode(underlyingChainId, txHash, logIndex));
    }

    /// @notice Records a source-chain deposit once it is deep enough to be final.
    function recordFinalizedDeposit(
        bytes32 txHash,
        uint256 logIndex,
        uint256 amount,
        uint256 depositBlock,
        uint256 sourceHead
    ) external onlyRole(RESERVE_ROLE) returns (bytes32 depositId) {
        if (amount == 0) revert ZeroAmount();
        if (sourceHead < depositBlock + minConfirmations) {
            revert DepositNotFinalized(depositBlock, sourceHead);
        }
        depositId = depositIdOf(txHash, logIndex);
        if (recordedDeposits[depositId]) revert DepositAlreadyRecorded(depositId);
        recordedDeposits[depositId] = true;
        pendingDeposit[depositId] = amount;
        totalPending += amount;
        provenReserve += amount;
        emit DepositRecorded(depositId, amount);
    }

    /// @notice Mints exactly what a recorded deposit locked.
    function mintForDeposit(bytes32 depositId, address to) external onlyRole(MINTER_ROLE) {
        uint256 amount = pendingDeposit[depositId];
        if (amount == 0) revert NothingToMint(depositId);
        delete pendingDeposit[depositId];
        totalPending -= amount;
        _mint(to, amount);
        emit DepositMinted(depositId, to, amount);
    }

    /// @dev Every mint must name a recorded deposit.
    function mint(address, uint256) external pure override {
        revert DirectMintDisabled();
    }

    function mintValidated(address, uint256, bytes32, uint8) external pure override {
        revert DirectMintDisabled();
    }

    /// @notice Current position, for comparing against off-chain records.
    function reconcile()
        external
        view
        returns (uint256 supply, uint256 pending, uint256 reserve, bool solvent)
    {
        supply = totalSupply();
        pending = totalPending;
        reserve = provenReserve;
        solvent = supply + pending <= reserve;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (to == address(0)) {
            provenReserve -= value;
        } else if (from == address(0) && totalSupply() + totalPending > provenReserve) {
            revert ReserveExceeded(totalSupply() + totalPending, provenReserve);
        }
    }
}
