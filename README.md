<p>
  <img src="app/web/public/hazard-logo.svg" alt="Hazard" height="52">
</p>

# Hazard

**Hazard prices the odds that an API an AI agent pays for fails this week, and pays out when it does.**

**[Watch the demo video (3:10)](https://youtu.be/s6bhNewcnJ0)** · **[Live demo](https://hazard-cds.fly.dev)** · **[For judges: re-check everything in one command](#for-judges)** · **[Prize fit, with line links](#prize-fit)**

The video shows the 4 December run (v1) and the 5 December sell-back and self-healing run (v2). Since then, v3 has added a hold and an underwriter share on sell-back, insurance for two suppliers we don't run (a real paid x402 API, `base-gas.hazard.eth`, and Hedera's HBAR/USD rate, `hbar-rate.hazard.eth`), a hosted MCP endpoint, [npm packages](https://www.npmjs.com/package/@fexx301/hazard-mcp), and an on-chain spend guard on Hedera that enforces the buyer's limits and the live odds. `./scripts/review.sh` checks all of it.

Under the hood it is a credit default swap, priced on a Uniswap v4 hook. Before an agent acts on data it bought, it reads the market's odds that the supplier fails this week and sizes its trade from those odds. When a failure is proven cryptographically, everyone who bought cover beforehand is paid, from the operator's own bond first.

**Who uses it:** agents that spend money on paid APIs buy cover to hedge a supplier failing them, underwriters earn the premiums for carrying that risk, and any agent can read the odds for free before it trusts a supplier.

**The whole story ran live, end to end, on `price-feed.hazard.eth` (4 December 2026), and it is the run in the demo video** ([every step and transaction](evidence/2026-12-04-price-feed-run/README.md)):

- **A failure was caught.** The insured price oracle served a 40-minute-old quote. The buyer agent paid for it over x402 and traded on it at reduced size (0.43 HBAR), and a zkTLS proof showed the quote was 2,402 seconds old against a 60-second SLA, verified and recorded on Hedera ([the trade and proof on HashScan](https://hashscan.io/testnet/transaction/0x3bdcc38d716f97eb5fb832497edec69d35da9a43053bca6325d1eeb03e2fc193)).
- **The odds reacted.** A hunter agent bought $2,000 of cover, a bet that the supplier fails, and the odds jumped from 6.46% to 28.92%, and the buyer agent refused its next trade (`SPREAD_EXCEEDS_MAX_BPS`, logged on HCS).
- **It settled with no keeper.** The market froze on a signed attestation ([Sepolia](https://sepolia.etherscan.io/tx/0xe6d1141c53b3be07ed2761b98a4f63f4e390a9c86ef4afb860997a7ca4aa6540)). Hedera's controller sent the verdict over Chainlink CCIP ([CCIP message](https://ccip.chain.link/msg/0x66212edbc482d715b8929786cdac98dbe1950e78d229f1e6656d125a7d2fa8e9)), and three cover lots were paid $1 per $1: [$500](https://sepolia.etherscan.io/tx/0xf69e1f0345af663647ea05e582ce07eaddb40bfd07781028d5cbe9cf7460fc51), [$416](https://sepolia.etherscan.io/tx/0x56233ceb304d413b8771cfde91e47567a5fb1374f0d3f1862d78c90e605a2d53) and [$500](https://sepolia.etherscan.io/tx/0xe0b48652d1bc843452a4313981492bbc31b4ebeeba714a9de3bde2fe0cffbebf).
- **Late cover got nothing.** $2,000 of cover bought 55 seconds after the failure is refused by the live contract (`POST_BREACH_SNIPE_REFUSED`). You can re-run that refusal yourself with one `cast call` ([below](#for-judges)).

| | |
|---|---|
| **Built for** | ETHGlobal Agentic Markets: Hedera (Smartest DeFi Agent), ENS (AI Agents), Uniswap (v4 hook) |
| **Runs on** | Sepolia (Uniswap v4 hook, ENSv2 names) and Hedera testnet (HIP-1215, HCS, x402, ERC-8004, SaucerSwap), joined by Chainlink CCIP |
| **Proofs** | Reclaim zkTLS proofs, verified on-chain on Hedera against a pinned attestor ([a real proof verified](https://hashscan.io/testnet/transaction/0x956572d88fa2760e81ae61454e2e237a99e3cba1890eb10209c105b8c6be30de)) |
| **Tests** | 77 Foundry tests, including stateful invariants against a real v4 `PoolManager` (with sell-backs in the action mix) and three real Reclaim proofs (two from suppliers Hazard doesn't run, one of them a paid x402 response); 9 app tests |
| **License** | [MIT](LICENSE) |
| **Honest scope** | Testnets only. hzUSD is labelled test collateral. The demo's insured oracle is ours, and its failures are switched on deliberately so the story can be run. Two markets insure suppliers we don't run: `base-gas.hazard.eth` (a real paid x402 API on Base mainnet) and `hbar-rate.hazard.eth` (Hedera's HBAR/USD rate). See the [known limitations](#security-review-and-known-limitations). |

**[Live demo](https://hazard-cds.fly.dev)** · **[For judges](#for-judges)** · **[How it works](#how-it-works)** · **[Design notes](#design-notes)** · **[Every claim, checked](#every-claim-checked)** · **[Prize fit](#prize-fit)** · **[What we hit](#what-we-hit-and-fixed)** · **[Limits](#security-review-and-known-limitations)**

![The Hazard Risk Terminal during the demo video's run: the market's odds that price-feed.hazard.eth fails this week (6.46%) on a dial, the buyer agent's decision (trade 0.43 of 1.00 HBAR advised, reduced), the price of $500 of cover ($41.49, up $31.53 since the week opened at $9.96), and the agent's stop limit at 9.5%](docs/screenshots/hero.png)

*The live terminal, mid-way through the run in the demo video (4 December). The odds come from the Uniswap v4 hook; the decision is the buyer agent's rule applied to them. Drag the stop limit and the decision changes.*

## The problem

AI agents buy data from other agents and APIs, then act on it with real money. When a supplier goes stale or quietly changes its terms, the agent finds out after the loss. Nothing prices "how far should I trust this supplier right now", and nothing pays when it fails.

Hazard is a market for that price. Anyone can buy cover on a supplier, which is a bet that it fails this week, or underwrite it and earn the premiums if it doesn't. The price of cover is the market's odds of failure. The agent reads those odds before every paid call and sizes its trade from them, and a proven failure pays cover holders from the operator's own bond.

## How it works

![How Hazard works: the agent reads a supplier's odds on ENS, buys cover through the Uniswap v4 hook on Sepolia, pays the supplier over x402 on Hedera, a zkTLS proof of a failure is verified on Hedera, and Hedera's self-scheduled settlement sends the verdict over CCIP to the hook, which pays the cover](docs/how-it-works.svg)

1. **Read the odds.** The agent resolves the supplier's ENS name, for example `oracle-v3.hazard.eth`. Its risk records are served by CCIP-Read, so the odds are read live from the market at lookup time.
2. **Size and insure.** The agent applies its own rule: full size below 2.5%, shrinking to nothing at its stop limit. It buys cover through the v4 pool, whose hook prices it on a bounded curve, so the more cover people buy, the higher the odds, and the more underwriting backs it, the lower.
3. **Pay and trade.** It pays the supplier per call in USDC over x402 on Hedera, trades on SaucerSwap at the size the odds allow, and writes the decision to Hedera Consensus Service.
4. **Prove.** If a paid `200 OK` was stale or had the wrong schema, a Reclaim zkTLS proof of that exact response is checked on Hedera. The breach time is the notary's signed timestamp, so no one can backdate it.
5. **Settle.** Each week closes itself: the controller scheduled its own settlement with HIP-1215 when the week opened. A proven breach settles at once. The verdict goes to Sepolia over Chainlink CCIP.
6. **Pay out.** The operator's whole bond pays first, then underwriters. Every $1 of cover bought before the breach pays $1, and cover bought after it pays nothing.

Slowness and 5xx errors are deliberately not payout triggers. They are warnings that move the odds, because anyone can make a server look slow.

## For judges

**One command (about 5 minutes on a fresh clone, spends nothing, needs no key):**

```sh
git clone --recurse-submodules https://github.com/fexx301/hazard && cd hazard
./scripts/review.sh    # 77 contract tests, 9 app tests, a full live breach read back from Sepolia and Hedera, the hosted demo
# ... ALL CHECKS PASSED
```

It needs Foundry, Node 20+ and network access. AI reviewers: [`AGENTS.md`](AGENTS.md) says what to run and what not to. The run it checks is written up, step by step with every transaction, in [`evidence/2026-12-04-price-feed-run`](evidence/2026-12-04-price-feed-run/README.md).


**No install (2 minutes).** Open **[hazard-cds.fly.dev](https://hazard-cds.fly.dev)**. "Replay a recorded run" walks through the run above, in order, with every transaction, instantly. Or run the story yourself: each step is a real transaction and takes 15 to 60 seconds. With MetaMask on Sepolia you can buy cover, sell it back (after a 10-minute hold) or underwrite from your own wallet, and watch the odds move.

**Check the live contracts (1 minute, needs Foundry's `cast`):**

```sh
RPC=https://ethereum-sepolia-rpc.publicnode.com
HOOK=0x50b7093cee7227A690579616a726868C8F604888    # v3, the live demo
HOOK1=0x13b78c64dEa00389A698d2b07967AdF76A2E8888   # v1, the 4 December run

# today's odds for oracle-v3b.hazard.eth (the fresh successor market), in basis points
cast call $HOOK "currentSpreadBps(bytes32)(uint16)" $(cast namehash oracle-v3b.hazard.eth) --rpc-url $RPC
# 180 (until someone trades it)

# what $500 of cover costs: cost (6-decimals), marginal, effective and post-trade odds in bps
cast call $HOOK "quoteBreachBuy(bytes32,uint256)(uint256,uint16,uint16,uint16)" $(cast namehash oracle-v3b.hazard.eth) 500000000 --rpc-url $RPC
# 9968442 [9.968e6]  180  199  238

# the sniper tries to redeem lot 13 on v1: $2,000 of cover on price-feed.hazard.eth, bought 55 s after the breach
cast call $HOOK1 "redeemBreachLot(uint256)" 13 --from 0xfBea61ACDF8B20231f1CCc209D80819C331Fd857 --rpc-url $RPC
# execution reverted, data: "0x8b9076a5"   = POST_BREACH_SNIPE_REFUSED()
```

**Run the tests (about 5 minutes):**

```sh
git clone --recurse-submodules https://github.com/fexx301/hazard && cd hazard
(cd contracts && forge test)           # 77 passed, 0 failed
(cd app && npm install && npm test)    # 9 passed, 0 failed
```

## Design notes

**Who decides what.** Where the model really chooses: the hunter's AI decides from live signals whether to buy cover or hold, and later whether to sell it back or hold. The buyer's AI proposes each trade's size and writes a one-line reason. A hard rule then refuses or caps it before anything is signed (`SpreadGuardrailPolicy` in [`policies.ts`](app/packages/agents/src/policies.ts)). The AI may propose a smaller trade, never a bigger one. **The same rule is also enforced on-chain:** the buyer's swaps on Hedera go through [`HazardSpendGuard`](contracts/src/hedera/HazardSpendGuard.sol), which holds the owner's limits (a maximum per trade, a daily cap, full size below 2.5% odds, refused at 9.5%; the owner can pause or revoke the agent) and checks a signed reading of the supplier's live odds before it forwards the HBAR. A rogue or buggy agent that skips the policy still cannot trade more than the odds allow: the transaction reverts. Above the agent's stop limit, the rule refuses before the AI is asked at all. The hunter agent decides both ways too: after buying cover on a warning, its AI reviews the cover it holds and, if the supplier is serving fresh data again, chooses to sell some back, which lowers the odds ([`llm.ts` L201](app/packages/agents/src/llm.ts#L201)).

**Guardrails on-chain.** [`HazardSpendGuard`](https://hashscan.io/testnet/contract/0x963E38dfb5a9732F923865feF6C6273dDB4f1A65) on Hedera is the only path for the buyer agent's swaps on the live site. The owner (not the agent) sets the limits; the agent's own dial can be stricter, never looser. Each swap carries a reading of the Sepolia hook's live `currentSpreadBps` and market status for the one supplier the owner pinned, signed by Hazard's gateway (the key that signs the supplier's ENS risk records), EIP-712-bound to chain 296 and the guard, usable for 120 seconds. Allowed size = per-trade maximum × the odds multiplier; a market on watch or breached refuses everything. The guard holds no funds: it forwards exactly the HBAR to SaucerSwap and the tokens go straight to the agent. Live on Hedera: an allowed 0.25 HBAR swap at 1.80% ([tx](https://hashscan.io/testnet/transaction/0xa618f841fd8f6fb28e9d83aab765efa04e820e003ab5bf57bbe412cf82f048b3)); 1.5 HBAR refused, `ODDS_CAP_EXCEEDED` ([tx](https://hashscan.io/testnet/transaction/0xe8cba72f86c520881b07e5761f1c56b04c4aa7dff528ee05ff2fe6ce51ae3e6a)); another key refused, `NotAgent` ([tx](https://hashscan.io/testnet/transaction/0xd9aa9ad5f2511aa6b6a0178d2d593b343ef28d581acecdbe5ab2a232e4ca9c62)); a breached supplier refused, `MarketNotInsured(3)` ([tx](https://hashscan.io/testnet/transaction/0x06245554d2b7d7e1a7376cbcf6845e65c553ad1344452f8b20bfaf1ae9a4f212)); and the site's own buyer cycle swapping 1.0 HBAR through it ([tx](https://hashscan.io/testnet/transaction/0xa95cd5a9878e75b515453c83b22d65da03b0741021438921e769ff7fe954d705)). See a live signed reading at [`/api/odds-reading`](https://hazard-cds.fly.dev/api/odds-reading). The trust point is stated plainly: Hedera cannot read Sepolia, so the odds come signed by Hazard's gateway rather than proven.

**Who underwrites, and why.** The first underwriter is the supplier itself. To get a market at all, an operator posts its own bond ($4,500 on `price-feed`), and on a proven breach that whole bond pays cover holders before anyone else loses a cent. It is a surety bond, the same instrument contractors post today: a supplier confident in its own service bonds itself to win agents that need recourse, and earns 5% of every premium in each week it doesn't fail ([`HazardHook.sol` L102](contracts/src/sepolia/HazardHook.sol#L102), L312). Outside underwriters sit behind the bond, take the other 95%, and lose only what the bond doesn't cover. Failing on purpose never pays the operator: fuzzed over bond, liquidity, starting odds and cover sold, self-sabotage always loses money (`testFuzz_selfSabotageStrictlyNegative`).

**The odds move both ways.** The odds come from how much cover is open against how much capacity backs it (the operator's bond plus underwriting). Buying cover raises them; selling it back lowers them on the trade itself, and new underwriting lowers them too. Any holder can sell cover back through the v4 pool, as an exact-input swap: the hook refunds the curve's integral over the shares removed, rounded down, from that week's premium pot, and never from the bond or underwriters' capital, so a refund the pot can't cover is refused. On the live v3 hook, cover must be held 10 minutes before it can be sold back and 5% of each refund stays with underwriters, so the odds can't be pushed and reverted in one breath for free. Live (v2): on `oracle-v2b.hazard.eth`, $1,000 of cover took the odds from 1.80% to 4.12%, and selling $600 back took them to 2.17% ([buy](https://sepolia.etherscan.io/tx/0x7e1c71ea34010f98f87036d0c04108d97acc4c8145c723d33bfdaf1cd67015a0), [sell-back](https://sepolia.etherscan.io/tx/0x1ef58a5801b1759e920d7b7d3f2d06b49b04b5e9da98b14da6bbdc29b2f890be)). What's still missing is a direct "won't fail" side to buy; selling back is the market's way down. Moving the odds costs real money in one direction: on a fresh market (1.80%, $6,500 of capacity), reaching 5% takes about $1,170 of cover for about $34, and 9.5% about $1,820 for about $80 (the same curve gives $9.97 for $500). Two things to know: any purchase raises the odds, including a buyer's routine hedge (in the 4 December run the buyer's own $500 hedge took them from 3.75% to 6.46%), and the operator chooses the opening odds when it registers, with its own first-loss bond behind them.

**v1, v2 and v3.** Three hooks are live, and each version's evidence stays checkable. v1 (`0x13b78c64…8888`, source at tag [`hook-v1`](https://github.com/fexx301/hazard/tree/hook-v1)) holds the 4 December run in the video: its breach, payouts and refused late cover. v2 (`0x6C529693…0888`, tag [`hook-v2`](https://github.com/fexx301/hazard/tree/hook-v2)) added sell-back and holds the 5 December self-healing run. v3 (`0x50b7093c…4888`, current `main`) closes findings from the security review and the mentor's notes: a 10-minute hold and a 5% underwriter share on sell-back (#14), clean-week yield credited at settlement (#2), a $100 minimum bond, breach proofs that must fall inside their week (#9), and a verifier that accepts only the extraction the protocol pinned for each supplier. The live demo runs on v3 (`oracle-v3.hazard.eth`, with `oracle-v3b` and `oracle-v3c` bonded as successors).

**It heals.** A breached supplier is not a dead end. When the hook reports `BREACHED`, the site retires the name in ENS: `agent.successor` points to a freshly bonded market for the same service, `agent.predecessor` points back, the breach is counted, and `fleet.active` on `hazard.eth` moves on. That write is signed by a scoped key that may write only those retirement records ([`demoServer.ts` L367-L395](app/packages/agents/src/demoServer.ts#L367-L395)). `hazard.fetch()` then follows `agent.successor` from a breached name, re-runs every gate on the successor, and trades at the size its fresh odds allow ([`hazardFetch.ts` L348-L359](app/packages/sdk/src/hazardFetch.ts#L348-L359), tested). On the site it is step 10, "Buyer heals via ENS". It ran live on 5 December, on v2: `oracle-v2` was breached (proof [verified on Hedera](https://hashscan.io/testnet/transaction/0x6e910d476bdbb5c6deaaab35ca1c89da870218f96062ed78c8213eb4ab893c6e), verdict [over CCIP](https://ccip.chain.link/msg/0x308f85a568b163835b40aa11a94069af43a66b890fe3a8d2e475c9fcda5a1a66), the buyer [rated the supplier 0](https://hashscan.io/testnet/transaction/0xb61a617755945edf799400de99f56bd53905ebb12a90a160ad9ee4df3d2c3f05)), three lots were paid, the name was [retired in ENS](https://sepolia.etherscan.io/tx/0x5d42c75d343afbf03c239e0ce53a58c21505cd2e0a1f61aacf3c197b5614e103) with `oracle-v2b` as successor, and the buyer followed it and [swapped 1.0 HBAR](https://hashscan.io/testnet/transaction/0x407c0dc8b011a9496d442f1a8bd83d6ea7c12b24a5b7e814b7149f720723bd1c) at full size on the successor.

**A real paid API Hazard doesn't run.** `base-gas.hazard.eth` insures [Vibe Springs' Base gas oracle](https://vibesprings.net/api/price/base-gas), a live x402 API that charges $0.001 USDC per call on Base mainnet. Its SLA is the response type its own x402 listing advertises: every paid `200 OK` is of type `gas_price`. We paid for a response inside a Reclaim zkTLS session, with the payment header redacted from the proof ([payment on Base](https://basescan.org/tx/0x29e2a19fef9f7656a94141a4a6477ed806b4f66a58a5170656bb95224db46c7b) for the first call; proof in [`shared/paid-api-zktls-proof.json`](shared/paid-api-zktls-proof.json)). The live v3 verifier on Hedera accepts that proof and finds no breach, because the response matched what the listing advertises; `forge test --match-contract PaidApiProof` shows that, that the same proof against a different advertised type would be a breach, and that a staleness claim on it is refused (the response has no Unix time to judge freshness by). It's one of 165 real x402 APIs our monitor polls; in its sweeps, 21–35% charged more than they advertised or were down, and one we tried first could not take payment at all. The bond is our operator desk's; Vibe Springs takes no part.

**A supplier Hazard doesn't run.** `hbar-rate.hazard.eth` insures Hedera's official HBAR/USD exchange rate from the public mirror node. Its terms follow its own promise: Hedera updates the rate hourly, so the SLA allows 3,900 seconds. The protocol pinned the exact extraction (the URL plus a regex for the response's `timestamp`) on the v3 verifier, so nobody can file a proof built to read a different number. A real zkTLS proof of the live response ([`shared/hbar-rate-zktls-proof.json`](shared/hbar-rate-zktls-proof.json), 5 December) passes every check and is within its SLA, so no breach: `forge test --match-contract HbarRateProof` shows it, and that the same proof under a 60-second SLA would count as one. The bond behind it is our operator desk's, as first-loss underwriter; Hedera itself takes no part. Pyth's price API now needs a key, which is why it is not the example.

## Every claim, checked

| Claim | How to check | Expected |
|---|---|---|
| The hook prices cover on Hazard's curve, live | `quoteBreachBuy` above | `9968442`: $9.97 for $500 of cover, odds 1.80% → 2.38% after the trade |
| The agent sizes real trades from the odds | the buyer's swaps on HashScan: [1.80% odds](https://hashscan.io/testnet/transaction/0x9b96f0d9f5b643a6687d1e589b07fb0fbf2e1efed643d2d735b662fe5c208425), [6.46% odds](https://hashscan.io/testnet/transaction/0x3bdcc38d716f97eb5fb832497edec69d35da9a43053bca6325d1eeb03e2fc193) | 1.0 HBAR at 1.80%; 0.43 HBAR at 6.46% with a 9.5% stop; nothing at 28.92% |
| A zkTLS proof of a stale quote is verified on-chain | [verify transaction on HashScan](https://hashscan.io/testnet/transaction/0x956572d88fa2760e81ae61454e2e237a99e3cba1890eb10209c105b8c6be30de); `forge test --match-contract RealReclaimProof` | `BreachVerified`; 5 passed |
| Cover bought before a breach pays $1 per $1 | `cast call $HOOK1 "lots(uint256)(bytes32,uint32,address,uint256,uint64,bool)" 12 --rpc-url $RPC` | bought at `1796390892`, 233 s before the breach at `1796391125`; `redeemed: true`; [paid $500](https://sepolia.etherscan.io/tx/0xe0b48652d1bc843452a4313981492bbc31b4ebeeba714a9de3bde2fe0cffbebf) |
| Cover bought after a breach pays nothing | `redeemBreachLot(13)` above | `0x8b9076a5` (`POST_BREACH_SNIPE_REFUSED`) |
| Settlement needs no keeper | [breach verdict over CCIP](https://ccip.chain.link/msg/0x66212edbc482d715b8929786cdac98dbe1950e78d229f1e6656d125a7d2fa8e9); [a clean week settled 56 s after its scheduled close](https://ccip.chain.link/msg/0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb) | the HIP-1215 schedule fired on its own |
| An operator can't rewrite its own risk record on ENS | `cast call 0xdd82401e40bfd78b69e217fd50a65afebf565455 "setText(bytes32,string,string)" $(cast namehash price-oracle.hazard.eth) agent.sla.hash forged --from 0xE05Dc8531E7db5EfdaAF70dFf28f35C335f7730d --rpc-url $RPC` | reverts `0x4b27a133` (`EACUnauthorizedAccountRoles`) |
| Slowness and 5xx can't trigger a payout | `forge test --match-test test_latencyOr5xxCodesRejected` | passed |
| Failing on purpose never pays the operator | `forge test --match-test testFuzz_selfSabotageStrictlyNegative` | passed: fuzzed over bond, liquidity, starting odds and cover sold, the operator always loses |
| Money is conserved and late cover is never paid, under random sequences of trades | `forge test --match-contract HazardInvariants` | 6 invariants passed, against a real v4 `PoolManager` |
| Every decision is on an audit log | [HCS topic 0.0.11716623](https://hashscan.io/testnet/topic/0.0.11716623) | one message per decision, refusal and proof |
| The agents have on-chain identities | ERC-8004 on Hedera: [#211 price-oracle](https://hashscan.io/testnet/transaction/0xfbf9164e3359d7a34ad7ea3a9e59c9cb2ea3598195ab571b2978faf05bc6fd8c), [#212 buyer](https://hashscan.io/testnet/transaction/0x75b387d978970bb0868cb69f8b5fa17d88a2d2593e9b970c93f7043c42f30539), [#213 hunter](https://hashscan.io/testnet/transaction/0x0f6361042b4038556a9282bd5277ff701427c1206cc38769934c44d5b7d25ba9) | each linked from its ENS name (ENSIP-25) |
| Cover can be sold back, and the odds fall on the trade (v2) | [sell-back on Etherscan](https://sepolia.etherscan.io/tx/0x1ef58a5801b1759e920d7b7d3f2d06b49b04b5e9da98b14da6bbdc29b2f890be); `forge test --match-contract SellBackTest` | event `CoverSoldBack`: 600 BREACH sold for 18.05 hzUSD, odds 4.12% → 2.17%; 12 passed |
| Any agent can install Hazard from npm and read a live market | `npx -y @fexx301/hazard-mcp`, then call `hazard_get_risk_quote` with `base-gas.hazard.eth` | `"status": "INSURED"`, `"currentSpreadBps": 180` |
| The buyer's limits are enforced on-chain on Hedera, not only in code | `cast call 0x963E38dfb5a9732F923865feF6C6273dDB4f1A65 "allowedAt(uint16)(uint256)" 646 --rpc-url https://testnet.hashio.io/api`; then `cast receipt 0xe8cba72f86c520881b07e5761f1c56b04c4aa7dff528ee05ff2fe6ce51ae3e6a status --rpc-url https://testnet.hashio.io/api` | `43420000` (0.4342 HBAR allowed at 6.46% odds, in tinybars); `0` (1.5 HBAR at 1.80% refused, `ODDS_CAP_EXCEEDED`) |
| A real paid x402 API Hazard doesn't run is insured, with a zkTLS proof of a paid response | `forge test --match-contract PaidApiProof` | 4 passed: the proof passes every check and matches the advertised type; against a different type it would be a breach; a staleness claim on it is refused; any other extraction is refused |
| A supplier Hazard doesn't run is insured, with a real zkTLS proof of its live response | `forge test --match-contract HbarRateProof` | 3 passed: the proof passes every check and is within its 3,900 s SLA; the same proof under a 60 s SLA would be a breach; any other extraction is refused |
| A breached supplier is retired in ENS and points to its successor | `cast call 0xdd82401e40bfd78b69e217fd50a65afebf565455 "text(bytes32,string)(string)" $(cast namehash price-oracle.hazard.eth) agent.successor --rpc-url $RPC`; the same with `hazard.eth` and `fleet.active` | `"price-feed.hazard.eth"`; `"buyer.hazard.eth,hunter.hazard.eth,oracle-v3.hazard.eth,hbar-rate.hazard.eth"` (live suppliers only; it changes when one is retired) |
| A proven failure follows the supplier: the buyer agent rates it on ERC-8004 | `cast call 0x8004B663056A597Dffe9eCcC1965A193B7388713 "readFeedback(uint256,address,uint64)(int128,uint8,string,string,bool)" 211 0x1b46489e6d6418F902ba985aEAfE25f061043919 1 --rpc-url https://testnet.hashio.io/api` | `0 0 "breach" "stale-data-200" false`: the buyer rated supplier #211 zero for the price-feed breach ([feedback on HashScan](https://hashscan.io/testnet/transaction/0xc84e421aad75bd37237376bdf088c1f9309f212bb579283ae5053f3cb858f4b9)) |

## Prize fit

### Hedera: Smartest DeFi Agent

The buyer is a Hedera Agent Kit agent that trades on SaucerSwap. Its size comes from a market price of its supplier's risk, and it is never trusted with more than its rule allows.

| What | Where |
|---|---|
| Agent Kit tools: insured paid fetch, SaucerSwap swap | [`plugin.ts` L71](app/packages/agents/src/plugin.ts#L71), [L142](app/packages/agents/src/plugin.ts#L142) |
| Agent Kit policy: refuses any trade above the odds limit before HBAR moves | [`policies.ts` L21](app/packages/agents/src/policies.ts#L21) |
| The same limits enforced on-chain: the buyer's swaps go through a guard contract that checks the owner's limits and the signed live odds, then forwards the HBAR to SaucerSwap | [`HazardSpendGuard.sol`](contracts/src/hedera/HazardSpendGuard.sol), [`HazardSpendGuard.t.sol`](contracts/test/HazardSpendGuard.t.sol) (10 tests, one fuzzed) |
| Agent Kit hook: every tool call written to HCS | [`hooks.ts` L23](app/packages/agents/src/hooks.ts#L23), [`hcs.ts` L80](app/packages/hedera/src/hcs.ts#L80) |
| An LLM (Claude) proposes the trade size; the policy caps it, so the model can trade less but never more | [`llm.ts`](app/packages/agents/src/llm.ts), [`plugin.ts` L159-L161](app/packages/agents/src/plugin.ts#L159-L161) (`executed = min(proposed, advised × multiplier)`) |
| HIP-1215: the week schedules its own settlement, with no keeper | [`HazardEpochController.sol` L111-L135](contracts/src/hedera/HazardEpochController.sol#L111-L135), [L175-L194](contracts/src/hedera/HazardEpochController.sol#L175-L194) |
| x402 payments in USDC on Hedera, one per call | for example transaction `0.0.7162784@1796339313.113082750`; every paid call is in the HCS log |
| zkTLS breach verifier on Hedera's EVM; v3 accepts only the extraction pinned per supplier, and the controller refuses a proof timed outside its week | [`HazardBreachVerifier.sol` L102](contracts/src/hedera/HazardBreachVerifier.sol#L102), [L96](contracts/src/hedera/HazardBreachVerifier.sol#L96), [L118](contracts/src/hedera/HazardBreachVerifier.sol#L118); [`HazardEpochController.sol` L164](contracts/src/hedera/HazardEpochController.sol#L164) |
| Suppliers Hazard doesn't run: a real paid x402 API (Base mainnet), insured against the response type its listing advertises with a zkTLS proof of a paid response; and Hedera's HBAR/USD rate | `base-gas.hazard.eth`, [`PaidApiProof.t.sol`](contracts/test/PaidApiProof.t.sol); `hbar-rate.hazard.eth`, [`HbarRateProof.t.sol`](contracts/test/HbarRateProof.t.sol) |
| ERC-8004 identities for every agent | agents #211 to #213 (table above) |
| Two-sided agent decisions: the hunter's AI chooses to sell cover back (or hold) once a warning clears | [`llm.ts` L201](app/packages/agents/src/llm.ts#L201), [`demoServer.ts` L852-L887](app/packages/agents/src/demoServer.ts#L852-L887) |
| ERC-8004 reputation: once a week settles, the buyer agent rates its supplier from the on-chain verdict (0 after a proven breach, 100 after a clean week), so a failure follows the supplier to any agent that checks | [`demoServer.ts` L1014-L1041](app/packages/agents/src/demoServer.ts#L1014-L1041), [`erc8004_feedback.py`](contracts/script/erc8004_feedback.py); the price-feed breach: [feedback #1](https://hashscan.io/testnet/transaction/0xc84e421aad75bd37237376bdf088c1f9309f212bb579283ae5053f3cb858f4b9), written 5 December from the 4 December verdict |

### ENS: AI Agents

ENS is how agents find a supplier, learn its risk, and check who it is. Risk records are written by the protocol and read live from the market. The supplier can't edit them.

| What | Where |
|---|---|
| ENSv2 names on Sepolia; `PermissionedResolver` with per-record roles (risk and SLA records protocol-only, description and endpoints operator-editable) | [`ens_setup.py` L142](contracts/script/ens_setup.py#L142); try it: Attack lab #3 |
| ENSIP-10 resolver with CCIP-Read: odds, cover and status computed from the hook at lookup time and signed by the gateway (`0x1900`) | [`HazardEnsResolver.sol` L96-L121](contracts/src/sepolia/HazardEnsResolver.sol#L96-L121), [`gateway.ts`](app/packages/ens-gateway/src/gateway.ts) |
| ENSIP-25: each name links to its ERC-8004 identity on Hedera | [`ens_setup.py` L152](contracts/script/ens_setup.py#L152) |
| ENSIP-26: discovery records on every agent (`agent-context`, `agent-endpoint[x402]`, `agent-endpoint[mcp]`), editable by its operator | [`ens_setup.py` L139](contracts/script/ens_setup.py#L139) |
| ENSIP-28: each agent's wallets, with EIP-712 consent proofs | [`ens_setup.py` L262](contracts/script/ens_setup.py#L262) |
| ENSIP-31 payment preference: the x402 terms an agent should expect | [`ens_setup.py` L217](contracts/script/ens_setup.py#L217) |
| Fleet management and pruning: a breached supplier is retired only when the hook itself reports `BREACHED`; its name gets `agent.successor`, the successor gets `agent.predecessor`, its breach is counted, and `fleet.active` on `hazard.eth` swaps it for the successor | [`ens_setup.py` L168-L210](contracts/script/ens_setup.py#L168-L210); live: `price-oracle` → `price-feed` → `oracle`, each breached on-chain before it was retired |
| Self-healing: `hazard.fetch()` follows a retired supplier's `agent.successor` to its freshly bonded successor; the site retires breached names automatically with a key scoped to the retirement records | [`hazardFetch.ts` L348-L359](app/packages/sdk/src/hazardFetch.ts#L348-L359), [`demoServer.ts` L367-L395](app/packages/agents/src/demoServer.ts#L367-L395); try it: story step 10 |
| Supplier lineage on the ENS tab: `agent.successor` chains with live status and odds, plus the ERC-8004 rating | [`demoServer.ts` L550](app/packages/agents/src/demoServer.ts#L550) (`/api/fleet`) |
| ENSIP-26 endpoint that works from the name alone: `agent-endpoint[mcp]` resolves to a hosted, read-only MCP server | `https://hazard-cds.fly.dev/mcp` ([`demoServer.ts`](app/packages/agents/src/demoServer.ts), [`server.ts`](app/packages/mcp/src/server.ts)) |
| `hazard.fetch()` resolves the supplier by name before every paid call | [`hazardFetch.ts` L149](app/packages/sdk/src/hazardFetch.ts#L149) |

### Uniswap: the v4 hook

Every credit-default-swap purchase is a real swap through the Uniswap v4 `PoolManager` on Sepolia, priced and filled by a custom-curve hook. The pool holds **no AMM liquidity**: the hook prices cover on Hazard's bounded cubic credit-spread curve and settles the trade itself through `beforeSwapReturnDelta`.

- **Hook (Sepolia, v3, live):** [`HazardHook`](https://sepolia.etherscan.io/address/0x50b7093cee7227A690579616a726868C8F604888) `0x50b7093cee7227A690579616a726868C8F604888`. Its CREATE2-mined address ends in `…4888`, which sets the flags `beforeAddLiquidity | beforeSwap | beforeSwapReturnDelta`. Earlier versions stay live: v2 [`0x6C529693…0888`](https://sepolia.etherscan.io/address/0x6C529693A8A22043E839a3c5a4eC3a23E4D00888) (tag `hook-v2`) and v1 [`0x13b78c64…8888`](https://sepolia.etherscan.io/address/0x13b78c64dEa00389A698d2b07967AdF76A2E8888) (tag `hook-v1`).
- **Pool:** hzUSD (labelled test collateral) / BREACH, pool id `0x43c4935c4b164c13c39711e67d352846f0b172a0ba95ff42379ebbaa2b86a72f` (v2: `0x7e112570…6e12c9`, v1: `0x42b17998…10e7ca`), on the canonical Sepolia `PoolManager` `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`.
- **Both directions are swaps:** buying cover is an exact-output hzUSD → BREACH swap, selling it back an exact-input BREACH → hzUSD swap. In both, `beforeSwap` prices the trade on the curve and returns a delta that fills it in full, so the AMM curve is bypassed.

| What | Where |
|---|---|
| Hook contract implementing `IHooks` | [`HazardHook.sol` L30](contracts/src/sepolia/HazardHook.sol#L30) |
| Hook permissions (`beforeSwap`, `beforeSwapReturnDelta`, `beforeAddLiquidity`) | [`HazardHook.sol` L162-L166](contracts/src/sepolia/HazardHook.sol#L162-L166) |
| Pool initialisation on the `PoolManager` | [`HazardHook.sol` L170-L177](contracts/src/sepolia/HazardHook.sol#L170-L177) |
| **`beforeSwap`: custom-curve pricing, cap, WATCH gate, premium split, lot record, return delta** | [`HazardHook.sol` L296-L334](contracts/src/sepolia/HazardHook.sol#L296-L334) |
| Only the Hazard router may swap (every BREACH unit has a timestamped lot) | [`HazardHook.sol` L302](contracts/src/sepolia/HazardHook.sol#L302) |
| Hook takes the premium and mints/settles BREACH via flash accounting | [`HazardHook.sol` L326-L330](contracts/src/sepolia/HazardHook.sol#L326-L330) |
| `toBeforeSwapDelta(-shares, +cost)`: exact-output fill, AMM bypassed | [`HazardHook.sol` L333](contracts/src/sepolia/HazardHook.sol#L333) |
| Native v4 liquidity disabled (underwriting is first-loss/senior, in hook storage) | [`HazardHook.sol` L538-L545](contracts/src/sepolia/HazardHook.sol#L538-L545) |
| Router: `unlock` → `sync`/`settle` premium → `swap` → `take` BREACH | [`HazardCoverRouter.sol` L52-L79](contracts/src/sepolia/HazardCoverRouter.sol#L52-L79) |
| Buy entry point (`buyBreachCover`) | [`HazardHook.sol` L287](contracts/src/sepolia/HazardHook.sol#L287) |
| **Sell-back: exact-input swap, refund = curve integral from the week's premium pot (v3: 10-minute hold, 5% kept by underwriters), odds fall** | [`HazardHook.sol` L341-L354](contracts/src/sepolia/HazardHook.sol#L341-L354) (quote), [L358-L365](contracts/src/sepolia/HazardHook.sol#L358-L365) (entry), [L367-L398](contracts/src/sepolia/HazardHook.sol#L367-L398) (`beforeSwap` path) |
| Try both directions from your own wallet: "Buy $100 of cover" and "Sell my cover back" on the live site (MetaMask, Sepolia) | [`YourWallet.tsx` L174](app/web/src/components/YourWallet.tsx#L174) |
| `toBeforeSwapDelta(+shares, -refund)`: exact-input fill, AMM bypassed | [`HazardHook.sol` L397](contracts/src/sepolia/HazardHook.sol#L397) |
| Router sell path: `sync`/`settle` BREACH → exact-input `swap` → `take` hzUSD to the seller | [`HazardCoverRouter.sol` L81-L104](contracts/src/sepolia/HazardCoverRouter.sol#L81-L104) |
| Live quote: marginal spread, effective rate, post-trade spread | [`HazardHook.sol` L248-L263](contracts/src/sepolia/HazardHook.sol#L248-L263) |
| Closed-form curve `Cost(q0→q1) = p0·Δq + (1−p0)(q1³−q0³)/(3Q²)`; the refund is the same integral rounded down | [`HazardCurve.sol` L20-L27](contracts/src/sepolia/HazardCurve.sol#L20-L27), [L30-L35](contracts/src/sepolia/HazardCurve.sol#L30-L35) |
| Anti-snipe redemption (`acquiredTs < breach time`) | [`HazardHook.sol` L479-L492](contracts/src/sepolia/HazardHook.sol#L479-L492) |
| First-loss waterfall on CCIP breach verdict | [`HazardHook.sol` L434-L477](contracts/src/sepolia/HazardHook.sol#L434-L477) |
| LP exit blocked during WATCH / while backing open cover | [`HazardHook.sol` L226-L244](contracts/src/sepolia/HazardHook.sol#L226-L244) |

Live evidence: a $500 cover purchase through the v4 pool on Sepolia priced at **$9.968** (marginal 180 bps → effective 199 bps → post-trade 238 bps), exactly the spec's closed form. Tests (`forge test` in `contracts/`): 77 tests, including 13 for sell-back and a handler-driven invariant suite (with sell-backs in the action mix) against a real v4 `PoolManager` (collateral conservation, open interest ≤ cap ≤ bond + liquidity, reserve covers every unredeemed lot, no post-breach lot paid) and fuzzed proofs that self-sabotage is strictly negative-EV.

## Product tour

| The story: ten real steps, each a transaction | 165 real paid APIs, priced from their own failures |
|---|---|
| ![Run the story: the numbered steps beside the own-wallet and replay panels](docs/screenshots/story.png) | ![The risk board: each API's observed failures, odds and the cost of $500 of cover](docs/screenshots/failures.png) |
| **The curve and the payout order** | **ENS records read live, and the HCS audit log** |
| ![Pricing: the cover-price curve with the current point, and the operator's bond paying before underwriters](docs/screenshots/pricing.png) | ![ENS and audit log: rehearsal-2.hazard.eth's records, three read live from the market, beside the HCS audit log](docs/screenshots/ens.png) |
| **Try to cheat it: five attacks against the live contracts** | **On a phone** |
| ![Attack lab: five attacks, each run against the live contracts or the agent's policy](docs/screenshots/attack.png) | <img src="docs/screenshots/mobile.png" alt="The forecast on a phone: the dial and the buyer's decision" width="300"> |

## What we hit and fixed

Real behaviour of the platforms we built on, found live and fixed in the code:

1. **Uniswap v4 skips hook callbacks when the hook calls `swap` on itself.** Cover is bought through a separate router ([`HazardCoverRouter.sol`](contracts/src/sepolia/HazardCoverRouter.sol)), so `beforeSwap` always runs.
2. **On Hedera, `block.timestamp` is the start of a roughly 2-second record block.** A call that HIP-1215 scheduled for second T can see T−1 or T−2, so a strict "is it due yet" check fails. We allow 3 seconds of slack ([`BLOCK_TIME_SLACK`](contracts/src/hedera/HazardEpochController.sol#L45)).
3. **HIP-1215 `scheduleCall` doesn't revert when it fails;** it returns a response code. Both outputs are checked ([L120-L127](contracts/src/hedera/HazardEpochController.sol#L120-L127)).
4. **CCIP 2.0 delivered the sender as raw 20 bytes, not a 32-byte ABI-encoded address.** The receiver accepts both ([`_decodeSender`](contracts/src/sepolia/HazardSettlementReceiver.sol#L63-L67)).
5. **The CCIP receiver ran out of gas at 600k on the first live breach.** A breach settlement does the whole payout waterfall, so it now gets 2M.
6. **Sepolia's Glamsterdam gas pricing made `forge script` simulate gas about 5× too low.** The CREATE2-mined hook took 43.95M gas. We deploy with the node's own estimates.
7. **viem's default Universal Resolver can't see ENSv2 names.** Hazard pins `UniversalResolverV2` (`0x85edf8b6…92cf`) on Sepolia.
8. **The zkTLS proof must cover every field the verdict reads.** Without the extra fields, a valid quote was misclassified as a schema violation, so the proof's `responseMatches` now name every field.

Uniswap-specific notes are in [`FEEDBACK.md`](FEEDBACK.md).

## Use Hazard from your own agent (MCP)

Hazard ships an MCP server, so Claude Desktop, Claude Code or any MCP client can check a supplier's live risk before acting on it.

**Hosted, no install:** each supplier's ENS record `agent-endpoint[mcp]` resolves to `https://hazard-cds.fly.dev/mcp`, a read-only MCP endpoint (stateless Streamable HTTP) with `hazard_get_risk_quote`. So an agent that has only the name can find the tool and call it:

```bash
curl -s https://hazard-cds.fly.dev/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hazard_get_risk_quote","arguments":{"ensName":"oracle-v3.hazard.eth"}}}'
```

**From npm, one line:** [`@fexx301/hazard-mcp`](https://www.npmjs.com/package/@fexx301/hazard-mcp) and [`@fexx301/hazard-sdk`](https://www.npmjs.com/package/@fexx301/hazard-sdk) are published (built by [`app/scripts/build-npm.mjs`](app/scripts/build-npm.mjs)). Add this to your MCP client's config. Without keys it serves the free quote tool; set `HAZARD_BUYER_ACCOUNT_ID` and `HAZARD_BUYER_PRIVATE_KEY` (a Hedera testnet account) to enable `hazard_paid_fetch` too:

```json
{ "mcpServers": { "hazard": { "command": "npx", "args": ["-y", "@fexx301/hazard-mcp"] } } }
```

`npm install @fexx301/hazard-sdk` gives your own agent `createHazardClient()` and `hazard.fetch()`.

The paid tool is not exposed on the hosted endpoint; to run it from source instead, run the server locally:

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

- **`hazard_get_risk_quote`** needs no keys and spends nothing. Ask for an agent such as `oracle-v3.hazard.eth` (the live market) and it returns the live odds of failure from the v4 hook, how much an agent may trade at those odds, and what $500 of cover costs right now.
- **`hazard_paid_fetch`** makes an insured paid call: it reads the odds through ENS, buys cover on the hook, pays for the API over x402 on Hedera, proves the response with zkTLS, and logs the decision to Hedera Consensus Service. It needs your own testnet account: set `HAZARD_BUYER_ACCOUNT_ID` (Hedera, e.g. `0.0.12345`) and `HAZARD_BUYER_PRIVATE_KEY` (ECDSA, the same key holds Sepolia ETH for gas and Circle test USDC `0.0.429274` on Hedera) in the server's `env`.

## Deployments

| Contract | Network | Address |
|---|---|---|
| HazardHook v3, live (sell-back with hold and fee, review fixes, CREATE2-mined `…4888`) | Sepolia | [`0x50b7093c…604888`](https://sepolia.etherscan.io/address/0x50b7093cee7227A690579616a726868C8F604888) |
| HazardCoverRouter v3 / BREACH v3 / HazardEnsResolver v3 | Sepolia | [`0x93D96C68…B995Ec`](https://sepolia.etherscan.io/address/0x93D96C687dB7A6A9a3B0018F262D209150B995Ec) / [`0x024c2152…726F0A`](https://sepolia.etherscan.io/address/0x024c21521eD3CD986ed9B4caf35b182806726F0A) / [`0x002b3c5E…23EEAa`](https://sepolia.etherscan.io/address/0x002b3c5E68A8f043CC225A6329F81bb67c23EEAa) |
| HazardEpochController v3 / HazardBreachVerifier v3 (pinned extraction) | Hedera testnet | [`0x95406A9B…80D869`](https://hashscan.io/testnet/contract/0x95406A9Bd007110d85d56d7182440cA52d80D869) / [`0x884E3f04…F6FedB`](https://hashscan.io/testnet/contract/0x884E3f049262ee9B9973abb61B9462A8f8E6FedB) |
| HazardSpendGuard (the buyer's swaps; owner limits + signed odds, on-chain) | Hedera testnet | [`0x963E38df…4f1A65`](https://hashscan.io/testnet/contract/0x963E38dfb5a9732F923865feF6C6273dDB4f1A65) |
| hzUSD (labelled test collateral, shared by every version) | Sepolia | [`0xB8B3fF0c…2a55fF`](https://sepolia.etherscan.io/address/0xB8B3fF0c118931BC821615838586ba43FC2a55fF) |
| HCS audit topic | Hedera testnet | [`0.0.11716623`](https://hashscan.io/testnet/topic/0.0.11716623) |

<details><summary>Earlier versions, still live and holding their recorded runs (v1: 4 December; v2: 5 December)</summary>

| Contract | Network | Address |
|---|---|---|
| HazardHook v2 (sell-back, the 5 December self-healing run, CREATE2-mined `…0888`) | Sepolia | [`0x6C529693…D00888`](https://sepolia.etherscan.io/address/0x6C529693A8A22043E839a3c5a4eC3a23E4D00888) |
| HazardCoverRouter v2 / BREACH v2 | Sepolia | [`0x26Bca969…3Be1eB`](https://sepolia.etherscan.io/address/0x26Bca969df1Cefc83aD9322e16d8EA75E93Be1eB) / [`0x90325dbF…a9812C`](https://sepolia.etherscan.io/address/0x90325dbFdc3C6a575eEF7F248393F9F2F7a9812C) |
| HazardEnsResolver v2 (reads the v2 hook) | Sepolia | [`0x1BB4488B…AA61f9`](https://sepolia.etherscan.io/address/0x1BB4488BB34CB8AA720f256EA2f0Cd99bAAA61f9) |
| HazardEpochController v2 (HIP-1215 + CCIP to the v2 hook) | Hedera testnet | [`0xF709F767…F8F9dA`](https://hashscan.io/testnet/contract/0xF709F76788ff27EE99089708f0FE9401DfF8F9dA) |
| HazardHook v1 (the 4 December run, CREATE2-mined `…8888`) | Sepolia | [`0x13b78c64…2E8888`](https://sepolia.etherscan.io/address/0x13b78c64dEa00389A698d2b07967AdF76A2E8888) |
| HazardCoverRouter v1 | Sepolia | [`0xFbe687F9…3F0F0d`](https://sepolia.etherscan.io/address/0xFbe687F9e3CC5ea81ee351A148aeEcA6593E0F0d) |
| BREACH v1 (cover token) / hzUSD (test collateral, shared) | Sepolia | [`0xD5f6B1aB…dA818`](https://sepolia.etherscan.io/address/0xD5f6B1aB47356714aA3323843fAEA8F7Ce4dA818) / [`0xB8B3fF0c…2a55fF`](https://sepolia.etherscan.io/address/0xB8B3fF0c118931BC821615838586ba43FC2a55fF) |
| HazardEnsResolver v1 (ENSIP-10, CCIP-Read) | Sepolia | [`0x30A3E06B…508f06`](https://sepolia.etherscan.io/address/0x30A3E06B4A7f412E85be03c97E8964e516508f06) |
| HazardEpochController v1 (HIP-1215 + CCIP) | Hedera testnet | [`0xeF64303D…E8EcFC`](https://hashscan.io/testnet/contract/0xeF64303D7D1c8c6709c8f11BaB5123A0e6E8EcFC) |
| HazardBreachVerifier v1/v2 (zkTLS; forwards to the v2 controller) | Hedera testnet | [`0x52D449be…99070A`](https://hashscan.io/testnet/contract/0x52D449bedFd5B0a1Ce68300c25d653033799070A) |

</details>

Every address and transaction is also in [`contracts/deployments/`](contracts/deployments/).

## Security review and known limitations

An end-to-end review (contracts, servers, frontend, hosting, secrets) found the issues below. This table is their status in the deployed system. Everything runs on testnets with test dollars.

| # | Finding | Status |
|---|---|---|
| 1 | `verifyHederaTxDrift` accepts any USDC transfer on Hedera as "term drift". It cannot tell the operator's own x402 settlement from a stranger's transfer, or from someone deliberately overpaying the operator. | **Mitigated.** Every live market's SLA is re-pinned with a `tokenHash` that no string hashes to (`script/disable_term_drift.py`), so drift filings always revert. Stale-data and schema breaches, which are the ones the product uses, are unaffected. Tests: `test_termDrift_unrelatedTransfer_isAccepted_knownHole`, `test_termDrift_disabledByUnmatchableTokenHash_staleStillWorks`, `test_realProof_acceptedWithTermDriftDisabled`. The real fix is to prove the operator's own signed 402 terms rather than a Mirror Node transfer. Drift detections are still written to the HCS audit log. |
| 2 | Clean-epoch senior yield is credited only when someone calls `claimCleanYield`, so a deposit made between settlement and that call shares yield it never underwrote. `depositSeniorLiquidity` can also mint 0 shares for a tiny deposit. Seen from the manipulation side: someone who pushes the odds up and also holds most of the senior shares gets most of that premium back after a clean week. | **Fixed in v3.** On a clean verdict the senior premium joins the pool inside settlement, so no later deposit can share it, and a deposit that would mint 0 shares reverts ([`HazardHook.sol` L464](contracts/src/sepolia/HazardHook.sol#L464), [L219](contracts/src/sepolia/HazardHook.sol#L219)). Still open in the v1 and v2 hooks, which hold the recorded runs. |
| 3 | Rate limit and operator-only dial trusted a client-supplied `X-Forwarded-For`. | **Fixed.** The server uses Fly's `Fly-Client-IP`, and loopback is checked only from the socket itself. |
| 4 | `/oracle/admin/*` was reachable through the public proxy. | **Fixed.** It now returns 403; the story steps change the oracle server-side. |
| 5 | The action lock was released when the browser disconnected, while transactions were still in flight. | **Fixed.** The lock is released in `finally` once the handler itself ends. |
| 6 | Request bodies had no size limit. | **Fixed.** Bodies are capped at 64 KB, with a 413 response, in the demo server, oracle and ENS gateway. |
| 7 | Unbounded `hbarAmount` and `sharesUsdc`, and an arbitrary `ensName` on reset. | **Fixed.** Inputs are clamped to 1–50 HBAR and $50–$2,500, the buyer cycle's settings are clamped too, and reset accepts only the configured demo markets. |
| 8 | The WATCH attestation always signed breach type 2. | **Fixed.** It signs the type Hedera recorded. |
| 9 | The verifier doesn't check that the proof's notary time falls inside the target epoch, and `jsonField` takes the first matching key without checking nesting. | **Fixed in v3.** The controller records when each week opens and refuses a breach whose notary time is outside `[open, expiry]` ([`HazardEpochController.sol` L164](contracts/src/hedera/HazardEpochController.sol#L164)), and the verifier accepts only the extraction (Reclaim `providerHash`: URL, method, regexes) the protocol pinned for that supplier, so a filer cannot choose which field is read ([`HazardBreachVerifier.sol` L118](contracts/src/hedera/HazardBreachVerifier.sol#L118)). |
| 10 | `registerMarket` is permissionless, so a name can be squatted with a 1-unit bond. | **Partly fixed in v3:** a market now needs at least a $100 bond ([`HazardHook.sol` L199](contracts/src/sepolia/HazardHook.sol#L199)). Requiring the caller to own the ENS name is still open. |
| 11 | Wallet panel: a public client was created on every render, and Underwrite $500 was enabled with less than 500 hzUSD. | **Fixed.** |
| 12 | A new JSON-RPC provider is created per request. | **Open.** It's a performance issue only. |
| 13 | `HazardEnsResolver` reads `data[:4]` without a length check. A breach with zero senior shares strands funds in `seniorLiquidity`. A 1-unit quote can show an effective rate above 100%. | **Partly fixed in v3:** the resolver checks the calldata length before slicing. The zero-senior-shares strand and the dust-quote display remain, both edge cases. |
| 14 | Since v2, selling back refunds the same curve segment (rounded down), so pushing the odds up and reverting costs almost nothing: a live round trip of $100 lost $0.000001. A griefer can make a buyer trade smaller for a moment. | **Fixed in v3.** Cover must be held 10 minutes before it can be sold back, and 5% of each refund stays in the pot for underwriters, so a push-and-revert costs at least 5% of the segment and cannot happen in one breath ([`HazardHook.sol` L103-L104](contracts/src/sepolia/HazardHook.sol#L103-L104); `test_sellBackTooSoonIsRefused`, `test_roundTripNeverProfits`). Still possible on the v2 hook. |
| 15 | The stale-data check is `notaryTs − quoteTs > maxStalenessSec`, and `quoteTs` comes from the supplier's own response, so a supplier that stamps old data as fresh would not be provable. | **Open.** The proof binds what was sent and when; catching false timestamps needs a second source, such as comparing the quote with an on-chain price. |

## Repository

- `contracts/`: Foundry. `HazardHook`, `HazardCoverRouter` and `HazardEnsResolver` (Sepolia); `HazardBreachVerifier` and `HazardEpochController` (Hedera); tests and deploy scripts.
- `app/`: `hazard.fetch()` SDK, MCP server, the three agent desks, ENS gateway, oracle, and the Risk Terminal (`app/web`).
- `shared/`: interfaces frozen between the two: deployments, HCS schema, ENS record keys.

All code was written after hacking began on 2026-12-03 17:00 UTC. Licensed under the [MIT License](LICENSE). Demo video: all footage is real screen capture of the live app at real speed, narrated by the builder, with no music; the cursor and click sounds mark where the real (headless) clicks happened. How AI tools were used: [`AI_DISCLOSURE.md`](AI_DISCLOSURE.md).
