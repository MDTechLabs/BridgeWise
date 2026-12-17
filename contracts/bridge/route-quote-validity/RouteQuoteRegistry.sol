// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IRouteExecutor {
    function execute(address token, address to, uint256 amount) external;
}

/// @title RouteQuoteRegistry
/// @notice Bounded-lifetime bridge quotes with execution-time revalidation.
/// @dev A quote is only executable:
///      - before `validUntil` (and the window is capped at MAX_QUOTE_WINDOW),
///      - on the configured destination chain and against this contract,
///      - while its provider and both assets remain supported,
///      - when the observed output clears the quoted minimum.
///      Quotes are single-use; the consumed flag is written before the external
///      executor call, so a reverted execution unwinds atomically and the quote
///      remains retryable (no silent partial fill). No fallback route is ever
///      selected on provider failure.
contract RouteQuoteRegistry {
    error ZeroAddress();
    error NotAdmin();
    error NotProvider();
    error InvalidWindow(uint256 issuedAt, uint256 validUntil);
    error WindowTooLong(uint256 maximum, uint256 actual);
    error InvalidAmounts(uint256 amountIn, uint256 amountOut);
    error UnsupportedChain(uint256 chainId);
    error UnsupportedToken(address token);
    error UnknownQuote(uint256 quoteId);
    error QuoteAlreadyConsumed(uint256 quoteId);
    error QuoteCancelled(uint256 quoteId);
    error StaleQuote(uint256 validUntil, uint256 nowTimestamp);
    error WrongChain(uint256 expected, uint256 actual);
    error ProviderNotSupported(address provider);
    error SlippageExceeded(uint256 minimum, uint256 observed);
    error InvalidNonce(uint256 nonce);

    uint256 public constant MAX_QUOTE_WINDOW = 5 minutes;

    struct Quote {
        uint256 quoteId;
        address provider;
        uint256 sourceChainId;
        uint256 destChainId;
        address sourceToken;
        address destToken;
        uint256 amountIn;
        uint256 amountOut;
        uint256 feeAmount;
        uint256 minAmountOut;
        uint256 issuedAt;
        uint256 validUntil;
        uint256 nonce;
        bool consumed;
        bool cancelled;
    }

    address public immutable admin;
    uint256 public immutable destinationChainId;
    address public immutable destinationContract;
    IRouteExecutor public immutable executor;

    mapping(address => bool) public isProvider;
    mapping(uint256 => bool) public supportedChain;
    mapping(address => bool) public supportedToken;
    mapping(uint256 => bool) public usedNonce;
    mapping(uint256 => Quote) private _quotes;

    event ProviderSet(address indexed provider, bool allowed);
    event ChainSupportUpdated(uint256 indexed chainId, bool supported);
    event TokenSupportUpdated(address indexed token, bool supported);
    event QuoteSubmitted(
        uint256 indexed quoteId,
        address indexed provider,
        bytes32 indexed routeId,
        uint256 amountIn,
        uint256 amountOut,
        uint256 feeAmount,
        uint256 minAmountOut,
        uint256 validUntil
    );
    event QuoteCancelledEvent(uint256 indexed quoteId, address indexed provider);
    event QuoteExecuted(
        uint256 indexed quoteId,
        address indexed provider,
        uint256 amountIn,
        uint256 feeAmount,
        uint256 netAmountOut,
        uint256 minAmountOut,
        uint256 observedAmountOut
    );

    constructor(
        address admin_,
        uint256 destinationChainId_,
        address executor_
    ) {
        if (admin_ == address(0) || executor_ == address(0)) revert ZeroAddress();
        admin = admin_;
        destinationChainId = destinationChainId_;
        destinationContract = address(this);
        executor = IRouteExecutor(executor_);
    }

    function setProvider(address provider, bool allowed) external {
        if (msg.sender != admin) revert NotAdmin();
        if (provider == address(0)) revert ZeroAddress();
        isProvider[provider] = allowed;
        emit ProviderSet(provider, allowed);
    }

    function setChainSupported(uint256 chainId, bool supported) external {
        if (msg.sender != admin) revert NotAdmin();
        supportedChain[chainId] = supported;
        emit ChainSupportUpdated(chainId, supported);
    }

    function setTokenSupported(address token, bool supported) external {
        if (msg.sender != admin) revert NotAdmin();
        if (token == address(0)) revert ZeroAddress();
        supportedToken[token] = supported;
        emit TokenSupportUpdated(token, supported);
    }

    function routeId(Quote memory quote) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    quote.provider,
                    quote.sourceChainId,
                    quote.destChainId,
                    quote.sourceToken,
                    quote.destToken,
                    quote.amountIn,
                    quote.amountOut,
                    quote.feeAmount,
                    quote.minAmountOut,
                    quote.nonce
                )
            );
    }

    function submitQuote(
        uint256 sourceChainId,
        address sourceToken,
        address destToken,
        uint256 amountIn,
        uint256 amountOut,
        uint256 feeAmount,
        uint256 minAmountOut,
        uint256 issuedAt,
        uint256 validUntil,
        uint256 nonce
    ) external returns (uint256 quoteId) {
        if (!isProvider[msg.sender]) revert NotProvider();
        if (!supportedChain[sourceChainId] || !supportedChain[destinationChainId])
            revert UnsupportedChain(
                supportedChain[sourceChainId] ? destinationChainId : sourceChainId
            );
        if (!supportedToken[sourceToken] || !supportedToken[destToken])
            revert UnsupportedToken(
                supportedToken[sourceToken] ? destToken : sourceToken
            );
        if (
            amountIn == 0 ||
            amountOut == 0 ||
            feeAmount >= amountOut ||
            minAmountOut == 0 ||
            minAmountOut > amountOut - feeAmount
        ) revert InvalidAmounts(amountIn, amountOut);
        if (issuedAt > block.timestamp || validUntil <= issuedAt)
            revert InvalidWindow(issuedAt, validUntil);
        uint256 window = validUntil - issuedAt;
        if (window > MAX_QUOTE_WINDOW)
            revert WindowTooLong(MAX_QUOTE_WINDOW, window);
        if (usedNonce[nonce]) revert InvalidNonce(nonce);
        usedNonce[nonce] = true;

        Quote memory quote = Quote({
            quoteId: 0,
            provider: msg.sender,
            sourceChainId: sourceChainId,
            destChainId: destinationChainId,
            sourceToken: sourceToken,
            destToken: destToken,
            amountIn: amountIn,
            amountOut: amountOut,
            feeAmount: feeAmount,
            minAmountOut: minAmountOut,
            issuedAt: issuedAt,
            validUntil: validUntil,
            nonce: nonce,
            consumed: false,
            cancelled: false
        });
        bytes32 rid = routeId(quote);
        quoteId = uint256(rid);
        quote.quoteId = quoteId;
        _quotes[quoteId] = quote;

        emit QuoteSubmitted(
            quoteId,
            msg.sender,
            rid,
            amountIn,
            amountOut,
            feeAmount,
            minAmountOut,
            validUntil
        );
    }

    function cancelQuote(uint256 quoteId) external {
        Quote storage quote = _quotes[quoteId];
        if (quote.provider == address(0)) revert UnknownQuote(quoteId);
        if (msg.sender != quote.provider && msg.sender != admin) revert NotProvider();
        quote.cancelled = true;
        emit QuoteCancelledEvent(quoteId, quote.provider);
    }

    /// @notice Revalidates the quote against execution-time conditions and
    ///         executes it exactly once.
    function executeQuote(
        uint256 quoteId,
        uint256 observedAmountOut
    ) external returns (uint256 netAmountOut) {
        Quote storage quote = _quotes[quoteId];
        if (quote.provider == address(0)) revert UnknownQuote(quoteId);
        if (quote.cancelled) revert QuoteCancelled(quoteId);
        if (quote.consumed) revert QuoteAlreadyConsumed(quoteId);
        if (block.timestamp > quote.validUntil)
            revert StaleQuote(quote.validUntil, block.timestamp);
        if (quote.destChainId != block.chainid)
            revert WrongChain(block.chainid, quote.destChainId);
        if (destinationChainId != block.chainid)
            revert WrongChain(block.chainid, destinationChainId);
        if (!isProvider[quote.provider])
            revert ProviderNotSupported(quote.provider);
        if (!supportedToken[quote.sourceToken] || !supportedToken[quote.destToken])
            revert UnsupportedToken(
                supportedToken[quote.sourceToken]
                    ? quote.destToken
                    : quote.sourceToken
            );
        if (observedAmountOut < quote.minAmountOut)
            revert SlippageExceeded(quote.minAmountOut, observedAmountOut);

        netAmountOut = quote.amountOut - quote.feeAmount;
        quote.consumed = true;
        executor.execute(quote.destToken, msg.sender, netAmountOut);

        emit QuoteExecuted(
            quoteId,
            quote.provider,
            quote.amountIn,
            quote.feeAmount,
            netAmountOut,
            quote.minAmountOut,
            observedAmountOut
        );
    }

    function getQuote(uint256 quoteId) external view returns (Quote memory) {
        if (_quotes[quoteId].provider == address(0)) revert UnknownQuote(quoteId);
        return _quotes[quoteId];
    }

    /// @notice Displayed estimate split into principal, fee and minimum
    ///         received, so consumers never conflate them.
    function quoteBreakdown(
        uint256 quoteId
    )
        external
        view
        returns (
            uint256 principal,
            uint256 fee,
            uint256 estimatedReceived,
            uint256 minimumReceived
        )
    {
        Quote storage quote = _quotes[quoteId];
        if (quote.provider == address(0)) revert UnknownQuote(quoteId);
        principal = quote.amountIn;
        fee = quote.feeAmount;
        estimatedReceived = quote.amountOut - quote.feeAmount;
        minimumReceived = quote.minAmountOut;
    }
}
