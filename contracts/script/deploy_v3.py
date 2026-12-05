#!/usr/bin/env python3
"""Deploy the v3 contract set beside v1 and v2, which stay live and untouched (their markets and recorded runs keep working).

  Sepolia: HazardHook v3 via DeploySepolia.s.sol (reusing hzUSD); HazardEnsResolver v3 reading it
  Hedera:  HazardBreachVerifier v3 (pinned extraction per supplier) + HazardEpochController v3 (epoch window check),
           wired to each other and to the v3 hook; controller funded for CCIP fees
Idempotent: every address is recorded in deployments/sepolia-v3.json and skipped on re-run.

Usage: python3 script/deploy_v3.py
"""
import json, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import ens_setup as E  # noqa: E402  (deployer key via E.ENV, redaction)

OUT = ROOT / "deployments" / "sepolia-v3.json"
V1 = json.loads((ROOT / "deployments" / "sepolia.json").read_text())
SHARED = json.loads((ROOT.parent / "shared" / "deployments.json").read_text())
SEPOLIA = "https://sepolia.gateway.tenderly.co"
HEDERA = "https://testnet.hashio.io/api"
KEY = E.ENV["ETH_PRIVATE_KEY"]
WATCH_ATTESTER = "0xf341968A35060A0FC44C57f0c28363C4aA7B185F"
RECLAIM_ATTESTOR = "0x244897572368Eadf65bfBc5aec98D8e5443a9072"  # the Reclaim witness every proof so far was signed by
HEDERA_CCIP_ROUTER = "0x802C5F84eAD128Ff36fD6a3f8a418e339f467Ce4"
HEDERA_BNM = "0xF8238FD7Dd2bEbEDaa65c3974175d98e6110bEb1"
SEPOLIA_SELECTOR = "16015286601757825753"
CONTROLLER_FEES_HBAR = 30


def run(cmd, env=None):
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT, env=env or E.ENV)
    if r.returncode != 0:
        raise SystemExit(f"failed: {' '.join(cmd[:3])}: " + (r.stderr or r.stdout)[-700:].replace(KEY, "<key>"))
    return r.stdout


def send(to, sig, *args, rpc, value=None):
    cmd = ["cast", "send", to, sig, *args, "--rpc-url", rpc, "--private-key", KEY, "--json"]
    if value:
        cmd += ["--value", value]
    rec = json.loads(run(cmd))
    if rec["status"] != "0x1":
        raise SystemExit(f"{sig} reverted: {rec['transactionHash']}")
    print(f"  ok {sig.split('(')[0]} {rec['transactionHash']}")


def call(to, sig, *args, rpc):
    return run(["cast", "call", to, sig, *args, "--rpc-url", rpc]).strip()


def create(contract, rpc, *args):
    out = run(["forge", "create", contract, "--rpc-url", rpc, "--broadcast", "--private-key", KEY, "--constructor-args", *args])
    return [l.split()[-1] for l in out.splitlines() if "Deployed to" in l][0]


s = json.loads(OUT.read_text()) if OUT.exists() else {"chainId": 11155111, "note": "v3 set; v1 (sepolia.json) and v2 (sepolia-v2.json) stay live", "hzUSD": V1["hzUSD"]}
save = lambda: OUT.write_text(json.dumps(s, indent=2) + "\n")

if "HazardHook" not in s:
    r = subprocess.run(["forge", "script", "script/DeploySepolia.s.sol", "--rpc-url", SEPOLIA, "--broadcast", "--skip-simulation", "--slow",
                        "--private-key", KEY], capture_output=True, text=True, cwd=ROOT, env=dict(E.ENV, HZUSD=V1["hzUSD"]))
    if r.returncode != 0:
        raise SystemExit("hook deploy failed: " + (r.stderr or r.stdout)[-800:].replace(KEY, "<key>"))
    for line in r.stdout.splitlines():
        for name in ("HazardHook", "BREACH", "HazardCoverRouter"):
            if line.strip().startswith(name + " "):
                s[name] = line.split()[-1]
    save()
    print(f"  HazardHook v3 {s['HazardHook']}")
hook = s["HazardHook"]
assert call(hook, "poolInitialized()(bool)", rpc=SEPOLIA) == "true", "pool not initialized"
assert call(hook, "SELLBACK_MIN_HOLD()(uint64)", rpc=SEPOLIA).split()[0] == "600", "not the v3 hook"

if "hazardEnsResolver" not in s:
    s["hazardEnsResolver"] = create("src/sepolia/HazardEnsResolver.sol:HazardEnsResolver", SEPOLIA, hook,
                                    SHARED["sepolia"]["ensPermissionedResolver"], SHARED["services"]["ensGatewayUrl"], SHARED["services"]["ensGatewaySigner"])
    save()
    print(f"  HazardEnsResolver v3 {s['hazardEnsResolver']}")
if "hederaController" not in s:
    s["hederaController"] = create("src/hedera/HazardEpochController.sol:HazardEpochController", HEDERA, HEDERA_CCIP_ROUTER, HEDERA_BNM, SEPOLIA_SELECTOR)
    save()
    print(f"  HazardEpochController v3 {s['hederaController']}")
ctrl = s["hederaController"]
if "hederaBreachVerifier" not in s:
    s["hederaBreachVerifier"] = create("src/hedera/HazardBreachVerifier.sol:HazardBreachVerifier", HEDERA, ctrl, RECLAIM_ATTESTOR)
    save()
    print(f"  HazardBreachVerifier v3 {s['hederaBreachVerifier']}")
ver = s["hederaBreachVerifier"]

# wiring, each step checked first so a re-run sends nothing twice
if call(ctrl, "sepoliaReceiver()(address)", rpc=HEDERA).lower() != hook.lower():
    send(ctrl, "setSepoliaReceiver(address)", hook, rpc=HEDERA)
if call(ctrl, "breachRecorder()(address)", rpc=HEDERA).lower() != ver.lower():
    send(ctrl, "setBreachRecorder(address)", ver, rpc=HEDERA)
if call(ctrl, "receiverGasLimit()(uint256)", rpc=HEDERA).split()[0] != "2000000":
    send(ctrl, "setGasLimits(uint256,uint256)", "1000000", "2000000", rpc=HEDERA)
if call(ver, "sink()(address)", rpc=HEDERA).lower() != ctrl.lower():
    send(ver, "setSink(address)", ctrl, rpc=HEDERA)
if call(hook, "hederaController()(address)", rpc=SEPOLIA).lower() != ctrl.lower():
    send(hook, "setHederaController(address)", ctrl, rpc=SEPOLIA)
if call(hook, "watchAttester()(address)", rpc=SEPOLIA).lower() != WATCH_ATTESTER.lower():
    send(hook, "setWatchAttester(address)", WATCH_ATTESTER, rpc=SEPOLIA)
if float(run(["cast", "balance", ctrl, "--rpc-url", HEDERA, "--ether"]).strip()) < CONTROLLER_FEES_HBAR - 1:
    send(ctrl, "fundFees()", rpc=HEDERA, value=f"{CONTROLLER_FEES_HBAR}ether")
s["wired"] = True
save()
print(json.dumps(s, indent=2))
