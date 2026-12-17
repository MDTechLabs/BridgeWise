// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {BridgeWrappedToken} from "./BridgeWrappedToken.sol";

/// @title ReserveBackedWrappedToken
/// @notice Wrapped token whose supply can never exceed the underlying recorded
///         as locked for it.
/// @dev Invariant: totalSupply() <= provenReserve. Both are in token base units,
///      so there is no conversion or rounding. Burning retires supply and the
///      matching reserve together.
contract ReserveBackedWrappedToken is BridgeWrappedToken {
    /// @notice Role allowed to record locked underlying. Keep it separate from
    ///         the minter in production.
    bytes32 public constant RESERVE_ROLE = keccak256("RESERVE_ROLE");

    uint256 public provenReserve;

    event ReserveIncreased(uint256 amount, uint256 provenReserve);

    error ReserveExceeded(uint256 supply, uint256 reserve);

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

    function addReserve(uint256 amount) external onlyRole(RESERVE_ROLE) {
        provenReserve += amount;
        emit ReserveIncreased(amount, provenReserve);
    }

    /// @notice Current position, for comparing against off-chain records.
    function reconcile() external view returns (uint256 supply, uint256 reserve, bool solvent) {
        supply = totalSupply();
        reserve = provenReserve;
        solvent = supply <= reserve;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (to == address(0)) {
            provenReserve -= value;
        } else if (from == address(0) && totalSupply() > provenReserve) {
            revert ReserveExceeded(totalSupply(), provenReserve);
        }
    }
}
