#!/usr/bin/env python3
"""Deploy HazardSpendGuard on Hedera testnet: the buyer agent's swaps go through it, and it enforces the owner's limits
and the market's odds on-chain (see src/hedera/HazardSpendGuard.sol).

  owner      = deployer (sets limits, pauses, revokes the agent)
  agent      = BUYER_LP desk (the buyer agent's Hedera EVM key)
  oddsSigner = Hazard's ENS gateway signer (signs the hook's live odds)
  limits     = 1 HBAR per trade at full size, 20 HBAR a day, full size below 2.5% odds, refused at 9.5%
  supplier   = oracle-v3.hazard.eth

Idempotent: recorded in deployments/hedera-guard.json. Usage: python3 script/deploy_guard.py [supplier-label]
"""
import json, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import ens_setup as E  # noqa: E402

OUT = ROOT / "deployments" / "hedera-guard.json"
SHARED = json.loads((ROOT.parent / "shared" / "deployments.json").read_text())
NET = json.loads((ROOT.parent / "shared" / "interfaces.json").read_text())["networks"]["hederaTestnet"]
HEDERA = "https://testnet.hashio.io/api"
KEY = E.ENV["ETH_PRIVATE_KEY"]
TINYBAR = 10**8
LIMITS = dict(maxPerTrade=1 * TINYBAR, dailyCap=20 * TINYBAR, fullSizeBelowBps=250, maxOddsBps=950)
supplier_label = sys.argv[1] if len(sys.argv) > 1 else "oracle-v3"


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT, env=E.ENV)
    if r.returncode != 0:
        raise SystemExit(f"failed: {' '.join(cmd[:3])}: " + (r.stderr or r.stdout)[-700:].replace(KEY, "<key>"))
    return r.stdout


def call(sig, *args):
    return run(["cast", "call", s["guard"], sig, *args, "--rpc-url", HEDERA]).strip()


desks = dict(l.split("=", 1) for l in (Path.home() / ".config/hazard/desks.env").read_text().splitlines() if "=" in l and not l.startswith("#"))
agent = desks["BUYER_LP_ADDRESS"].strip()
signer = SHARED["services"]["ensGatewaySigner"]
owner = run(["cast", "wallet", "address", "--private-key", KEY]).strip()

s = json.loads(OUT.read_text()) if OUT.exists() else {"chainId": 296}
if "guard" not in s:
    out = run(["forge", "create", "src/hedera/HazardSpendGuard.sol:HazardSpendGuard", "--rpc-url", HEDERA, "--broadcast",
               "--private-key", KEY, "--constructor-args", NET["saucerswapV1Router"], NET["whbarEvmAddress"],
               NET["sauceEvmAddress"], owner, agent, signer])
    s["guard"] = [l.split()[-1] for l in out.splitlines() if "Deployed to" in l][0]
    s.update(owner=owner, agent=agent, oddsSigner=signer)
    OUT.write_text(json.dumps(s, indent=2) + "\n")
    print("  HazardSpendGuard", s["guard"])

node = E.namehash(f"{supplier_label}.{E.ROOT_LABEL}.eth")
if call("supplier()(bytes32)") != node or call("maxOddsBps()(uint16)").split()[0] != str(LIMITS["maxOddsBps"]):
    run(["cast", "send", s["guard"], "setLimits(bytes32,uint256,uint256,uint16,uint16)", node, str(LIMITS["maxPerTrade"]),
         str(LIMITS["dailyCap"]), str(LIMITS["fullSizeBelowBps"]), str(LIMITS["maxOddsBps"]), "--rpc-url", HEDERA,
         "--private-key", KEY, "--gas-limit", "300000"])
s.update(supplier=f"{supplier_label}.{E.ROOT_LABEL}.eth", supplierNode=node, limits=LIMITS)
OUT.write_text(json.dumps(s, indent=2) + "\n")
print(json.dumps({k: s[k] for k in ("guard", "owner", "agent", "oddsSigner", "supplier", "limits")}, indent=2))
print("on-chain: supplier", call("supplier()(bytes32)") == node, "| allowedAt(180) tinybars", call("allowedAt(uint16)(uint256)", "180"))
