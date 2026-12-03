// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";

/// @notice The only swapper HazardHook accepts. It exists because v4 skips hook callbacks when the hook itself
///         is the swap sender. Holds nothing between calls.
contract HazardCoverRouter is IUnlockCallback {
    using SafeERC20 for IERC20;

    IPoolManager public immutable poolManager;
    address public immutable hook;

    error OnlyHook();
    error OnlyPoolManager();

    constructor(IPoolManager poolManager_) {
        poolManager = poolManager_;
        hook = msg.sender;
    }

    /// @dev The hook has already moved `cost` collateral to this router.
    function route(PoolKey calldata key, address collateral, address breach, bytes32 agentId, address buyer, uint256 shares, uint256 cost)
        external
    {
        if (msg.sender != hook) revert OnlyHook();
        poolManager.unlock(abi.encode(key, collateral, breach, agentId, buyer, shares, cost));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        (PoolKey memory key, address collateral, address breach, bytes32 agentId, address buyer, uint256 shares, uint256 cost) =
            abi.decode(data, (PoolKey, address, address, bytes32, address, uint256, uint256));

        // premium in first, so the hook can take it inside beforeSwap
        poolManager.sync(Currency.wrap(collateral));
        IERC20(collateral).safeTransfer(address(poolManager), cost);
        poolManager.settle();

        // exact-output hzUSD -> BREACH; HazardHook prices and fills it in beforeSwap via return delta
        bool zeroForOne = Currency.unwrap(key.currency0) == collateral;
        poolManager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: int256(shares),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            abi.encode(agentId, buyer, cost)
        );

        // BREACH units go to hook custody; the buyer's claim is the timestamped lot the hook recorded
        poolManager.take(Currency.wrap(breach), hook, shares);
        return "";
    }
}
