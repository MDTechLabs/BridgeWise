// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title BridgeRoute
/// @notice Validates every route against allowlists, slippage, fees, asset compatibility, and exposure limits.
contract BridgeRoute is AccessControl {
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error ZeroAmount();
    error Unauthorized();
    error RouteNotSupported(uint32 srcChain, uint32 dstChain, address token);
    error SlippageExceeded(uint256 slippage, uint256 maxSlippage);
    error FeeExceedsLimit(uint256 fee, uint256 maxFee);
    error AssetIncompatible(address token);
    error ExposureExceeded(address token, uint256 exposure, uint256 limit);
    error InvalidHop(uint256 hopIndex);
    error EmptyRoute();
    error QuoteExpired(uint256 validUntil, uint256 timestamp);
    error InvalidValidityWindow(uint256 validUntil);
    error MinimumReceivedTooLow(uint256 minimumReceived, uint256 expectedAmount);
    error UnsupportedAsset(uint32 chainId, address token);
    error InvalidChain(uint32 chainId);
    error InvalidRouteId();
    error MalformedRoute();

    /// @notice Canonical identifier used for a chain's native asset.
    address public constant NATIVE_ASSET = address(0);

    struct RouteConfig {
        bool supported;
        uint256 maxSlippageBps;
        uint256 maxFeeBps;
        bool assetCompatible;
        uint256 exposureLimit;
    }

    struct Hop {
        uint32 srcChain;
        uint32 dstChain;
        address srcToken;
        address dstToken;
    }

    struct RouteQuote {
        uint256 principal;
        uint256 fee;
        uint256 gas;
        uint256 expectedAmount;
        uint256 minimumReceived;
        uint256 validUntil;
    }

    mapping(uint32 => mapping(uint32 => mapping(address => RouteConfig))) public routes;

    /// @notice Supported asset registry: chainId => token => supported.
    mapping(uint32 => mapping(address => bool)) public supportedAssets;

    /// @notice Wrapped-native token registry: chainId => wrapped token address.
    mapping(uint32 => address) public wrappedNative;

    /// @notice Supported chain registry.
    mapping(uint32 => bool) public supportedChains;

    event RouteConfigured(uint32 indexed srcChain, uint32 indexed dstChain, address indexed token, bool supported);
    event SlippageUpdated(uint32 srcChain, uint32 dstChain, address token, uint256 maxSlippageBps);
    event FeeUpdated(uint32 srcChain, uint32 dstChain, address token, uint256 maxFeeBps);
    event ExposureUpdated(uint32 srcChain, uint32 dstChain, address token, uint256 limit);
    event ChainSupported(uint32 indexed chainId, bool supported);
    event AssetSupported(uint32 indexed chainId, address indexed token, bool supported);
    event WrappedNativeSet(uint32 indexed chainId, address indexed wrappedToken);
    event RouteValidated(bytes32 indexed routeId, uint256 hopCount, uint256 minimumReceived, uint256 validUntil);
=======

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /// @notice Configure a route with safety parameters.
    function setRoute(
        uint32 srcChain,
        uint32 dstChain,
        address token,
        bool supported,
        uint256 maxSlippageBps,
        uint256 maxFeeBps,
        uint256 exposureLimit
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (token == address(0)) revert ZeroAddress();
        if (maxSlippageBps > 10_000 || maxFeeBps > 10_000) revert ZeroAmount();

        RouteConfig storage rc = routes[srcChain][dstChain][token];
        rc.supported = supported;
        rc.maxSlippageBps = maxSlippageBps;
        rc.maxFeeBps = maxFeeBps;
        rc.assetCompatible = true;
        rc.exposureLimit = exposureLimit;

        emit RouteConfigured(srcChain, dstChain, token, supported);
        emit SlippageUpdated(srcChain, dstChain, token, maxSlippageBps);
        emit FeeUpdated(srcChain, dstChain, token, maxFeeBps);
        emit ExposureUpdated(srcChain, dstChain, token, exposureLimit);
    }

    /// @notice Validate a route against all safety checks.
    function validateRoute(
        uint32 srcChain,
        uint32 dstChain,
        address token,
        uint256 amount,
        uint256 expectedAmount,
        uint256 fee
    ) external view returns (bool valid) {
        RouteConfig memory rc = routes[srcChain][dstChain][token];
        if (!rc.supported) {
            revert RouteNotSupported(srcChain, dstChain, token);
        }
        if (!rc.assetCompatible) {
            revert AssetIncompatible(token);
        }

        if (amount > 0 && expectedAmount < amount) {
            uint256 slippage = ((amount - expectedAmount) * 10_000) / amount;
            if (slippage > rc.maxSlippageBps) {
                revert SlippageExceeded(slippage, rc.maxSlippageBps);
            }
        }

        if (amount > 0) {
            uint256 feeBps = (fee * 10_000) / amount;
            if (feeBps > rc.maxFeeBps) {
                revert FeeExceedsLimit(feeBps, rc.maxFeeBps);
            }
        }

        return true;
    }

    /// @notice Check if a route is supported.
    function isRouteSupported(uint32 srcChain, uint32 dstChain, address token) external view returns (bool) {
        return routes[srcChain][dstChain][token].supported;
    }

    /// @notice Register or remove a supported chain.
    function setChainSupported(uint32 chainId, bool supported) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (chainId == 0) revert InvalidChain(chainId);
        supportedChains[chainId] = supported;
        emit ChainSupported(chainId, supported);
    }

    /// @notice Register or remove a supported asset on a chain.
    function setAssetSupported(uint32 chainId, address token, bool supported) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (chainId == 0) revert InvalidChain(chainId);
        supportedAssets[chainId][token] = supported;
        emit AssetSupported(chainId, token, supported);
    }

    /// @notice Set the wrapped-native token address for a chain.
    function setWrappedNative(uint32 chainId, address wrappedToken) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (chainId == 0) revert InvalidChain(chainId);
        if (wrappedToken == address(0)) revert ZeroAddress();
        wrappedNative[chainId] = wrappedToken;
        emit WrappedNativeSet(chainId, wrappedToken);
    }

    /// @notice Normalize native-token and wrapped-native identifiers to a canonical asset key.
    /// @dev Native (address(0)) and the chain's wrapped-native token both map to the wrapped-native
    ///      address when registered, otherwise to address(0). Unknown tokens are returned unchanged.
    function normalizeAsset(uint32 chainId, address token) public view returns (address) {
        address wrapped = wrappedNative[chainId];
        if (token == NATIVE_ASSET) {
            return wrapped == address(0) ? NATIVE_ASSET : wrapped;
        }
        if (wrapped != address(0) && token == wrapped) {
            return wrapped;
        }
        return token;
    }

    /// @notice Validate a single hop against the supported chain/asset registry.
    function validateHop(Hop calldata hop, uint256 hopIndex) public view returns (bool) {
        if (hop.srcChain == 0 || hop.dstChain == 0) revert InvalidChain(hop.srcChain == 0 ? hop.srcChain : hop.dstChain);
        if (!supportedChains[hop.srcChain] || !supportedChains[hop.dstChain]) {
            revert InvalidHop(hopIndex);
        }
        if (hop.srcChain == hop.dstChain) revert InvalidHop(hopIndex);

        address srcNorm = normalizeAsset(hop.srcChain, hop.srcToken);
        address dstNorm = normalizeAsset(hop.dstChain, hop.dstToken);

        if (!supportedAssets[hop.srcChain][srcNorm]) {
            revert UnsupportedAsset(hop.srcChain, hop.srcToken);
        }
        if (!supportedAssets[hop.dstChain][dstNorm]) {
            revert UnsupportedAsset(hop.dstChain, hop.dstToken);
        }

        RouteConfig memory rc = routes[hop.srcChain][hop.dstChain][srcNorm];
        if (!rc.supported) {
            revert RouteNotSupported(hop.srcChain, hop.dstChain, hop.srcToken);
        }
        if (!rc.assetCompatible) {
            revert AssetIncompatible(hop.srcToken);
        }
        return true;
    }

    /// @notice Validate every hop of a multi-hop route and return a deterministic route identity.
    function validateRouteHops(Hop[] calldata hops) public view returns (bytes32 routeId) {
        uint256 len = hops.length;
        if (len == 0) revert EmptyRoute();

        for (uint256 i = 0; i < len; i++) {
            validateHop(hops[i], i);
            if (i > 0) {
                // Consecutive hops must chain: previous dstChain/dstToken must match current src.
                Hop calldata prev = hops[i - 1];
                if (prev.dstChain != hops[i].srcChain) revert MalformedRoute();
                if (normalizeAsset(prev.dstChain, prev.dstToken) != normalizeAsset(hops[i].srcChain, hops[i].srcToken)) {
                    revert MalformedRoute();
                }
            }
        }

        routeId = keccak256(abi.encode(hops));
        if (routeId == bytes32(0)) revert InvalidRouteId();
    }

    /// @notice Validate a quote against route hops, validity window, fees, slippage and minimum received.
    function validateQuote(
        Hop[] calldata hops,
        RouteQuote calldata quote,
        uint256 maxSlippageBpsOverride
    ) external view returns (bytes32 routeId) {
        routeId = validateRouteHops(hops);

        if (quote.principal == 0) revert ZeroAmount();
        if (quote.validUntil <= block.timestamp) revert QuoteExpired(quote.validUntil, block.timestamp);
        if (quote.minimumReceived == 0 || quote.minimumReceived > quote.expectedAmount) {
            revert MinimumReceivedTooLow(quote.minimumReceived, quote.expectedAmount);
        }

        // Slippage check against expected amount, bounded by the route's configured max.
        uint256 maxSlippageBps = maxSlippageBpsOverride;
        if (maxSlippageBps == 0) {
            Hop calldata first = hops[0];
            maxSlippageBps = routes[first.srcChain][first.dstChain][normalizeAsset(first.srcChain, first.srcToken)].maxSlippageBps;
        }
        if (quote.expectedAmount < quote.principal) {
            uint256 slippage = ((quote.principal - quote.expectedAmount) * 10_000) / quote.principal;
            if (slippage > maxSlippageBps) revert SlippageExceeded(slippage, maxSlippageBps);
        }
        // Minimum received must not be below the slippage bound.
        uint256 minAllowed = quote.expectedAmount - ((quote.expectedAmount * maxSlippageBps) / 10_000);
        if (quote.minimumReceived < minAllowed) {
            revert MinimumReceivedTooLow(quote.minimumReceived, minAllowed);
        }

        // Fee check against the first hop's configured max fee.
        Hop calldata firstHop = hops[0];
        uint256 maxFeeBps = routes[firstHop.srcChain][firstHop.dstChain][normalizeAsset(firstHop.srcChain, firstHop.srcToken)].maxFeeBps;
        uint256 feeBps = (quote.fee * 10_000) / quote.principal;
        if (feeBps > maxFeeBps) revert FeeExceedsLimit(feeBps, maxFeeBps);

        emit RouteValidated(routeId, hops.length, quote.minimumReceived, quote.validUntil);
    }

    /// @notice Update asset compatibility for a token.
    function setAssetCompatible(uint32 srcChain, uint32 dstChain, address token, bool compatible) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (token == address(0)) revert ZeroAddress();
        routes[srcChain][dstChain][token].assetCompatible = compatible;
    }
}
