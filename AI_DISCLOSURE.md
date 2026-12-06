# AI tooling disclosure

Written by me, Fexx, the builder of Hazard.

- Claude Code (Claude Opus) wrote the on-chain lane: contracts, Foundry tests, deploy and ENS scripts. It also wrote much of the off-chain lane in the last two days (the demo server, the spend-guard path, the zkTLS capture scripts, the npm packages, the docs) and assembled the demo video.
- Google Gemini (agy), which I drove interactively, wrote parts of the off-chain lane (agents, SDK, web app) on the first day.
- Claude Haiku runs inside the product: it writes the buyer agent's trade proposal and the hunter agent's buy, hold and sell-back decisions; hard-coded rules and an on-chain guard cap what it can do.
- Hedera's public agent skills (hedera-dev/hedera-skills) and the hedera-docs MCP were used as reference documentation; no example files were copied in.
- I designed the system, approved every interface, and ran or authorised every deployment and transaction.
- Demo video: built with HyperFrames (HTML to video) by Claude Code. The narration is my own recorded voice, not text-to-speech. Every app and explorer shot is a real screen capture at real speed; the cursor and click sounds are an overlay marking where the real clicks happened (the recordings were headless). There is no music.
