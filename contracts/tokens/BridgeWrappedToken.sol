// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title BridgeWrappedToken
/// @notice Standardized ERC-20 for bridged assets (e.g. bwUSDC, bwETH). Minting
///         and privileged burning are restricted to the Bridge Vault contract:
///         the vault mints synthetic assets upon lock verification on the
///         destination chain, and burns them prior to release on the source chain.
/// @dev Uses OpenZeppelin v5 `AccessControl`; unauthorized callers to `mint`
///      or `burnFrom` revert with `AccessControlUnauthorizedAccount`.
contract BridgeWrappedToken is ERC20, ERC20Burnable, AccessControl {
    /// @notice Role allowed to mint new wrapped supply.
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    /// @notice Role allowed to burn supply from arbitrary holders via `burnFrom`.
    bytes32 public constant BURNER_ROLE = keccak256("BURNER_ROLE");
    /// @notice Role allowed to update the canonical asset registry metadata.
    bytes32 public constant REGISTRY_ADMIN_ROLE = keccak256("REGISTRY_ADMIN_ROLE");

    /// @notice Canonical identifier of the underlying asset this token represents.
    /// @dev Normalized form: lowercase, chain-agnostic asset key (e.g. "native:eth",
    ///      "erc20:0x..."). Used by the supported asset registry to validate hops.
    bytes32 public immutable assetId;
    /// @notice Chain ID on which the underlying asset is canonical.
    uint256 public immutable underlyingChainId;
    /// @notice Address of the canonical underlying asset (address(0) for native tokens).
    address public immutable underlyingAsset;
    /// @notice Whether this wrapped token represents a wrapped-native asset.
    bool public immutable isWrappedNative;
    /// @notice Registry-backed decimals for the underlying asset; must match token decimals.
    uint8 public immutable underlyingDecimals;

    /// @notice Emitted when registry metadata is refreshed by an admin.
    event AssetMetadataUpdated(bytes32 indexed assetId, uint8 decimals, bool isWrappedNative);

    /// @notice Thrown when a caller attempts to burn tokens directly outside the canonical bridge.
    error DirectBurnDisabled();

    /// @param name_ ERC-20 name (e.g. "Bridged USDC").
    /// @param symbol_ ERC-20 symbol (e.g. "bwUSDC").
    /// @param bridgeVault Address of the Bridge Vault contract granted mint/burn rights.
    /// @param admin Address granted `DEFAULT_ADMIN_ROLE` for future role management.
    /// @param assetId_ Canonical normalized asset identifier from the supported asset registry.
    /// @param underlyingChainId_ Chain ID where the underlying asset is canonical.
    /// @param underlyingAsset_ Address of the underlying asset (address(0) for native).
    /// @param isWrappedNative_ True when wrapping the chain's native token.
    /// @param underlyingDecimals_ Registry-declared decimals of the underlying asset.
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
    ) ERC20(name_, symbol_) {
        require(assetId_ != bytes32(0), "BridgeWrappedToken: empty assetId");
        require(underlyingChainId_ != 0, "BridgeWrappedToken: invalid chainId");
        require(underlyingDecimals_ <= 77, "BridgeWrappedToken: decimals too large");
        if (isWrappedNative_) {
            require(underlyingAsset_ == address(0), "BridgeWrappedToken: native asset must be zero address");
        } else {
            require(underlyingAsset_ != address(0), "BridgeWrappedToken: non-native asset must be non-zero");
        }

        assetId = assetId_;
        underlyingChainId = underlyingChainId_;
        underlyingAsset = underlyingAsset_;
        isWrappedNative = isWrappedNative_;
        underlyingDecimals = underlyingDecimals_;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(REGISTRY_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, bridgeVault);
        _grantRole(BURNER_ROLE, bridgeVault);
    }

    /// @notice Returns the canonical asset identifier for this wrapped token.
    function canonicalAssetId() external view returns (bytes32) {
        return assetId;
    }

    /// @notice Returns the registry-backed metadata used to validate hops.
    function assetMetadata()
        external
        view
        returns (
            bytes32 assetId_,
            uint256 underlyingChainId_,
            address underlyingAsset_,
            bool isWrappedNative_,
            uint8 underlyingDecimals_
        )
    {
        return (assetId, underlyingChainId, underlyingAsset, isWrappedNative, underlyingDecimals);
    }

    /// @notice Validates that a hop's asset identifier and decimals match this token's
    ///         registry metadata. Reverts on mismatch so unsafe routes cannot execute.
    /// @param hopAssetId Canonical asset identifier supplied by the route.
    /// @param hopDecimals Decimals supplied by the route/provider for the hop.
    function validateHop(bytes32 hopAssetId, uint8 hopDecimals) public view {
        require(hopAssetId == assetId, "BridgeWrappedToken: assetId mismatch");
        require(hopDecimals == decimals(), "BridgeWrappedToken: decimals mismatch");
        require(hopDecimals == underlyingDecimals, "BridgeWrappedToken: registry decimals mismatch");
    }

    /// @notice Mint `amount` of wrapped tokens to `to`. Restricted to `MINTER_ROLE`.
    function mint(address to, uint256 amount) external virtual onlyRole(MINTER_ROLE) {
        _mint(to, amount);
    }

    /// @notice Mint `amount` of wrapped tokens to `to` after validating the hop's
    ///         asset identifier and decimals against the registry metadata.
    function mintValidated(address to, uint256 amount, bytes32 hopAssetId, uint8 hopDecimals)
        external
        virtual
        onlyRole(MINTER_ROLE)
    {
        validateHop(hopAssetId, hopDecimals);
        _mint(to, amount);
    }

    /// @notice Direct self-burning is disabled so burn authorization remains strictly
    ///         scoped to the canonical bridge (`BURNER_ROLE`), preserving supply and
    ///         reserve accounting invariants.
    function burn(uint256) public pure override {
        revert DirectBurnDisabled();
    }

    /// @notice Burn `amount` from `account` (subject to allowance). Restricted to
    ///         `BURNER_ROLE` so only the bridge can burn on release execution.
    /// @dev Overrides `ERC20Burnable.burnFrom` to add the role gate while keeping
    ///      the standard allowance accounting from the parent implementation.
    function burnFrom(address account, uint256 amount) public override onlyRole(BURNER_ROLE) {
        super.burnFrom(account, amount);
    }

    /// @notice Burn `amount` from `account` after validating the hop's asset identifier
    ///         and decimals against the registry metadata.
    function burnFromValidated(address account, uint256 amount, bytes32 hopAssetId, uint8 hopDecimals)
        external
        onlyRole(BURNER_ROLE)
    {
        validateHop(hopAssetId, hopDecimals);
        super.burnFrom(account, amount);
    }
}
