#!/usr/bin/env python3
"""Register the three Hazard agents in the ERC-8004 IdentityRegistry on Hedera Testnet (chain 296).
agentURI is an on-chain data: URI (ERC-8004 registration-v1 JSON). Records the token ids in deployments/erc8004-hedera.json."""
import base64, json, subprocess
from pathlib import Path

RPC = "https://testnet.hashio.io/api"
REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e"
OUT = Path(__file__).resolve().parent.parent / "deployments" / "erc8004-hedera.json"
AGENTS = {
    "price-oracle": "Paid HBAR/SAUCE fair-value and execution-sizing oracle, insured by a Hazard credit default swap market.",
    "buyer": "Trading agent that sizes SaucerSwap trades from the live Hazard credit spread of its data supplier.",
    "hunter": "Canary hunter that prices supplier degradation early by buying BREACH cover; cannot profit from causing failures.",
}
env = {}
for line in (Path.home() / ".config/hazard/deployer.env").read_text().splitlines():
    if "=" in line and not line.startswith("#"):
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip()
KEY = env["DEPLOYER_PRIVATE_KEY"]

state = json.loads(OUT.read_text()) if OUT.exists() else {"registry": REGISTRY, "chainId": 296, "agents": {}}
for label, desc in AGENTS.items():
    if label in state["agents"]:
        continue
    reg = {
        "type": "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
        "name": f"{label}.hazard.eth",
        "description": desc,
        "endpoints": [{"name": "ENS", "endpoint": f"{label}.hazard.eth"}],
        "supportedTrust": ["reputation"],
    }
    uri = "data:application/json;base64," + base64.b64encode(json.dumps(reg, separators=(",", ":")).encode()).decode()
    r = subprocess.run(["cast", "send", REGISTRY, "register(string)", uri, "--rpc-url", RPC, "--json", "--private-key", KEY],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"{label}: " + r.stderr[:300].replace(KEY, "<key>"))
    rec = json.loads(r.stdout)
    # ERC-721 Transfer(from=0, to, tokenId) from the registry
    tid = next(int(l["topics"][3], 16) for l in rec["logs"]
               if l["address"].lower() == REGISTRY.lower() and len(l["topics"]) == 4
               and l["topics"][0] == "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")
    state["agents"][label] = {"agentId": tid, "ens": f"{label}.hazard.eth", "tx": rec["transactionHash"]}
    OUT.write_text(json.dumps(state, indent=2) + "\n")
    print(label, tid, rec["transactionHash"])
