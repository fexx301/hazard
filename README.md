# Hazard

A live credit default swap market for autonomous AI agents: it prices whether an agent can trust the paid services it acts on, sizes real Hedera trades from that price, and pays fixed cover only on cryptographically proven failures.

Built for ETHGlobal Agentic Markets (Classic track). All code in this repository was written after hacking began on 2026-12-03 17:00 UTC.

## Layout

- `contracts/` — Foundry: `HazardHook` (Uniswap v4, Sepolia), `HazardBreachVerifier`, `HazardEpochController` (Hedera HIP-1215 + Chainlink CCIP), ENS resolver
- `app/` — `hazard.fetch()`, MCP tool, agent desks, Risk Terminal
- `shared/` — frozen interfaces shared by both: deployments, HCS schema, ENS record keys

**Live demo:** https://hazard-cds.fly.dev (Sepolia + Hedera testnet). Contracts, deployments and the full story have run live end to end; see the sections below.

## Uniswap v4: where Hazard uses v4

Every credit-default-swap purchase is a real swap through the Uniswap v4 `PoolManager` on Sepolia, priced and filled by a custom-curve hook. The pool holds **no AMM liquidity**: the hook prices cover on Hazard's bounded cubic credit-spread curve and settles the trade itself through `beforeSwapReturnDelta`.

- **Hook (Sepolia):** [`HazardHook`](https://sepolia.etherscan.io/address/0x13b78c64dEa00389A698d2b07967AdF76A2E8888) `0x13b78c64dEa00389A698d2b07967AdF76A2E8888`. Its CREATE2-mined address ends in `…8888`, which sets the flags `beforeAddLiquidity | beforeSwap | beforeSwapReturnDelta`.
- **Pool:** hzUSD (labelled test collateral) / BREACH, pool id `0x42b17998fb15abdee17cc768014e82f82b3abb3b030c6ef6cffd4fb31c10e7ca`, on the canonical Sepolia `PoolManager` `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`.

| What | Where |
|---|---|
| Hook contract implementing `IHooks` | [`HazardHook.sol` L30](contracts/src/sepolia/HazardHook.sol#L30) |
| Hook permissions (`beforeSwap`, `beforeSwapReturnDelta`, `beforeAddLiquidity`) | [`HazardHook.sol` L156-L160](contracts/src/sepolia/HazardHook.sol#L156-L160) |
| Pool initialisation on the `PoolManager` | [`HazardHook.sol` L164-L171](contracts/src/sepolia/HazardHook.sol#L164-L171) |
| **`beforeSwap`: custom-curve pricing, cap, WATCH gate, premium split, lot record, return delta** | [`HazardHook.sol` L289-L326](contracts/src/sepolia/HazardHook.sol#L289-L326) |
| Only the Hazard router may swap (every BREACH unit has a timestamped lot) | [`HazardHook.sol` L295](contracts/src/sepolia/HazardHook.sol#L295) |
| Hook takes the premium and mints/settles BREACH via flash accounting | [`HazardHook.sol` L318-L322](contracts/src/sepolia/HazardHook.sol#L318-L322) |
| `toBeforeSwapDelta(-shares, +cost)`: exact-output fill, AMM bypassed | [`HazardHook.sol` L325](contracts/src/sepolia/HazardHook.sol#L325) |
| Native v4 liquidity disabled (underwriting is first-loss/senior, in hook storage) | [`HazardHook.sol` L473-L480](contracts/src/sepolia/HazardHook.sol#L473-L480) |
| Router: `unlock` → `sync`/`settle` premium → `swap` → `take` BREACH | [`HazardCoverRouter.sol` L37-L62](contracts/src/sepolia/HazardCoverRouter.sol#L37-L62) |
| Buy entry point (`buyBreachCover`) | [`HazardHook.sol` L280](contracts/src/sepolia/HazardHook.sol#L280) |
| Live quote: marginal spread, effective rate, post-trade spread | [`HazardHook.sol` L241-L256](contracts/src/sepolia/HazardHook.sol#L241-L256) |
| Closed-form curve `Cost(q0→q1) = p0·Δq + (1−p0)(q1³−q0³)/(3Q²)` | [`HazardCurve.sol` L20-L27](contracts/src/sepolia/HazardCurve.sol#L20-L27) |
| Anti-snipe redemption (`acquiredTs < breach time`) | [`HazardHook.sol` L404-L417](contracts/src/sepolia/HazardHook.sol#L404-L417) |
| First-loss waterfall on CCIP breach verdict | [`HazardHook.sol` L362-L402](contracts/src/sepolia/HazardHook.sol#L362-L402) |
| LP exit blocked during WATCH / while backing open cover | [`HazardHook.sol` L219-L237](contracts/src/sepolia/HazardHook.sol#L219-L237) |

Live evidence: a $500 cover purchase through the v4 pool on Sepolia priced at **$9.968** (marginal 180 bps → effective 199 bps → post-trade 238 bps), exactly the spec's closed form. Tests (`forge test` in `contracts/`): 38 tests, including a handler-driven invariant suite against a real v4 `PoolManager` (collateral conservation, open interest ≤ cap ≤ bond + liquidity, reserve covers every unredeemed lot, no post-breach lot paid) and fuzzed proofs that self-sabotage is strictly negative-EV.

## Use Hazard from your own agent (MCP)

Hazard ships an MCP server, so Claude Desktop, Claude Code or any MCP client can check a supplier's live risk before acting on it.

```bash
git clone https://github.com/fexx301/hazard && cd hazard/app && npm install
```

Add it to your MCP client's config, using the absolute path to your clone:

```json
{
  "mcpServers": {
    "hazard": {
      "command": "npx",
      "args": ["-y", "tsx", "/absolute/path/to/hazard/app/packages/mcp/src/server.ts"]
    }
  }
}
```

Tools:

- **`hazard_get_risk_quote`** needs no keys and spends nothing. Ask for an agent such as `price-oracle.hazard.eth` and it returns the live odds of failure from the v4 hook, how much an agent may trade at those odds, and what $500 of cover costs right now.
- **`hazard_paid_fetch`** makes an insured paid call: it reads the odds through ENS, buys cover on the hook, pays for the API over x402 on Hedera, proves the response with zkTLS, and logs the decision to Hedera Consensus Service. It needs your own testnet account: set `HAZARD_BUYER_ACCOUNT_ID` (Hedera, e.g. `0.0.12345`) and `HAZARD_BUYER_PRIVATE_KEY` (ECDSA, the same key holds Sepolia ETH for gas and Circle test USDC `0.0.429274` on Hedera) in the server's `env`.
