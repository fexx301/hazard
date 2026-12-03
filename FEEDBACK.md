# Uniswap v4 developer feedback

From building `HazardHook`, a zero-liquidity custom-curve hook (credit default swap market) on Sepolia, during ETHGlobal Agentic Markets, December 2026. Pinned versions: `v4-periphery@c6e4754`, `v4-core` (its submodule), solc 0.8.26.

## What worked well
- **Flash accounting made a zero-liquidity market clean.** `beforeSwapReturnDelta` plus `sync` / `settle` / `take` let the hook price an exact-output trade on its own curve, take the premium and supply the claim token, with the AMM step reduced to zero. No custom vault plumbing was needed.
- **Hook address flags** are a simple, auditable way to see what a hook can do.

## Friction we hit (in the order we hit it)
1. **Self-calls silently skip hooks.** We first routed swaps from the hook itself (hook = unlock caller = swap sender). `Hooks.sol` skips callbacks when `msg.sender == hook`, so `beforeSwap` never ran and the swap failed later with an unrelated `ERC20InsufficientBalance` from `take`. A revert, or at least a prominent note in the custom-curve docs, would have saved an hour. We added a separate router contract.
2. **`BaseHook` is gone from v4-periphery.** Many tutorials still import it from there. A pointer in the periphery README to its new home would help.
3. **Price limit is validated even when the hook consumes the entire amount.** For a custom curve that bypasses the AMM, you must still pass a valid `sqrtPriceLimitX96` (`MIN_SQRT_PRICE + 1` / `MAX_SQRT_PRICE - 1`), and `amountSpecified == 0` reverts. Reasonable rules, but not obvious; one sentence in the return-delta docs would help.
4. **`BeforeSwapDelta` signs for exact-output are easy to get wrong.** A worked exact-output example (specified = output currency, hook delta `-shares`, unspecified `+cost`) next to the exact-input `CustomCurveHook` test would help. The existing exact-input example was the most useful reference we found.
5. **Compiling `PoolManager` outside its repo hits stack-too-deep** unless you reuse v4-core's exact optimizer profile (`via_ir`, `optimizer_runs = 44444444`). We needed Foundry `compilation_restrictions` for `lib/v4-core/src/**`. Worth documenting for anyone testing hooks against a real `PoolManager`.
6. **`HookMiner` lives in `test/shared`,** not an exported path. Also: with CREATE2 deployment `msg.sender` in the hook constructor is the CREATE2 factory, so an `Ownable(msg.sender)` hook ends up owned by the factory. Our dry run caught it; a note in the hook-deployment guide would prevent this.

## Environment note (not a v4 issue)
Sepolia now runs Glamsterdam gas pricing. `forge script`'s locally simulated gas was about 5× too low (our hook's CREATE2 deploy used 43.95M gas on-chain), so deploys had to use the node's `eth_estimateGas`. Hook developers deploying to Sepolia will likely hit this.
