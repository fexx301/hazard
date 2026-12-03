# Hazard

A live credit default swap market for autonomous AI agents: it prices whether an agent can trust the paid services it acts on, sizes real Hedera trades from that price, and pays fixed cover only on cryptographically proven failures.

Built for ETHGlobal Agentic Markets (Classic track). All code in this repository was written after hacking began on 2026-12-03 17:00 UTC.

## Layout

- `contracts/` — Foundry: `HazardHook` (Uniswap v4, Sepolia), `HazardBreachVerifier`, `HazardEpochController` (Hedera HIP-1215 + Chainlink CCIP), ENS resolver
- `app/` — `hazard.fetch()`, MCP tool, agent desks, Risk Terminal
- `shared/` — frozen interfaces shared by both: deployments, HCS schema, ENS record keys

Status: under construction.
