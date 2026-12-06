#!/usr/bin/env bash
# One-command review: every check a judge can run without an account, a wallet, an API key or a private key.
# Exit 0 only if all pass. Needs Foundry (forge, cast), Node 20+ with npm, curl, python3, and network access to
# public Sepolia and Hedera testnet RPCs, Hedera's mirror node and the hosted demo. Takes about 5 minutes on a fresh clone.
# Spends nothing: every on-chain check is a read (eth_call), never a transaction.
set -u
cd "$(dirname "$0")/.."
fail=0
step() { printf '\n== %s\n' "$1"; }
pass() { printf '  ok    %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; fail=1; }

SEPOLIA=${SEPOLIA_RPC:-https://ethereum-sepolia-rpc.publicnode.com}
HEDERA=${HEDERA_RPC:-https://testnet.hashio.io/api}
HOOK=0x13b78c64dEa00389A698d2b07967AdF76A2E8888
CONTROLLER=0xeF64303D7D1c8c6709c8f11BaB5123A0e6E8EcFC
ENS_RESOLVER=0xdd82401e40bfd78b69e217fd50a65afebf565455
SNIPE_REFUSED=0x8b9076a5   # POST_BREACH_SNIPE_REFUSED()
ENS_DENIED=0x4b27a133      # EACUnauthorizedAccountRoles(uint256,uint256,address)
LOT='lots(uint256)(bytes32,uint32,address,uint256,uint64,bool)'
MARKET='markets(bytes32)(address,bytes32,bytes32,uint32,uint64,uint64,uint16,uint8,uint64,uint8,bytes32,uint256,uint256,uint256,uint256,uint256,uint256)'
EPOCH='epochs(bytes32,uint32)(uint64,uint64,uint8,bool,bytes32,bytes32,bytes32,uint256,address,bytes32)'
# cast prints big numbers with an annotation ("1796391125 [1.796e9]"): keep the first word of a line
field() { sed -n "${1}p" | cut -d' ' -f1; }
revert_data() { grep -o 'data: "0x[0-9a-fA-F]*"' | head -1 | cut -d'"' -f2 | cut -c1-10; }

for tool in forge cast npm curl python3; do
  command -v $tool >/dev/null || { echo "missing $tool: install it first (see README, For judges)"; exit 2; }
done

step "1/5 contract tests (expect 77 passed, 0 failed)"
out=$(cd contracts && forge test 2>&1); rc=$?
echo "$out" | grep -E "^Ran [0-9]+ test suites" | sed 's/^/  /'
[ $rc -eq 0 ] && echo "$out" | grep -qE "[0-9]+ tests passed, 0 failed" && pass "forge test" || bad "forge test (run it in contracts/ to see why)"

step "2/5 app tests (expect 9 pass, 0 fail)"
[ -d app/node_modules ] || (cd app && npm install --no-audit --no-fund >/dev/null 2>&1)
out=$(cd app && npm test 2>&1); rc=$?
echo "$out" | grep -E "^ℹ (tests|pass|fail) " | sed 's/^/  /'
[ $rc -eq 0 ] && pass "npm test" || bad "npm test (run it in app/ to see why)"

step "3/5 a full breach on price-feed.hazard.eth, read from Sepolia (4 December 2026)"
NODE=$(cast namehash price-feed.hazard.eth)
m=$(cast call $HOOK "$MARKET" "$NODE" --rpc-url "$SEPOLIA")
status=$(echo "$m" | field 8); breach_ts=$(echo "$m" | field 9); btype=$(echo "$m" | field 10)
[ "$status" = 3 ] && [ "$btype" = 2 ] && pass "market BREACHED (status 3), breach type STALE_DATA_200 (2), breach time $breach_ts" \
  || bad "market status $status, breach type $btype (expected 3 and 2)"
for lot in 10 11 12; do
  l=$(cast call $HOOK "$LOT" $lot --rpc-url "$SEPOLIA"); bought=$(echo "$l" | field 5); paid=$(echo "$l" | field 6)
  usd=$(( $(echo "$l" | field 4) / 1000000 ))
  [ "$paid" = true ] && [ "$bought" -lt "$breach_ts" ] && pass "lot $lot: \$$usd of cover bought $((breach_ts - bought)) s before the breach, paid" \
    || bad "lot $lot: redeemed=$paid, bought=$bought"
done
l=$(cast call $HOOK "$LOT" 13 --rpc-url "$SEPOLIA"); holder=$(echo "$l" | field 3); bought=$(echo "$l" | field 5)
got=$(cast call $HOOK 'redeemBreachLot(uint256)' 13 --from "$holder" --rpc-url "$SEPOLIA" 2>&1 | revert_data)
[ "$got" = $SNIPE_REFUSED ] && [ "$bought" -ge "$breach_ts" ] && pass "lot 13: \$2,000 bought $((bought - breach_ts)) s after the breach, redeeming it reverts POST_BREACH_SNIPE_REFUSED" \
  || bad "lot 13: expected revert $SNIPE_REFUSED, got '${got:-none}'"
got=$(cast call $ENS_RESOLVER 'setText(bytes32,string,string)' "$(cast namehash price-oracle.hazard.eth)" agent.sla.hash forged \
  --from 0xE05Dc8531E7db5EfdaAF70dFf28f35C335f7730d --rpc-url "$SEPOLIA" 2>&1 | revert_data)
[ "$got" = $ENS_DENIED ] && pass "the operator can't rewrite its own SLA record on ENS (EACUnauthorizedAccountRoles)" || bad "ENS self-rating: got '${got:-none}'"
# fleet pruning: each breached name links to its successor, and hazard.eth's fleet list holds only live agents
succ=$(cast call $ENS_RESOLVER "text(bytes32,string)(string)" "$(cast namehash price-oracle.hazard.eth)" agent.successor --rpc-url "$SEPOLIA")
succ2=$(cast call $ENS_RESOLVER "text(bytes32,string)(string)" "$(cast namehash price-feed.hazard.eth)" agent.successor --rpc-url "$SEPOLIA")
fleet=$(cast call $ENS_RESOLVER "text(bytes32,string)(string)" "$(cast namehash hazard.eth)" fleet.active --rpc-url "$SEPOLIA")
[ "$succ" = '"price-feed.hazard.eth"' ] && [ "$succ2" = '"oracle.hazard.eth"' ] && [ "$fleet" = '"buyer.hazard.eth,hunter.hazard.eth,oracle-v3.hazard.eth,hbar-rate.hazard.eth,base-gas.hazard.eth"' ] \
  && pass "ENS fleet: breached price-oracle -> price-feed -> oracle; fleet.active lists only live suppliers (oracle-v3, hbar-rate, base-gas)" || bad "ENS fleet: succ=$succ succ2=$succ2 fleet=$fleet"

# v2 hook (sell-back): deployed with the new code, and a real sell-back on oracle-v2b emitted CoverSoldBack
HOOK2=0x6C529693A8A22043E839a3c5a4eC3a23E4D00888
code=$(cast code $HOOK2 --rpc-url "$SEPOLIA")
sold=$(cast receipt 0x1ef58a5801b1759e920d7b7d3f2d06b49b04b5e9da98b14da6bbdc29b2f890be --rpc-url "$SEPOLIA" --json 2>/dev/null \
  | python3 -c "import json,sys; r=json.load(sys.stdin); print(sum(1 for l in r['logs'] if l['topics'][0]=='$(cast sig-event 'CoverSoldBack(uint256,bytes32,address,uint256,uint256,uint256)')'))" 2>/dev/null)
echo "$code" | grep -q "$(cast sig 'sellBackCover(uint256,uint256,uint256)' | cut -c3-)" && [ "${sold:-0}" = 1 ] \
  && pass "v2 hook $HOOK2 has sell-back, and a live sell-back on oracle-v2b emitted CoverSoldBack" || bad "v2 sell-back: code or event missing (sold=$sold)"
# self-healing: oracle-v2 was breached on v2, retired by the site's scoped key, and points to its successor
st=$(cast call $HOOK2 "currentSpreadBps(bytes32)(uint16)" "$(cast namehash oracle-v2.hazard.eth)" --rpc-url "$SEPOLIA" | cut -d" " -f1)
s3=$(cast call $ENS_RESOLVER "text(bytes32,string)(string)" "$(cast namehash oracle-v2.hazard.eth)" agent.successor --rpc-url "$SEPOLIA")
[ "$st" = 10000 ] && [ "$s3" = '"oracle-v2b.hazard.eth"' ] \
  && pass "self-healing: oracle-v2 BREACHED on v2 and retired in ENS, successor oracle-v2b" || bad "self-healing: odds=$st successor=$s3"

# v3: sell-back hold and fee in the live hook; a supplier Hazard does not run, insured with its own terms and pinned extraction
HOOK3=0x50b7093cee7227A690579616a726868C8F604888
VER3=0x884E3f049262ee9B9973abb61B9462A8f8E6FedB
hold=$(cast call $HOOK3 "SELLBACK_MIN_HOLD()(uint64)" --rpc-url "$SEPOLIA" | cut -d" " -f1)
[ "$hold" = 600 ] && pass "v3 hook $HOOK3: sell-back needs a 10-minute hold (and keeps 5% for underwriters)" || bad "v3 hold: $hold"
RN=$(cast namehash hbar-rate.hazard.eth)
stale=$(cast call $VER3 "slas(bytes32)(bytes32,bytes32,bytes32,bytes32,uint256,uint64,bool)" $RN --rpc-url "$HEDERA" | sed -n 6p | cut -d" " -f1)
pin=$(cast call $VER3 "providerHashOf(bytes32)(bytes32)" $RN --rpc-url "$HEDERA")
want=$(cast keccak "$(cast from-utf8 0xf74cf018ff537befc385947fe1f2446e72c76b39e1629866c435f4af5d8eba1e)")
[ "$stale" = 3900 ] && [ "$pin" = "$want" ] \
  && pass "third-party supplier: hbar-rate.hazard.eth insures Hedera's HBAR/USD rate (3,900 s SLA, extraction pinned); its real zkTLS proof is checked in forge test" || bad "hbar-rate: staleness=$stale pin=$pin"

GN=$(cast namehash base-gas.hazard.eth)
gpin=$(cast call $VER3 "providerHashOf(bytes32)(bytes32)" $GN --rpc-url "$HEDERA")
gwant=$(cast keccak "$(cast from-utf8 0x3eeb9753c7872a6fed67529e1c39dbb0653059c7c3de2f5adc680fed2f7ca993)")
gschema=$(cast call $VER3 "slas(bytes32)(bytes32,bytes32,bytes32,bytes32,uint256,uint64,bool)" $GN --rpc-url "$HEDERA" | sed -n 2p)
[ "$gpin" = "$gwant" ] && [ "$gschema" = "$(cast keccak gas_price)" ] \
  && pass "real paid x402 API: base-gas.hazard.eth insures Vibe Springs (Base mainnet) against the response type its listing advertises (gas_price, extraction pinned); its paid-response proof is checked in forge test" || bad "base-gas: pin=$gpin schema=$gschema"

# on-chain guardrail: the buyer's swaps go through HazardSpendGuard, which enforces the owner's limits and the signed odds
GUARD=0x963E38dfb5a9732F923865feF6C6273dDB4f1A65
gsup=$(cast call $GUARD "supplier()(bytes32)" --rpc-url "$HEDERA")
gfull=$(cast call $GUARD "allowedAt(uint16)(uint256)" 180 --rpc-url "$HEDERA" | cut -d" " -f1)
gmid=$(cast call $GUARD "allowedAt(uint16)(uint256)" 646 --rpc-url "$HEDERA" | cut -d" " -f1)
gtop=$(cast call $GUARD "allowedAt(uint16)(uint256)" 950 --rpc-url "$HEDERA" | cut -d" " -f1)
gok=$(cast receipt 0xa618f841fd8f6fb28e9d83aab765efa04e820e003ab5bf57bbe412cf82f048b3 status --rpc-url "$HEDERA" 2>/dev/null | cut -d" " -f1)
gno=$(cast receipt 0xe8cba72f86c520881b07e5761f1c56b04c4aa7dff528ee05ff2fe6ce51ae3e6a status --rpc-url "$HEDERA" 2>/dev/null | cut -d" " -f1)
[ "$gsup" = "$(cast namehash oracle-v3.hazard.eth)" ] && [ "$gfull" = 100000000 ] && [ "$gmid" = 43420000 ] && [ "$gtop" = 0 ] && [ "$gok" = true ] && [ "$gno" = false ] \
  && pass "on-chain guardrail: HazardSpendGuard allows 1 HBAR at 1.80% odds, 0.4342 at 6.46%, nothing at 9.5%; an allowed swap succeeded and a 1.5 HBAR swap was refused on Hedera" || bad "guard: supplier=$gsup full=$gfull mid=$gmid top=$gtop ok=$gok no=$gno"

step "4/5 the same breach on Hedera: recorded, then sent over CCIP"
e=$(cast call $CONTROLLER "$EPOCH" "$NODE" 1 --rpc-url "$HEDERA")
h_ts=$(echo "$e" | field 2); h_type=$(echo "$e" | field 3); sent=$(echo "$e" | field 4)
[ "$h_ts" = "$breach_ts" ] && [ "$h_type" = 2 ] && [ "$sent" = true ] \
  && pass "Hedera epoch: same breach time ($h_ts) and type, verdict dispatched over CCIP" || bad "Hedera epoch: ts=$h_ts type=$h_type dispatched=$sent"
seq=$(curl -s -m 20 "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716623/messages?limit=1&order=desc" \
  | python3 -c 'import json,sys; m=json.load(sys.stdin)["messages"]; print(m[0]["sequence_number"] if m else 0)' 2>/dev/null)
[ "${seq:-0}" -gt 0 ] && pass "HCS audit log 0.0.11716623 has $seq messages" || bad "HCS audit log unreadable"
# the buyer agent (W2) rated the breached supplier, ERC-8004 agent #211, on Hedera's ReputationRegistry
fb=$(cast call 0x8004B663056A597Dffe9eCcC1965A193B7388713 "readFeedback(uint256,address,uint64)(int128,uint8,string,string,bool)" \
  211 0x1b46489e6d6418F902ba985aEAfE25f061043919 1 --rpc-url "$HEDERA" 2>/dev/null | tr '\n' ' ')
[ "$fb" = '0 0 "breach" "stale-data-200" false ' ] && pass "ERC-8004 reputation: the buyer rated supplier #211 0 (breach, stale-data-200)" || bad "ERC-8004 feedback: got '${fb:-none}'"

step "5/5 the hosted demo"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' https://hazard-cds.fly.dev/api/health)
[ "$code" = 200 ] && pass "https://hazard-cds.fly.dev is up" || bad "demo health returned $code"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' "https://hazard-cds.fly.dev/oracle/v1/quote?pair=HBAR-SAUCE")
[ "$code" = 402 ] && pass "the insured oracle asks for payment over x402 (HTTP 402)" || bad "oracle quote returned $code (expected 402)"
live=$(curl -s -m 30 https://hazard-cds.fly.dev/api/state | python3 -c 'import json,sys; m=json.load(sys.stdin)["interactiveMarket"]; print(m["ensName"], m["status"], m["currentSpreadBps"])' 2>/dev/null)
[ -n "$live" ] && pass "live market: $live (name, status, odds in basis points)" || bad "demo state unreadable"

if [ $fail -eq 0 ]; then printf '\nALL CHECKS PASSED\n'; else printf '\nSOME CHECKS FAILED (see FAIL lines above)\n'; fi
exit $fail
