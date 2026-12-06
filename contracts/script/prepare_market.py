#!/usr/bin/env python3
"""Prepare a complete, real Hazard market under <label>.hazard.eth, ready for the live demo story.

  ENS:     subname + protocol-locked records + operator discovery grants      (deployer, via ens_setup.py)
  Sepolia: registerMarket from W1 (operator, $4,500 bond) + W2 senior deposit ($2,000)
  Hedera:  pinSla on the breach verifier (oracle URL, 60 s staleness) + openEpoch(agent, 1, now + EPOCH_HOURS)
           + top up the controller's CCIP fee balance

Usage: python3 script/prepare_market.py rehearsal-1 [rehearsal-2 ...]
Rehearse on these, never on price-oracle.hazard.eth: a breach closes a market permanently.
"""
import json, subprocess, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ens_setup as E  # noqa: E402  (reuses send/cast/namehash/state helpers and the deployer key handling)

SEPOLIA = E.RPC
HEDERA = "https://testnet.hashio.io/api"
HOOK = E.HOOK
HZUSD = "0xB8B3fF0c118931BC821615838586ba43FC2a55fF"
VERIFIER = __import__("os").environ.get("HAZARD_VERIFIER", "0x52D449bedFd5B0a1Ce68300c25d653033799070A")  # v3: HAZARD_VERIFIER
CONTROLLER = __import__("os").environ.get("HAZARD_CONTROLLER", "0xeF64303D7D1c8c6709c8f11BaB5123A0e6E8EcFC")  # v1 default; v2: HAZARD_CONTROLLER
ORACLE_URL = __import__("os").environ.get("HAZARD_SLA_URL", "https://hazard-cds.fly.dev/oracle/v1/quote?pair=HBAR-SAUCE")  # a third-party supplier: HAZARD_SLA_URL
SCHEMA_ID = __import__("os").environ.get("HAZARD_SCHEMA_ID", "hazard.quote.v1")  # the response type the supplier promises
MAX_STALENESS = int(__import__("os").environ.get("HAZARD_MAX_STALENESS", 60))  # the supplier's own promise; 60 s for our oracle
EPOCH_HOURS = int(__import__('os').environ.get('EPOCH_HOURS', 8))  # 8 h covers a rehearsal; a market judges use needs days
CONTROLLER_MIN_HBAR = 25


def desk_send(role, to, sig, *args, rpc=SEPOLIA):
    key = E._desk_key(role)
    r = subprocess.run(["cast", "send", to, sig, *args, "--rpc-url", rpc, "--private-key", key, "--json"], capture_output=True, text=True)
    if r.returncode != 0 or json.loads(r.stdout)["status"] != "0x1":
        raise SystemExit(f"{role} {sig} failed: {(r.stderr or r.stdout)[:300].replace(key, '<key>')}")
    print(f"  ok {role} {sig.split('(')[0]}")


def deployer_send(to, sig, *args, rpc):
    E.cast("send", to, sig, *args, "--rpc-url", rpc)  # E.cast appends the deployer key and redacts errors
    print(f"  ok deployer {sig.split('(')[0]}")


def market_exists(node):
    out = E.cast("call", HOOK, "markets(bytes32)(address,bytes32,bytes32,uint32,uint64,uint64,uint16,uint8,uint64,uint8,bytes32,uint256,uint256,uint256,uint256,uint256,uint256)", node, "--rpc-url", SEPOLIA)
    return not out.splitlines()[0].startswith("0x0000000000000000000000000000000000000000")


def prepare(label):
    name = f"{label}.{E.ROOT_LABEL}.eth"
    node = E.namehash(name)
    print(f"== {name}  agentId={node}")
    s = E.load()

    # ENS: subname, protocol-locked records, ENSIP-31, discovery grants for the operator (W1)
    if label not in s["subnames"]:
        resolver = __import__("os").environ.get("HAZARD_ENS_RESOLVER", s["hazardEnsResolver"])  # v2 names read the v2 hook
        E.send(s["userRegistry"], "register(string,address,address,address,uint256,uint64)",
               label, E.ME, "0x" + "00" * 20, resolver, E.ALL_ROLES, str(int(time.time()) + E.YEAR))
        s["subnames"][label] = {"name": name, "node": node}
        E.save(s)
    E.OPERATORS.setdefault(label, E.OPERATORS["price-oracle"])
    E.step_records(s)
    E.step_ensip31(s)

    # Sepolia: operator bond + senior liquidity
    if not market_exists(node):
        desk_send("OPERATOR", HZUSD, "faucet(address,uint256)", E.OPERATORS["price-oracle"], "5000000000")
        desk_send("OPERATOR", HZUSD, "approve(address,uint256)", HOOK, "5000000000")
        desk_send("OPERATOR", HOOK, "registerMarket(bytes32,bytes32,bytes32,uint16,uint64,uint256)",
                  node, node, E.cast("keccak", f"hazard.sla.v1:{label}"), "180", "604800", "4500000000")
        lp = E.cast("wallet", "address", "--private-key", E._desk_key("BUYER_LP"))
        desk_send("BUYER_LP", HZUSD, "faucet(address,uint256)", lp, "2000000000")
        desk_send("BUYER_LP", HZUSD, "approve(address,uint256)", HOOK, "2000000000")
        desk_send("BUYER_LP", HOOK, "depositSeniorLiquidity(bytes32,uint256)", node, "2000000000")

    # Hedera: SLA pin + epoch with a self-scheduled close
    sla = f"({E.cast('keccak', ORACLE_URL)},{E.cast('keccak', SCHEMA_ID)},{E.cast('keccak', '0.0.11654585')},0x{'00' * 31}01,10000,{MAX_STALENESS},true)"  # tokenHash with no preimage: TERM_DRIFT filing disabled (see disable_term_drift.py)
    deployer_send(VERIFIER, "pinSla(bytes32,(bytes32,bytes32,bytes32,bytes32,uint256,uint64,bool))", node, sla, rpc=HEDERA)
    epoch = E.cast("call", CONTROLLER, "epochs(bytes32,uint32)(uint64,uint64,uint8,bool,bytes32,bytes32,bytes32,uint256,address,bytes32)", node, "1", "--rpc-url", HEDERA)
    if epoch.splitlines()[0].split()[0] == "0":
        expiry = int(time.time()) + EPOCH_HOURS * 3600
        if E.cast("call", "0x000000000000000000000000000000000000016b", "hasScheduleCapacity(uint256,uint256)(bool)", str(expiry), "1000000", "--rpc-url", HEDERA) != "true":
            raise SystemExit(f"no HIP-1215 capacity at {expiry}")
        deployer_send(CONTROLLER, "openEpoch(bytes32,uint32,uint64,bytes32,bytes32)", node, "1", str(expiry),
                      E.cast("keccak", f"hazard.sla.v1:{label}"), E.cast("keccak", "0.0.11716623"), "--gas-limit", "2000000", rpc=HEDERA)
        print(f"  epoch 1 closes itself at {time.strftime('%H:%M UTC', time.gmtime(expiry))}")
    bal = float(E.cast("balance", CONTROLLER, "--rpc-url", HEDERA, "--ether"))
    if bal < CONTROLLER_MIN_HBAR:
        deployer_send(CONTROLLER, "fundFees()", "--value", f"{CONTROLLER_MIN_HBAR - bal + 5:.0f}ether", rpc=HEDERA)

    spread = E.cast("call", HOOK, "currentSpreadBps(bytes32)(uint16)", node, "--rpc-url", SEPOLIA)
    print(f"  ready: {name} at {spread} bps")


if __name__ == "__main__":
    for label in sys.argv[1:]:
        prepare(label)
