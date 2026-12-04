"""Disables TERM_DRIFT_TX filing on live markets without redeploying the verifier.

verifyHederaTxDrift cannot bind a Mirror Node transfer to the operator's own x402 terms (anyone can make a
USDC transfer, or overpay the operator, and then prove it). Until it can, each market's SLA is re-pinned with
a tokenHash no string hashes to, so that path always reverts NotABreach. Every other SLA field is read back
from chain and kept, so stale-data and schema breaches are unaffected.

Usage: python3 script/disable_term_drift.py price-oracle rehearsal-1 rehearsal-2 rehearsal-3
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ens_setup as E  # noqa: E402
import prepare_market as P  # noqa: E402

DISABLED_TOKEN_HASH = "0x" + "00" * 31 + "01"  # no known keccak preimage
SLA_T = "(bytes32,bytes32,bytes32,bytes32,uint256,uint64,bool)"

for label in sys.argv[1:]:
    node = E.namehash(f"{label}.hazard.eth")
    out = E.cast("call", P.VERIFIER, f"slas(bytes32)(bytes32,bytes32,bytes32,bytes32,uint256,uint64,bool)", node, "--rpc-url", P.HEDERA).split()
    out = [t for t in out if not t.startswith("[")]  # cast annotates big numbers, e.g. "10000 [1e4]"
    url_h, schema_h, payee_h, token_h, max_price, staleness, active = out
    if active != "true":
        print(f"{label}: no SLA pinned, skipped")
        continue
    if token_h.lower() == DISABLED_TOKEN_HASH:
        print(f"{label}: already disabled")
        continue
    P.deployer_send(P.VERIFIER, f"pinSla(bytes32,{SLA_T})", node,
                    f"({url_h},{schema_h},{payee_h},{DISABLED_TOKEN_HASH},{max_price},{staleness},true)", rpc=P.HEDERA)
    after = E.cast("call", P.VERIFIER, f"slas(bytes32)(bytes32,bytes32,bytes32,bytes32,uint256,uint64,bool)", node, "--rpc-url", P.HEDERA).split()
    after = [t for t in after if not t.startswith("[")]
    assert after[0] == url_h and after[1] == schema_h and after[5] == staleness and after[3].lower() == DISABLED_TOKEN_HASH, after
    print(f"{label}: TERM_DRIFT disabled (url, schema, staleness unchanged)")
