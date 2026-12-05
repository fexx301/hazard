#!/usr/bin/env python3
"""After a market's week settles, the buyer agent rates its data supplier on the ERC-8004 ReputationRegistry (Hedera Testnet).

The verdict is read from the chain, never typed in: the controller's epoch record says whether the week settled clean
or breached, and for a breach the type, the notary's breach time and the CCIP message that carried the verdict.
Breached -> value 0 (of 100), tag1 "breach", tag2 the breach type. Clean -> value 100, tag1 "clean".
The rater is the buyer's own desk wallet (W2): ERC-8004 refuses feedback from the agent's owner, and W2 is the agent
that paid for the data. The supplier is agent #211 (the price oracle service behind every hazard market).

Usage: python3 script/erc8004_feedback.py price-feed [--send]     (without --send it only simulates)
"""
import base64, json, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ens_setup as E  # noqa: E402  (namehash, desk keys with redaction)

HEDERA = "https://testnet.hashio.io/api"
REPUTATION = "0x8004B663056A597Dffe9eCcC1965A193B7388713"  # ERC-8004 ReputationRegistry v2.0.0, linked to IdentityRegistry 0x8004A818...BD9e
CONTROLLER = "0xeF64303D7D1c8c6709c8f11BaB5123A0e6E8EcFC"
SUPPLIER_AGENT_ID = 211  # deployments/erc8004-hedera.json: price-oracle
ORACLE_URL = "https://hazard-cds.fly.dev/oracle/v1/quote?pair=HBAR-SAUCE"
BREACH_TAGS = {1: "term-drift-tx", 2: "stale-data-200", 3: "schema-violation-200"}
OUT = HERE.parent / "deployments" / "erc8004-feedback.json"
SIG = "giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32)"


def cast(*args):
    r = subprocess.run(["cast", *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit((r.stderr or r.stdout)[:400])
    return r.stdout.strip()


def feedback_for(label, epoch_id=1):
    name = f"{label}.{E.ROOT_LABEL}.eth"
    node = E.namehash(name)
    rec = cast("call", CONTROLLER, "epochs(bytes32,uint32)(uint64,uint64,uint8,bool,bytes32,bytes32,bytes32,uint256,address,bytes32)",
               node, str(epoch_id), "--rpc-url", HEDERA).splitlines()
    breach_ts, breach_type, settled, ccip = int(rec[1].split()[0]), int(rec[2]), rec[3] == "true", rec[9]
    if not settled:
        raise SystemExit(f"{name} epoch {epoch_id} has not settled yet: nothing to rate")
    breached = breach_ts > 0 and breach_type in BREACH_TAGS
    detail = {
        "market": name, "supplierAgentId": SUPPLIER_AGENT_ID, "epoch": epoch_id,
        "verdict": "BREACHED" if breached else "CLEAN",
        "source": f"HazardEpochController {CONTROLLER} epochs({node},{epoch_id}) on Hedera Testnet",
    }
    if breached:
        detail |= {"breachType": BREACH_TAGS[breach_type], "breachNotaryTs": breach_ts, "ccipMessageId": ccip}
    doc = json.dumps(detail, separators=(",", ":"), sort_keys=True)
    args = [str(SUPPLIER_AGENT_ID), "0" if breached else "100", "0", "breach" if breached else "clean",
            BREACH_TAGS[breach_type] if breached else "", ORACLE_URL,
            "data:application/json;base64," + base64.b64encode(doc.encode()).decode(), cast("keccak", doc)]
    return name, detail, args


if __name__ == "__main__":
    label, send = sys.argv[1], "--send" in sys.argv
    name, detail, args = feedback_for(label)
    key = E._desk_key("BUYER_LP")
    rater = cast("wallet", "address", "--private-key", key)
    print(f"{name}: {detail['verdict']}" + (f" ({detail['breachType']}, notary ts {detail['breachNotaryTs']})" if "breachType" in detail else ""))
    cast("call", REPUTATION, SIG, *args, "--from", rater, "--rpc-url", HEDERA)  # simulate first: reverts here change nothing
    print(f"  simulation ok from the buyer's wallet {rater}")
    if not send:
        raise SystemExit("  (simulated only; add --send to write it)")
    r = subprocess.run(["cast", "send", REPUTATION, SIG, *args, "--rpc-url", HEDERA, "--private-key", key, "--json"], capture_output=True, text=True)
    if r.returncode != 0 or json.loads(r.stdout)["status"] != "0x1":
        raise SystemExit("giveFeedback failed: " + (r.stderr or r.stdout)[:300].replace(key, "<key>"))
    tx = json.loads(r.stdout)["transactionHash"]
    index = int(cast("call", REPUTATION, "getLastIndex(uint256,address)(uint64)", str(SUPPLIER_AGENT_ID), rater, "--rpc-url", HEDERA).split()[0])
    state = json.loads(OUT.read_text()) if OUT.exists() else {"registry": REPUTATION, "chainId": 296, "feedback": []}
    state["feedback"].append({"market": name, "supplierAgentId": SUPPLIER_AGENT_ID, "rater": rater, "index": index, "tx": tx, **detail})
    OUT.write_text(json.dumps(state, indent=2) + "\n")
    print(f"  written: feedback #{index}, tx {tx}")
