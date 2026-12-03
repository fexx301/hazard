#!/usr/bin/env python3
"""ENSv2 setup for the Hazard agent fleet on Sepolia (hazard.eth).

Steps (idempotent via state file):  deploy | commit | register | subnames | records | verify
Keys: reads ~/.config/hazard/deployer.env and hands the key to cast through ETH_PRIVATE_KEY (never argv, never printed).
Gas: Sepolia runs Glamsterdam pricing, so every send uses the node's own estimate (plain `cast send`).
"""
import json, os, secrets, subprocess, sys, time
from pathlib import Path

RPC = "https://sepolia.gateway.tenderly.co"
STATE = Path(__file__).resolve().parent.parent / "deployments" / "ens-sepolia.json"

FACTORY = "0x118bc31a50d559f7015a8da26d54b3b030cdb70f"
PR_IMPL = "0x7e4b2d59938930168024201752ee5503df402303"
UR_IMPL = "0x840fa461059862ea466a711e8c98c8de732061c0"
ETH_REGISTRAR = "0xa4449a0dd2b83007553d9b1d28b583a46a805a30"
MOCK_USDC = "0xd3322b29a7bdee707d1684676f149bf41aa3422f"
UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"
HOOK = "0x13b78c64dEa00389A698d2b07967AdF76A2E8888"
ROOT_LABEL = "hazard"
FLEET = ["price-oracle", "buyer", "hunter"]
YEAR = 31_536_000
ALL_ROLES = hex(sum((1 << (4 * i)) | (1 << (4 * i + 128)) for i in range(10)))
# ERC-7930: version 0x0001 | chain type 0x0000 (eip155) | ref len 0x02 | ref 0x0128 (296) | addr len 0x14 | address
ERC7930_HEDERA_REGISTRY = "0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e"
GATEWAY_PLACEHOLDER = "https://hazard-gateway.invalid/{sender}/{data}.json"


def env():
    e = dict(os.environ)
    for line in (Path.home() / ".config/hazard/deployer.env").read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            e[k.strip()] = v.strip()
    e["ETH_PRIVATE_KEY"] = e.pop("DEPLOYER_PRIVATE_KEY")
    return e


ENV = env()
ME = ENV["DEPLOYER_ADDRESS"]


def cast(*args):
    if args[0] == "send":
        args = (*args, "--private-key", ENV["ETH_PRIVATE_KEY"])
    r = subprocess.run(["cast", *args], capture_output=True, text=True, env=ENV)
    if r.returncode != 0:
        raise SystemExit(f"cast {args[0]} failed: {r.stderr.strip()[:400].replace(ENV['ETH_PRIVATE_KEY'], '<key>')}")
    return r.stdout.strip()


def send(to, sig, *args):
    out = json.loads(cast("send", to, sig, *args, "--rpc-url", RPC, "--json"))
    if out["status"] != "0x1":
        raise SystemExit(f"{sig} reverted: {out['transactionHash']}")
    print(f"  ok {sig.split('(')[0]} {out['transactionHash']}")
    return out


def call(to, sig, *args):
    return cast("call", to, sig, *args, "--rpc-url", RPC)


def load():
    return json.loads(STATE.read_text()) if STATE.exists() else {}


def save(s):
    STATE.write_text(json.dumps(s, indent=2) + "\n")


def proxy(impl, init, tag):
    out = send(FACTORY, "deployProxy(address,uint256,bytes)", impl, cast("keccak", tag), init)
    return next("0x" + l["topics"][2][-40:] for l in out["logs"] if l["address"].lower() == FACTORY.lower())


def namehash(name):
    return cast("namehash", name)


def step_deploy(s):
    if "permissionedResolver" not in s:
        s["permissionedResolver"] = proxy(PR_IMPL, cast("calldata", "initialize(address,uint256,bytes[])", ME, ALL_ROLES, "[]"), "hazard-pr-1")
    if "userRegistry" not in s:
        s["userRegistry"] = proxy(UR_IMPL, cast("calldata", "initialize(address,uint256)", ME, ALL_ROLES), "hazard-ur-1")
    if "hazardEnsResolver" not in s:
        r = subprocess.run(
            ["forge", "create", "src/sepolia/HazardEnsResolver.sol:HazardEnsResolver", "--rpc-url", RPC, "--broadcast",
             "--private-key", ENV["ETH_PRIVATE_KEY"], "--constructor-args", HOOK, s["permissionedResolver"], GATEWAY_PLACEHOLDER, ME],
            capture_output=True, text=True, env=ENV, cwd=Path(__file__).resolve().parent.parent)
        addr = [l.split()[-1] for l in r.stdout.splitlines() if "Deployed to" in l]
        if not addr:
            raise SystemExit("HazardEnsResolver deploy failed: " + r.stderr[-300:].replace(ENV["ETH_PRIVATE_KEY"], "<key>"))
        s["hazardEnsResolver"] = addr[0]
    save(s)
    print(json.dumps({k: s[k] for k in ("permissionedResolver", "userRegistry", "hazardEnsResolver")}, indent=2))


def step_commit(s):
    s.setdefault("secret", "0x" + secrets.token_hex(32))
    c = call(ETH_REGISTRAR, "makeCommitment(string,address,bytes32,address,address,uint64,bytes32)(bytes32)",
             ROOT_LABEL, ME, s["secret"], s["userRegistry"], s["hazardEnsResolver"], str(YEAR), "0x" + "00" * 32)
    send(MOCK_USDC, "mint(address,uint256)", ME, "20000000")
    send(MOCK_USDC, "approve(address,uint256)", ETH_REGISTRAR, "20000000")
    send(ETH_REGISTRAR, "commit(bytes32)", c)
    s["committedAt"] = int(time.time())
    save(s)


def step_register(s):
    wait = s["committedAt"] + 75 - int(time.time())
    if wait > 0:
        print(f"  waiting {wait}s for MIN_COMMITMENT_AGE")
        time.sleep(wait)
    send(ETH_REGISTRAR, "register(string,address,bytes32,address,address,uint64,address,bytes32)",
         ROOT_LABEL, ME, s["secret"], s["userRegistry"], s["hazardEnsResolver"], str(YEAR), MOCK_USDC, "0x" + "00" * 32)
    s["root"] = f"{ROOT_LABEL}.eth"
    save(s)


def step_subnames(s):
    expiry = str(int(time.time()) + YEAR)
    s.setdefault("subnames", {})
    for label in FLEET:
        if label in s["subnames"]:
            continue
        send(s["userRegistry"], "register(string,address,address,address,uint256,uint64)",
             label, ME, "0x" + "00" * 20, s["hazardEnsResolver"], ALL_ROLES, expiry)
        s["subnames"][label] = {"name": f"{label}.{ROOT_LABEL}.eth", "node": namehash(f"{label}.{ROOT_LABEL}.eth")}
        save(s)


OPERATORS = {  # desk wallets (Builder B) get write access to their own discovery keys only
    "price-oracle": "0xE05Dc8531E7db5EfdaAF70dFf28f35C335f7730d",
    "buyer": "0x1b46489e6d6418F902ba985aEAfE25f061043919",
    "hunter": "0xfBea61ACDF8B20231f1CCc209D80819C331Fd857",
}
DISCOVERY_KEYS = ["agent-context", "agent-endpoint[x402]", "agent-endpoint[mcp]", "description"]


def step_records(s):
    pr = s["permissionedResolver"]
    for label, info in s["subnames"].items():
        node, dns = info["node"], dns_encode(info["name"])
        done = info.setdefault("records", [])
        locked = {"agent.risk.pool_address": HOOK, "agent.risk.breach_count": "0",
                  "agent.sla.hash": cast("keccak", f"hazard.sla.v1:{label}")}
        # ENSIP-25: point at the agent's ERC-8004 entry on Hedera Testnet (chain 296); ENSIP-25 allows any chain
        erc8004 = json.loads((STATE.parent / "erc8004-hedera.json").read_text())["agents"].get(label)
        if erc8004:
            locked[f"agent-registration[{ERC7930_HEDERA_REGISTRY}][{erc8004['agentId']}]"] = "1"
        for key, value in locked.items():
            if key not in done:
                send(pr, "setText(bytes32,string,string)", node, key, value)
                done.append(key)
                save(s)
        for key in DISCOVERY_KEYS:
            tag = f"grant:{key}"
            if tag not in done:
                send(pr, "authorizeTextRoles(bytes,string,address,bool)", dns, key, OPERATORS[label], "true")
                done.append(tag)
                save(s)


def step_verify(s):
    for label, info in s.get("subnames", {}).items():
        resolved = cast("call", UNIVERSAL_RESOLVER, "resolve(bytes,bytes)(bytes,address)",
                        cast("namehash", info["name"]) and dns_encode(info["name"]),
                        cast("calldata", "text(bytes32,string)", info["node"], "agent.risk.status"), "--rpc-url", RPC)
        print(label, resolved.replace("\n", " "))


def dns_encode(name):
    out = b""
    for part in name.split("."):
        out += bytes([len(part)]) + part.encode()
    return "0x" + (out + b"\x00").hex()


if __name__ == "__main__":
    s = load()
    for step in sys.argv[1:]:
        print(f"== {step}")
        globals()[f"step_{step}"](s)
