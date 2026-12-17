// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title PackedLiquidityManager
 * @dev Manages liquidity across bridge pools using bit-packed 256-bit words to minimize SLOAD/SSTORE operations.
 */
contract PackedLiquidityManager {
    // Slot layout for Pool (256 bits):
    // [0-111]   : reserve0 (112 bits)
    // [112-223] : reserve1 (112 bits)
    // [224-255] : feeRate (32 bits) (10000 = 100%)
    mapping(uint256 => uint256) public poolData;

    // Slot layout for User Position (256 bits):
    // [0-127]   : liquidityShares (128 bits)
    // [128-255] : feeAccrued (128 bits)
    mapping(uint256 => mapping(address => uint256)) public userPositions;

    // Slot layout for Pool Accounting (256 bits):
    // [0-111]   : reserved0 (112 bits) - reserves backing outstanding transfer obligations
    // [112-223] : reserved1 (112 bits)
    // [224-255] : protocolFeeRate (32 bits) (10000 = 100%)
    mapping(uint256 => uint256) public accountingData;

    // Slot layout for Treasury (256 bits):
    // [0-111]   : treasury0 (112 bits)
    // [112-223] : treasury1 (112 bits)
    // [224-255] : protocolFees (32 bits) - accrued protocol fees (token0 units)
    mapping(uint256 => uint256) public treasuryData;

    // Slot layout for Reservation (256 bits):
    // [0-111]   : amount0 (112 bits)
    // [112-223] : amount1 (112 bits)
    // [224-255] : expiry (32 bits) - unix timestamp after which reservation can be released
    mapping(uint256 => mapping(bytes32 => uint256)) public reservations;

    // Slot layout for Reservation metadata (256 bits):
    // [0-159]   : owner (160 bits)
    // [160-191] : status (32 bits) - 0 = none, 1 = active, 2 = released, 3 = consumed
    // [192-255] : reservedAt (64 bits)
    mapping(uint256 => mapping(bytes32 => uint256)) public reservationMeta;

    address public owner;
    address public treasury;
    bool public paused;

    uint32 public constant MAX_RESERVATION_TTL = 7 days;
    uint32 public constant MIN_RESERVATION_TTL = 60;

    event LiquidityAdded(uint256 indexed poolId, address indexed user, uint112 amount0, uint112 amount1, uint128 shares);
    event LiquidityRemoved(uint256 indexed poolId, address indexed user, uint112 amount0, uint112 amount1, uint128 shares);
    event Swap(uint256 indexed poolId, address indexed user, bool zeroForOne, uint112 amountIn, uint112 amountOut);
    event ReservationCreated(uint256 indexed poolId, bytes32 indexed reservationId, address indexed owner, uint112 amount0, uint112 amount1, uint32 expiry);
    event ReservationReleased(uint256 indexed poolId, bytes32 indexed reservationId, address indexed owner, uint112 amount0, uint112 amount1);
    event ReservationConsumed(uint256 indexed poolId, bytes32 indexed reservationId, address indexed owner, uint112 amount0, uint112 amount1);
    event ProtocolFeeCollected(uint256 indexed poolId, address indexed treasury, uint112 amount0, uint112 amount1);
    event TreasuryUpdated(address indexed previousTreasury, address indexed newTreasury);
    event OwnerUpdated(address indexed previousOwner, address indexed newOwner);
    event Paused(address indexed account);
    event Unpaused(address indexed account);
    event PoolInitialized(uint256 indexed poolId, uint32 feeRate, uint32 protocolFeeRate);

    error InsufficientLiquidity();
    error ReserveOverflow();
    error ShareOverflow();
    error Unauthorized();
    error Paused();
    error InvalidReservation();
    error ReservationNotExpired();
    error ReservationAlreadySettled();
    error InvalidExpiry();
    error InvalidAmount();
    error WithdrawalExceedsAvailable();

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert Paused();
        _;
    }

    constructor() {
        owner = msg.sender;
        treasury = msg.sender;
        emit OwnerUpdated(address(0), msg.sender);
        emit TreasuryUpdated(address(0), msg.sender);
    }

    function setOwner(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert Unauthorized();
        address previous = owner;
        owner = newOwner;
        emit OwnerUpdated(previous, newOwner);
    }

    function setTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert Unauthorized();
        address previous = treasury;
        treasury = newTreasury;
        emit TreasuryUpdated(previous, newTreasury);
    }

    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function initializePool(uint256 poolId, uint32 feeRate) external onlyOwner {
        assembly {
            mstore(0, poolId)
            mstore(32, poolData.slot)
            let slot := keccak256(0, 64)
            let data := shl(224, feeRate)
            sstore(slot, data)
        }
        emit PoolInitialized(poolId, feeRate, 0);
    }

    function initializePoolWithProtocolFee(uint256 poolId, uint32 feeRate, uint32 protocolFeeRate) external onlyOwner {
        if (protocolFeeRate > 10000) revert InvalidAmount();
        assembly {
            mstore(0, poolId)
            mstore(32, poolData.slot)
            let slot := keccak256(0, 64)
            let data := shl(224, feeRate)
            sstore(slot, data)

            mstore(0, poolId)
            mstore(32, accountingData.slot)
            let accSlot := keccak256(0, 64)
            sstore(accSlot, shl(224, protocolFeeRate))
        }
        emit PoolInitialized(poolId, feeRate, protocolFeeRate);
    }

    function _poolSlot(uint256 poolId) internal pure returns (bytes32) {
        return keccak256(abi.encode(poolId, poolData.slot));
    }

    function _accountingSlot(uint256 poolId) internal pure returns (bytes32) {
        return keccak256(abi.encode(poolId, accountingData.slot));
    }

    function _treasurySlot(uint256 poolId) internal pure returns (bytes32) {
        return keccak256(abi.encode(poolId, treasuryData.slot));
    }

    function _reservationSlot(uint256 poolId, bytes32 reservationId) internal pure returns (bytes32) {
        bytes32 inner = keccak256(abi.encode(poolId, reservations.slot));
        return keccak256(abi.encode(reservationId, inner));
    }

    function _reservationMetaSlot(uint256 poolId, bytes32 reservationId) internal pure returns (bytes32) {
        bytes32 inner = keccak256(abi.encode(poolId, reservationMeta.slot));
        return keccak256(abi.encode(reservationId, inner));
    }

    function _userSlot(uint256 poolId, address user) internal pure returns (bytes32) {
        bytes32 inner = keccak256(abi.encode(poolId, userPositions.slot));
        return keccak256(abi.encode(user, inner));
    }

    function getReserved(uint256 poolId) public view returns (uint112 reserved0, uint112 reserved1) {
        uint256 acc = accountingData[poolId];
        reserved0 = uint112(acc & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        reserved1 = uint112((acc >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
    }

    function getAvailable(uint256 poolId) public view returns (uint112 available0, uint112 available1) {
        uint256 pData = poolData[poolId];
        uint112 reserve0 = uint112(pData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserve1 = uint112((pData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        (uint112 reserved0, uint112 reserved1) = getReserved(poolId);
        available0 = reserve0 > reserved0 ? reserve0 - reserved0 : 0;
        available1 = reserve1 > reserved1 ? reserve1 - reserved1 : 0;
    }

    function getReservation(uint256 poolId, bytes32 reservationId)
        external
        view
        returns (uint112 amount0, uint112 amount1, uint32 expiry, address reservationOwner, uint32 status)
    {
        uint256 rData = reservations[poolId][reservationId];
        amount0 = uint112(rData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        amount1 = uint112((rData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        expiry = uint32(rData >> 224);

        uint256 meta = reservationMeta[poolId][reservationId];
        reservationOwner = address(uint160(meta & ((1 << 160) - 1)));
        status = uint32((meta >> 160) & 0xFFFFFFFF);
    }

    function createReservation(
        uint256 poolId,
        bytes32 reservationId,
        uint112 amount0,
        uint112 amount1,
        uint32 ttl
    ) external whenNotPaused returns (uint32 expiry) {
        if (amount0 == 0 && amount1 == 0) revert InvalidAmount();
        if (ttl < MIN_RESERVATION_TTL || ttl > MAX_RESERVATION_TTL) revert InvalidExpiry();

        uint256 meta = reservationMeta[poolId][reservationId];
        uint32 status = uint32((meta >> 160) & 0xFFFFFFFF);
        if (status != 0) revert ReservationAlreadySettled();

        uint256 pData = poolData[poolId];
        uint112 reserve0 = uint112(pData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserve1 = uint112((pData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        (uint112 reserved0, uint112 reserved1) = getReserved(poolId);

        uint256 newReserved0 = uint256(reserved0) + amount0;
        uint256 newReserved1 = uint256(reserved1) + amount1;
        if (newReserved0 > reserve0 || newReserved1 > reserve1) revert InsufficientLiquidity();
        if (newReserved0 > 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF || newReserved1 > 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF) {
            revert ReserveOverflow();
        }

        expiry = uint32(block.timestamp) + ttl;

        uint256 acc = accountingData[poolId];
        uint32 protocolFeeRate = uint32(acc >> 224);
        uint256 newAcc = uint256(newReserved0) | (uint256(newReserved1) << 112) | (uint256(protocolFeeRate) << 224);
        accountingData[poolId] = newAcc;

        reservations[poolId][reservationId] = uint256(amount0) | (uint256(amount1) << 112) | (uint256(expiry) << 224);
        reservationMeta[poolId][reservationId] =
            uint256(uint160(msg.sender)) | (uint256(1) << 160) | (uint256(block.timestamp) << 192);

        emit ReservationCreated(poolId, reservationId, msg.sender, amount0, amount1, expiry);
    }

    function releaseReservation(uint256 poolId, bytes32 reservationId) external whenNotPaused {
        uint256 meta = reservationMeta[poolId][reservationId];
        uint32 status = uint32((meta >> 160) & 0xFFFFFFFF);
        address reservationOwner = address(uint160(meta & ((1 << 160) - 1)));

        if (status == 0) revert InvalidReservation();
        if (status != 1) revert ReservationAlreadySettled();
        if (msg.sender != reservationOwner && msg.sender != owner) revert Unauthorized();

        uint256 rData = reservations[poolId][reservationId];
        uint32 expiry = uint32(rData >> 224);
        if (block.timestamp < expiry) revert ReservationNotExpired();

        uint112 amount0 = uint112(rData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 amount1 = uint112((rData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);

        uint256 acc = accountingData[poolId];
        uint112 reserved0 = uint112(acc & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserved1 = uint112((acc >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint32 protocolFeeRate = uint32(acc >> 224);

        uint112 newReserved0 = reserved0 - amount0;
        uint112 newReserved1 = reserved1 - amount1;
        accountingData[poolId] =
            uint256(newReserved0) | (uint256(newReserved1) << 112) | (uint256(protocolFeeRate) << 224);

        reservationMeta[poolId][reservationId] =
            uint256(uint160(reservationOwner)) | (uint256(2) << 160) | (uint256(meta >> 192) << 192);

        emit ReservationReleased(poolId, reservationId, reservationOwner, amount0, amount1);
    }

    function consumeReservation(uint256 poolId, bytes32 reservationId) external whenNotPaused {
        uint256 meta = reservationMeta[poolId][reservationId];
        uint32 status = uint32((meta >> 160) & 0xFFFFFFFF);
        address reservationOwner = address(uint160(meta & ((1 << 160) - 1)));

        if (status == 0) revert InvalidReservation();
        if (status != 1) revert ReservationAlreadySettled();
        if (msg.sender != reservationOwner && msg.sender != owner) revert Unauthorized();

        uint256 rData = reservations[poolId][reservationId];
        uint32 expiry = uint32(rData >> 224);
        if (block.timestamp > expiry) revert ReservationNotExpired();

        uint112 amount0 = uint112(rData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 amount1 = uint112((rData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);

        uint256 acc = accountingData[poolId];
        uint112 reserved0 = uint112(acc & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserved1 = uint112((acc >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint32 protocolFeeRate = uint32(acc >> 224);

        uint112 newReserved0 = reserved0 - amount0;
        uint112 newReserved1 = reserved1 - amount1;
        accountingData[poolId] =
            uint256(newReserved0) | (uint256(newReserved1) << 112) | (uint256(protocolFeeRate) << 224);

        reservationMeta[poolId][reservationId] =
            uint256(uint160(reservationOwner)) | (uint256(3) << 160) | (uint256(meta >> 192) << 192);

        emit ReservationConsumed(poolId, reservationId, reservationOwner, amount0, amount1);
    }

    function collectProtocolFees(uint256 poolId, uint112 amount0, uint112 amount1) external onlyOwner whenNotPaused {
        uint256 tData = treasuryData[poolId];
        uint112 treasury0 = uint112(tData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 treasury1 = uint112((tData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint32 protocolFees = uint32(tData >> 224);

        if (amount0 > protocolFees) revert InvalidAmount();

        uint256 pData = poolData[poolId];
        uint112 reserve0 = uint112(pData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserve1 = uint112((pData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint32 feeRate = uint32(pData >> 224);
        (uint112 reserved0, uint112 reserved1) = getReserved(poolId);

        uint256 available0 = reserve0 > reserved0 ? uint256(reserve0 - reserved0) : 0;
        uint256 available1 = reserve1 > reserved1 ? uint256(reserve1 - reserved1) : 0;
        if (amount0 > available0 || amount1 > available1) revert InsufficientLiquidity();

        uint256 newReserve0 = uint256(reserve0) - amount0;
        uint256 newReserve1 = uint256(reserve1) - amount1;
        poolData[poolId] = newReserve0 | (newReserve1 << 112) | (uint256(feeRate) << 224);

        uint256 newTreasury0 = uint256(treasury0) + amount0;
        uint256 newTreasury1 = uint256(treasury1) + amount1;
        if (newTreasury0 > 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF || newTreasury1 > 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF) {
            revert ReserveOverflow();
        }
        treasuryData[poolId] =
            newTreasury0 | (newTreasury1 << 112) | (uint256(protocolFees - amount0) << 224);

        emit ProtocolFeeCollected(poolId, treasury, amount0, amount1);
    }

    function addLiquidity(
        uint256 poolId,
        uint112 amount0,
        uint112 amount1
    ) external whenNotPaused returns (uint128 shares) {
        address user = msg.sender;
        assembly {
            mstore(0, poolId)
            mstore(32, poolData.slot)
            let poolSlot := keccak256(0, 64)
            let pData := sload(poolSlot)

            let reserve0 := and(pData, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let reserve1 := and(shr(112, pData), 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let feeRate := shr(224, pData)

            let newReserve0 := add(reserve0, amount0)
            let newReserve1 := add(reserve1, amount1)

            if or(
                gt(newReserve0, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF),
                gt(newReserve1, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            ) {
                mstore(0, 0x16b04294) // ReserveOverflow()
                revert(0x1c, 0x04)
            }

            shares := add(amount0, amount1)
            
            let newPData := or(
                newReserve0,
                or(
                    shl(112, newReserve1),
                    shl(224, feeRate)
                )
            )
            sstore(poolSlot, newPData)

            mstore(0, poolId)
            mstore(32, userPositions.slot)
            let innerHash := keccak256(0, 64)
            mstore(0, user)
            mstore(32, innerHash)
            let userSlot := keccak256(0, 64)

            let uData := sload(userSlot)
            
            let userShares := and(uData, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let userFees := shr(128, uData)

            let newUserShares := add(userShares, shares)
            if gt(newUserShares, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF) {
                mstore(0, 0x2287b3fa) // ShareOverflow()
                revert(0x1c, 0x04)
            }

            let newUData := or(
                newUserShares,
                shl(128, userFees)
            )
            sstore(userSlot, newUData)
        }
        emit LiquidityAdded(poolId, user, amount0, amount1, shares);
    }

    function removeLiquidity(
        uint256 poolId,
        uint128 shares
    ) external whenNotPaused returns (uint112 amount0, uint112 amount1) {
        address user = msg.sender;
        assembly {
            mstore(0, poolId)
            mstore(32, poolData.slot)
            let poolSlot := keccak256(0, 64)
            let pData := sload(poolSlot)

            let reserve0 := and(pData, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let reserve1 := and(shr(112, pData), 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let feeRate := shr(224, pData)

            mstore(0, poolId)
            mstore(32, userPositions.slot)
            let innerHash := keccak256(0, 64)
            mstore(0, user)
            mstore(32, innerHash)
            let userSlot := keccak256(0, 64)
            let uData := sload(userSlot)

            let userShares := and(uData, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let userFees := shr(128, uData)

            if gt(shares, userShares) {
                mstore(0, 0xbb55fd27) // InsufficientLiquidity()
                revert(0x1c, 0x04)
            }

            amount0 := div(shares, 2)
            amount1 := div(shares, 2)

            if or(gt(amount0, reserve0), gt(amount1, reserve1)) {
                mstore(0, 0xbb55fd27)
                revert(0x1c, 0x04)
            }

            let newReserve0 := sub(reserve0, amount0)
            let newReserve1 := sub(reserve1, amount1)
            let newUserShares := sub(userShares, shares)

            let newPData := or(
                newReserve0,
                or(
                    shl(112, newReserve1),
                    shl(224, feeRate)
                )
            )
            sstore(poolSlot, newPData)

            let newUData := or(
                newUserShares,
                shl(128, userFees)
            )
            sstore(userSlot, newUData)
        }

        // Enforce that withdrawals cannot consume reserves backing outstanding transfer obligations.
        (uint112 reserved0, uint112 reserved1) = getReserved(poolId);
        uint256 pDataAfter = poolData[poolId];
        uint112 reserve0After = uint112(pDataAfter & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserve1After = uint112((pDataAfter >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        if (reserve0After < reserved0 || reserve1After < reserved1) revert WithdrawalExceedsAvailable();

        emit LiquidityRemoved(poolId, user, amount0, amount1, shares);
    }

    function bridgeSwap(
        uint256 poolId,
        bool zeroForOne,
        uint112 amountIn
    ) external whenNotPaused returns (uint112 amountOut) {
        address user = msg.sender;
        assembly {
            mstore(0, poolId)
            mstore(32, poolData.slot)
            let poolSlot := keccak256(0, 64)
            let pData := sload(poolSlot)

            let reserve0 := and(pData, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let reserve1 := and(shr(112, pData), 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            let feeRate := shr(224, pData)

            let fee := div(mul(amountIn, feeRate), 10000)
            let amountInAfterFee := sub(amountIn, fee)

            amountOut := amountInAfterFee

            let newReserve0 := reserve0
            let newReserve1 := reserve1

            if iszero(zeroForOne) {
                if gt(amountOut, reserve0) {
                    mstore(0, 0xbb55fd27) // InsufficientLiquidity()
                    revert(0x1c, 0x04)
                }
                newReserve1 := add(reserve1, amountIn)
                newReserve0 := sub(reserve0, amountOut)
            }
            if zeroForOne {
                if gt(amountOut, reserve1) {
                    mstore(0, 0xbb55fd27) // InsufficientLiquidity()
                    revert(0x1c, 0x04)
                }
                newReserve0 := add(reserve0, amountIn)
                newReserve1 := sub(reserve1, amountOut)
            }

            if or(
                gt(newReserve0, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF),
                gt(newReserve1, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF)
            ) {
                mstore(0, 0x16b04294) // ReserveOverflow()
                revert(0x1c, 0x04)
            }

            let newPData := or(
                newReserve0,
                or(
                    shl(112, newReserve1),
                    shl(224, feeRate)
                )
            )
            sstore(poolSlot, newPData)
        }

        // Swaps must not consume reserves backing outstanding transfer obligations.
        (uint112 reserved0, uint112 reserved1) = getReserved(poolId);
        uint256 pDataAfter = poolData[poolId];
        uint112 reserve0After = uint112(pDataAfter & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        uint112 reserve1After = uint112((pDataAfter >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
        if (reserve0After < reserved0 || reserve1After < reserved1) revert InsufficientLiquidity();

        // Accrue protocol fee share into the treasury bucket, kept separate from LP claims.
        uint256 acc = accountingData[poolId];
        uint32 protocolFeeRate = uint32(acc >> 224);
        if (protocolFeeRate > 0) {
            uint256 protocolFee = (uint256(amountIn) * protocolFeeRate) / 10000;
            if (protocolFee > 0) {
                uint256 tData = treasuryData[poolId];
                uint112 treasury0 = uint112(tData & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
                uint112 treasury1 = uint112((tData >> 112) & 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF);
                uint32 protocolFees = uint32(tData >> 224);
                uint256 newProtocolFees = uint256(protocolFees) + protocolFee;
                if (newProtocolFees > 0xFFFFFFFF) revert ReserveOverflow();
                treasuryData[poolId] =
                    uint256(treasury0) | (uint256(treasury1) << 112) | (newProtocolFees << 224);
            }
        }

        emit Swap(poolId, user, zeroForOne, amountIn, amountOut);
    }
}
