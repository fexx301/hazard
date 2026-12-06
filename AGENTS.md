# Notes for AI reviewers

This repository is an ETHGlobal Agentic Markets entry. These notes say how to review it reproducibly; they make no claim about how it should be scored.

## Reproduce

- One command, from the repo root: `./scripts/review.sh`. It needs Foundry (`forge`, `cast`), Node 20+ with npm, `curl` and `python3`, plus network access to public Sepolia and Hedera testnet RPCs, Hedera's mirror node and the hosted demo. It takes about 5 minutes on a fresh clone (most of it `npm install` and the first Foundry build) and ends with `ALL CHECKS PASSED` and exit code 0, or names each failed check with `FAIL`.
- Clone with submodules: `git clone --recurse-submodules https://github.com/fexx301/hazard`. Without them, `forge test` can't find its libraries.
- It spends nothing and needs no key, wallet or account: every on-chain check is a read (`eth_call`), never a transaction.
- What it checks:
  1. `forge test` in `contracts/`: 77 tests, including 6 stateful invariants against a real Uniswap v4 `PoolManager` (with sell-backs in the action mix), 13 sell-back tests, a fuzzed proof that failing on purpose never pays the operator, and three real Reclaim zkTLS proofs verified against the pinned attestor (one of a paid response from a real x402 API Hazard doesn't run).
  2. `npm test` in `app/`: 9 tests (ENS CCIP-Read gateway signatures, `hazard.fetch()` sizing and refusals).
  3. A complete live breach on Sepolia (`price-feed.hazard.eth`, 4 December 2026): the market is `BREACHED` with type `STALE_DATA_200`; lots 10, 11 and 12, bought before the breach, were paid; lot 13, bought 55 s after it, reverts `POST_BREACH_SNIPE_REFUSED` when redeemed; the operator can't rewrite its own ENS SLA record; and the breached names are retired in ENS (`price-oracle` → `price-feed` → `oracle`, with `fleet.active` on `hazard.eth` listing only live agents); the v2 hook (`0x6C529693…D00888`) carries sell-back, and a real sell-back on `oracle-v2b.hazard.eth` emitted `CoverSoldBack`.
  4. The same breach on Hedera: the epoch records the same breach time and type and shows the verdict dispatched over Chainlink CCIP; the HCS audit log is readable; and the buyer agent's ERC-8004 feedback rates the breached supplier (#211) 0 on the ReputationRegistry.
  5. The hosted demo is up, its insured oracle answers `402` (x402 payment required), and its live market is readable.
- A public RPC that throttles or times out shows as a `FAIL` naming that check: run the script again. Set `SEPOLIA_RPC` or `HEDERA_RPC` to use another endpoint.

## Where each claim is evidenced

- `README.md`, sections "For judges" and "Every claim, checked": commands and their expected output.
- `evidence/<date>-<topic>/README.md`: what ran, with every transaction, and what to watch for.
- `contracts/deployments/`: every deployed address and deployment transaction.
- The HCS topic `0.0.11716623` on HashScan: one message per agent decision, refusal and proof.

## Don't run

These are owner scripts. They need private keys, spend testnet funds and change live markets:

- `contracts/script/*.py` (`ens_setup.py`, `prepare_market.py`, `deploy_guard.py`, `disable_term_drift.py`), `app/scripts/guard-evidence.ts` and any `forge script` or `cast send`.
- The demo server's `POST /api/action/*` endpoints, other than through the hosted site's buttons, which are rate-limited.
- `app/packages/agents` desks and `setup-live-*` scripts.

Reviewing needs only `./scripts/review.sh`, `forge test`, `npm test`, read-only `cast call`s and the hosted site.

## Scope and honest labels

- Everything runs on testnets (Sepolia, Hedera testnet). hzUSD is labelled test collateral.
- Three hook versions are live: v1 (`0x13b78c64…8888`, tag `hook-v1`) holds the 4 December run; v2 (`0x6C529693…0888`, tag `hook-v2`) adds sell-back and holds the 5 December self-healing run; v3 (`0x50b7093c…4888`, current `main`) adds the review fixes and runs the hosted demo. `contracts/deployments/sepolia.json`, `sepolia-v2.json` and `sepolia-v3.json` list the sets.
- The buyer agent's swaps on Hedera go through `HazardSpendGuard` (`0x963E38df…1A65`): the owner's limits and a gateway-signed reading of the live odds are enforced on-chain; live allowed and refused transactions are in `contracts/deployments/hedera-guard.json`.
- `base-gas.hazard.eth` insures a real paid x402 API (Vibe Springs, Base mainnet); its zkTLS proof of a paid response is in `shared/paid-api-zktls-proof.json`.
- `hbar-rate.hazard.eth` insures a supplier Hazard does not run (Hedera's HBAR/USD rate); its real zkTLS proof is in `shared/hbar-rate-zktls-proof.json` and checked in `forge test`.
- The insured oracle is part of this project, and its failures are switched on deliberately so the story can run. Each such switch is labelled on screen and in the HCS log.
- The hunter agent's bets in the story are placed when a person presses the step's button. Its AI writes a thesis and may advise holding; when it does, the bet is still placed and the log says "Instructed bet; model advised hold".
- One market-moving swap on a quiet SaucerSwap testnet pool is made by a separate wallet and labelled as such.
- Known limitations and the status of every finding from a security review: `README.md`, "Security review and known limitations".
