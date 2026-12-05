#!/usr/bin/env python3
"""Deploy the v2 contract set beside v1, which stays untouched (its markets and the 4 December run keep working).

  Sepolia: HazardHook v2 (sell-back) via DeploySepolia.s.sol, reusing hzUSD; HazardEnsResolver v2 reading the v2 hook
  Hedera:  HazardEpochController v2, sending verdicts to the v2 hook; breaches recorded by the existing verifier
  Wiring:  hook <- controller, hook watch attester = v1's, controller gas limits = v1's
Idempotent: every address is recorded in deployments/sepolia-v2.json and skipped on re-run.
The switch (verifier sink -> v2 controller, app config) is a separate, deliberate step: `deploy_v2.py switch`.

Usage: python3 script/deploy_v2.py [deploy|switch]
"""
import json, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import ens_setup as E  # noqa: E402  (deployer key via E.ENV, redaction, Sepolia RPC)

OUT = ROOT / "deployments" / "sepolia-v2.json"
V1 = json.loads((ROOT / "deployments" / "sepolia.json").read_text())
SHARED = json.loads((ROOT.parent / "shared" / "deployments.json").read_text())
SEPOLIA = "https://sepolia.gateway.tenderly.co"
HEDERA = "https://testnet.hashio.io/api"
KEY = E.ENV["ETH_PRIVATE_KEY"]
WATCH_ATTESTER = "0xf341968A35060A0FC44C57f0c28363C4aA7B185F"  # v1 hook's, used by the demo server's freeze step
VERIFIER = V1["hederaBreachVerifier"]
HEDERA_CCIP_ROUTER = "0x802C5F84eAD128Ff36fD6a3f8a418e339f467Ce4"
HEDERA_BNM = "0xF8238FD7Dd2bEbEDaa65c3974175d98e6110bEb1"
SEPOLIA_SELECTOR = "16015286601757825753"


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT, env=E.ENV, **kw)
    if r.returncode != 0:
        raise SystemExit(f"failed: {' '.join(cmd[:3])}: " + (r.stderr or r.stdout)[-600:].replace(KEY, "<key>"))
    return r.stdout


def send(to, sig, *args, rpc, value=None):
    cmd = ["cast", "send", to, sig, *args, "--rpc-url", rpc, "--private-key", KEY, "--json"]
    if value:
        cmd += ["--value", value]
    rec = json.loads(run(cmd))
    if rec["status"] != "0x1":
        raise SystemExit(f"{sig} reverted: {rec['transactionHash']}")
    print(f"  ok {sig.split('(')[0]} {rec['transactionHash']}")
    return rec["transactionHash"]


def call(to, sig, *args, rpc):
    return run(["cast", "call", to, sig, *args, "--rpc-url", rpc]).strip()


def load():
    return json.loads(OUT.read_text()) if OUT.exists() else {"chainId": 11155111, "note": "v2 set (sell-back); v1 in sepolia.json stays live and untouched", "hzUSD": V1["hzUSD"]}


def save(s):
    OUT.write_text(json.dumps(s, indent=2) + "\n")


def deploy():
    s = load()
    if "HazardHook" not in s:
        # Sepolia's gas pricing makes forge's simulation ~5x too low: skip it and use the node's estimates
        env = dict(E.ENV, HZUSD=V1["hzUSD"])
        r = subprocess.run(["forge", "script", "script/DeploySepolia.s.sol", "--rpc-url", SEPOLIA, "--broadcast", "--skip-simulation",
                            "--slow", "--private-key", KEY], capture_output=True, text=True, cwd=ROOT, env=env)
        if r.returncode != 0:
            raise SystemExit("hook deploy failed: " + (r.stderr or r.stdout)[-800:].replace(KEY, "<key>"))
        for line in r.stdout.splitlines():
            for name in ("HazardHook", "BREACH", "HazardCoverRouter"):
                if line.strip().startswith(name + " "):
                    s[name] = line.split()[-1]
        if "HazardHook" not in s:
            raise SystemExit("hook deployed but address not found in output:\n" + r.stdout[-800:])
        save(s)
        print(f"  HazardHook v2 {s['HazardHook']}")
    hook = s["HazardHook"]
    assert call(hook, "poolInitialized()(bool)", rpc=SEPOLIA) == "true", "pool not initialized"

    if "hazardEnsResolver" not in s:
        out = run(["forge", "create", "src/sepolia/HazardEnsResolver.sol:HazardEnsResolver", "--rpc-url", SEPOLIA, "--broadcast",
                   "--private-key", KEY, "--constructor-args", hook, SHARED["sepolia"]["ensPermissionedResolver"],
                   SHARED["services"]["ensGatewayUrl"], SHARED["services"]["ensGatewaySigner"]])
        s["hazardEnsResolver"] = [l.split()[-1] for l in out.splitlines() if "Deployed to" in l][0]
        save(s)
        print(f"  HazardEnsResolver v2 {s['hazardEnsResolver']}")

    if "hederaController" not in s:
        out = run(["forge", "create", "src/hedera/HazardEpochController.sol:HazardEpochController", "--rpc-url", HEDERA, "--broadcast",
                   "--private-key", KEY, "--constructor-args", HEDERA_CCIP_ROUTER, HEDERA_BNM, SEPOLIA_SELECTOR])
        s["hederaController"] = [l.split()[-1] for l in out.splitlines() if "Deployed to" in l][0]
        save(s)
        print(f"  HazardEpochController v2 {s['hederaController']}")
    ctrl = s["hederaController"]

    # wiring (each step checked first, so a re-run sends nothing twice)
    if call(ctrl, "sepoliaReceiver()(address)", rpc=HEDERA).lower() != hook.lower():
        send(ctrl, "setSepoliaReceiver(address)", hook, rpc=HEDERA)
    if call(ctrl, "breachRecorder()(address)", rpc=HEDERA).lower() != VERIFIER.lower():
        send(ctrl, "setBreachRecorder(address)", VERIFIER, rpc=HEDERA)
    if call(ctrl, "receiverGasLimit()(uint256)", rpc=HEDERA).split()[0] != "2000000":
        send(ctrl, "setGasLimits(uint256,uint256)", "1000000", "2000000", rpc=HEDERA)
    if call(hook, "hederaController()(address)", rpc=SEPOLIA).lower() != ctrl.lower():
        send(hook, "setHederaController(address)", ctrl, rpc=SEPOLIA)
    if call(hook, "watchAttester()(address)", rpc=SEPOLIA).lower() != WATCH_ATTESTER.lower():
        send(hook, "setWatchAttester(address)", WATCH_ATTESTER, rpc=SEPOLIA)
    s["wired"] = True
    save(s)
    print(json.dumps(s, indent=2))


if __name__ == "__main__":
    {"deploy": deploy}[sys.argv[1] if len(sys.argv) > 1 else "deploy"]()
