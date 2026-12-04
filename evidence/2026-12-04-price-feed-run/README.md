# A full breach, live: price-feed.hazard.eth, 4 December 2026

The whole story, run through the hosted site's buttons on a fresh market and recorded for the demo video. Every step below is a real transaction on Sepolia or Hedera testnet. `./scripts/review.sh` (steps 3 and 4) re-checks the end state on-chain.

The market was created with `contracts/script/prepare_market.py price-feed`: a $4,500 operator bond, $2,000 of underwriting, opening odds of 1.80%, and a Hedera week that would close itself at 17:31 UTC.

## What happened, in order (times UTC)

| Time | Step | Result | Transaction |
|---|---|---|---|
| 09:35 | Buyer pays for advice and trades | $500 of cover bought on the v4 hook (odds 1.80% → 2.38%); $0.01 paid over x402; 1.0 HBAR swapped on SaucerSwap at full size | [cover (Sepolia)](https://sepolia.etherscan.io/tx/0x43154392bc08956db98875c0f724ad95fb58ae7dbffcea7c99e2c468b0cd4abf), [x402 payment (Hedera)](https://hashscan.io/testnet/transaction/0.0.7162784-1796376948-439200184), [swap (Hedera)](https://hashscan.io/testnet/transaction/0x9b96f0d9f5b643a6687d1e589b07fb0fbf2e1efed643d2d735b662fe5c208425), HCS #37 |
| 09:36 | Hunter bets $416 (first try) | **No bet placed.** The tool rejected an over-long thesis (a bug, fixed). The log at the time wrongly titled it "Hunter bet"; that title is now fixed too | none |
| 13:26 | Hunter bets $416 | Odds 2.38% → 3.75%. **Instructed bet:** the hunter's AI advised holding; the button's bet was placed anyway and the thesis says so | lot 11 |
| 13:26 | Oracle serves 40-minute-old prices | The insured oracle switched to stale quotes (`STALE_40MIN`), on purpose and labelled | none (server mode) |
| 13:27 | Move the quiet testnet pool | A separate, labelled wallet swapped 50 HBAR; the SaucerSwap pool moved 13.2 bps | [swap](https://hashscan.io/testnet/transaction/0xc43631dbf10c6b2ef00a08cbee9bf0c8cfc3db7dcabd852cd32d130e49460ddc) |
| 13:28 | Buyer trades on the stale advice (first try) | Cover bought (odds 3.75% → 6.46%), but the buyer's Hedera wallet couldn't cover the proof filing's gas reservation, so the swap and filing failed. Topped up with 25 HBAR from the operator wallet | lot 12, HCS #40 |
| 13:31 | The buyer's own stop limit, 5% → 9.5% | Dragged on camera. The slider is the visitor's own limit, and the buyer step sends it | none |
| 13:32 | Buyer trades on the stale advice | At 6.46% the rule allows a reduced trade: **0.43 HBAR**. The zkTLS proof shows the quote was 2,402 s old against a 60 s SLA; it was verified and recorded on Hedera | [swap + proof (Hedera)](https://hashscan.io/testnet/transaction/0x3bdcc38d716f97eb5fb832497edec69d35da9a43053bca6325d1eeb03e2fc193), HCS #41 |
| 13:33 | Hunter bets $2,000 more | Odds 6.46% → **28.92%**; the buyer refuses (`SPREAD_EXCEEDS_MAX_BPS`). Instructed bet, as above | lot 13 |
| 13:33 | Freeze the market | A signed attestation of the verified breach froze the market on watch | [freeze (Sepolia)](https://sepolia.etherscan.io/tx/0xe6d1141c53b3be07ed2761b98a4f63f4e390a9c86ef4afb860997a7ca4aa6540) |
| 13:34 | Settle the week now | Hedera's controller sent the verdict to Sepolia over Chainlink CCIP | [CCIP message](https://ccip.chain.link/msg/0x66212edbc482d715b8929786cdac98dbe1950e78d229f1e6656d125a7d2fa8e9) |
| 13:39 | Pay out cover | Lots 10, 11 and 12, all bought before the breach, paid $1 per $1. Lot 13, bought 55 s after the breach, refused on-chain (`POST_BREACH_SNIPE_REFUSED`) | [lot 12, $500](https://sepolia.etherscan.io/tx/0xe0b48652d1bc843452a4313981492bbc31b4ebeeba714a9de3bde2fe0cffbebf), [lot 11, $416](https://sepolia.etherscan.io/tx/0x56233ceb304d413b8771cfde91e47567a5fb1374f0d3f1862d78c90e605a2d53), [lot 10, $500](https://sepolia.etherscan.io/tx/0xf69e1f0345af663647ea05e582ce07eaddb40bfd07781028d5cbe9cf7460fc51) |

The breach time used for the anti-snipe check is `1796391125` (13:32:05 UTC), the zkTLS notary's signed timestamp. It is the same on Sepolia (`markets(...)`) and on Hedera (`epochs(...)`).

## Check it yourself

```sh
./scripts/review.sh          # steps 3 and 4 read this run's end state from Sepolia and Hedera
```

## What went wrong first, and what changed

The first attempt, on `price-oracle.hazard.eth` at 09:18, ran every step but didn't tell the story:

1. **The hunter's AI held both times.** Its prompt described its job as "pushing credit spreads higher", which the model read as manipulation. The prompt now describes the bet as a forecast that pays only on a proven failure, and the story button's bet is binding and labelled "instructed" when the model would have held.
2. **The payout was pressed before the CCIP verdict arrived** (23 s after dispatch; delivery takes 35 to 60 s). The recorder now waits for the market to read `BREACHED`.
3. **The hosted page crashed for any frozen or breached market:** two cover-price calculations threw on a market with no remaining capacity. Both now return nothing instead.

`price-oracle.hazard.eth` was breached for real in that attempt: zkTLS proof verified, market frozen, [verdict sent over CCIP](https://ccip.chain.link/msg/0xe28aa13337f9925fecac9f868b78680e7d81dc7d2f00a2cee434ac0ecf67afbb). Its pre-breach cover lots were not redeemed.

## Recording

The demo video's footage of this run was captured in headless Chrome at real speed (2880×1800 at 30 fps, never sped up), with every click and step completion logged by time. Judges can replay the same run instantly from the hosted site's "Replay a recorded run".
