#!/usr/bin/env python3
"""ENSv2 setup for the Hazard agent fleet on Sepolia (hazard.eth).

Steps (idempotent via state file):  deploy | commit | register | subnames | records | verify
Keys: reads ~/.config/hazard/deployer.env and hands the key to cast through ETH_PRIVATE_KEY (never argv, never printed).
Gas: Sepolia runs Glamsterdam pricing, so every send uses the node's own estimate (plain `cast send`).
"""
import json, os, secrets, subprocess, sys, time
from pathlib import Path

RPC = os.environ.get("HAZARD_SEPOLIA_RPC", "https://sepolia.gateway.tenderly.co")
STATE = Path(__file__).resolve().parent.parent / "deployments" / "ens-sepolia.json"

FACTORY = "0x118bc31a50d559f7015a8da26d54b3b030cdb70f"
PR_IMPL = "0x7e4b2d59938930168024201752ee5503df402303"
UR_IMPL = "0x840fa461059862ea466a711e8c98c8de732061c0"
ETH_REGISTRAR = "0xa4449a0dd2b83007553d9b1d28b583a46a805a30"
MOCK_USDC = "0xd3322b29a7bdee707d1684676f149bf41aa3422f"
UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"
HOOK = os.environ.get("HAZARD_HOOK", "0x13b78c64dEa00389A698d2b07967AdF76A2E8888")  # v1 by default; v2 markets set HAZARD_HOOK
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
        agents = json.loads((STATE.parent / "erc8004-hedera.json").read_text())["agents"]
        # every supplier market (price-*, oracle*) insures the same price-oracle service, ERC-8004 #211
        erc8004 = agents.get(label) or (agents["price-oracle"] if label.startswith(("price-", "oracle")) else None)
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


def _set_fleet(s, active):
    send(s["permissionedResolver"], "setText(bytes32,string,string)", namehash(f"{ROOT_LABEL}.eth"), "fleet.active", ",".join(active))
    s["fleetActive"] = active
    save(s)


def step_fleet(s):
    """Publish the active fleet on hazard.eth (the discovery list pruning edits)."""
    _set_fleet(s, s.get("fleetActive") or [f"{l}.{ROOT_LABEL}.eth" for l in FLEET])


def step_prune(s, breached="price-oracle", successor="price-oracle-v2"):
    """Prune a breached agent: only if HazardHook itself reports its market BREACHED (code decides, not us)."""
    old = s["subnames"][breached]
    status = int(call(HOOK, "markets(bytes32)(address,bytes32,bytes32,uint32,uint64,uint64,uint16,uint8,uint64,uint8,bytes32,uint256,uint256,uint256,uint256,uint256,uint256)",
                      old["node"]).splitlines()[7].split()[0])
    if status != 3:
        raise SystemExit(f"refusing to prune {old['name']}: hook status is {status}, not BREACHED (3)")
    pr = s["permissionedResolver"]
    new_name = f"{successor}.{ROOT_LABEL}.eth"
    if successor not in s["subnames"] and call(s["userRegistry"], "getResolver(string)(address)", successor).lower() == s["hazardEnsResolver"].lower():
        s["subnames"][successor] = {"name": new_name, "node": namehash(new_name)}  # registered by an earlier, interrupted run
        save(s)
    if successor not in s["subnames"]:
        send(s["userRegistry"], "register(string,address,address,address,uint256,uint64)",
             successor, ME, "0x" + "00" * 20, s["hazardEnsResolver"], ALL_ROLES, str(int(time.time()) + YEAR))
        s["subnames"][successor] = {"name": new_name, "node": namehash(new_name)}
        OPERATORS.setdefault(successor, OPERATORS.get(breached, OPERATORS["price-oracle"]))
        save(s)
    OPERATORS.setdefault(successor, OPERATORS.get(breached, OPERATORS["price-oracle"]))
    # idempotent: the breach is counted once, when the successor link is first written
    if call(pr, "text(bytes32,string)(string)", old["node"], "agent.successor").strip('"') != new_name:
        count = int(call(pr, "text(bytes32,string)(string)", old["node"], "agent.risk.breach_count").strip('"') or 0)
        send(pr, "setText(bytes32,string,string)", old["node"], "agent.risk.breach_count", str(count + 1))
        send(pr, "setText(bytes32,string,string)", old["node"], "agent.successor", new_name)
        send(pr, "setText(bytes32,string,string)", s["subnames"][successor]["node"], "agent.predecessor", old["name"])
    for label in list(s["subnames"]):
        OPERATORS.setdefault(label, OPERATORS["price-oracle"])
    step_records(s)  # protocol-locked records + operator discovery grants for the successor
    if old["name"] in s.get("fleetActive", []):  # rehearsal markets never enter the production fleet list
        _set_fleet(s, [n for n in s["fleetActive"] if n != old["name"]] + [new_name])
    print(f"pruned {old['name']} -> {new_name}")


# ENSIP-31: concatenated ERC-7930 addresses; one entry = Circle USDC (HTS 0.0.429274 = 0x...068cda) on Hedera Testnet (296)
ENSIP31_HEDERA_USDC = "0x00010000020128140000000000000000000000000000000000068cda"
HCS_TOPIC = "0.0.11716623"


def step_ensip31(s):
    """ENSIP-31 payment preference (protocol-locked: TERM_DRIFT_TX is judged against it) + HCS topic record."""
    pr = s["permissionedResolver"]
    for label, info in s["subnames"].items():
        done = info.setdefault("records", [])
        if "payment-preference" not in done:
            send(pr, "setData(bytes32,string,bytes)", info["node"], "payment-preference", ENSIP31_HEDERA_USDC)
            done.append("payment-preference")
            save(s)
        if "agent.risk.hcs_topic" not in done:
            send(pr, "setText(bytes32,string,string)", info["node"], "agent.risk.hcs_topic", HCS_TOPIC)
            done.append("agent.risk.hcs_topic")
            save(s)


DESK_KEYS = {"price-oracle": "OPERATOR", "buyer": "BUYER_LP", "hunter": "HUNTER"}
ACCOUNT_CHAINS = [296, 11155111]  # each desk wallet is the same EVM address on Hedera Testnet and Sepolia
CONSENT_EXPIRES = 1827878400  # 2027-12-03, inside ENSIP-28's two-year limit


def _desk_key(role):
    for line in (Path.home() / ".config/hazard/desks.env").read_text().splitlines():
        if line.startswith(f"{role}_PRIVATE_KEY="):
            return line.split("=", 1)[1].strip()
    raise SystemExit(f"{role} key missing")


def _consent_sig(node, chain_id, account, key):
    """ENSIP-28 EIP-712 Consent, domain {name: "ENS Name Owned Accounts", version: "1", chainId: 11155111} (no verifyingContract)."""
    typed = {
        "types": {
            "EIP712Domain": [{"name": "name", "type": "string"}, {"name": "version", "type": "string"}, {"name": "chainId", "type": "uint256"}],
            "Consent": [{"name": "node", "type": "bytes32"}, {"name": "accountChainId", "type": "uint256"},
                        {"name": "account", "type": "address"}, {"name": "expiresAt", "type": "uint256"}],
        },
        "primaryType": "Consent",
        "domain": {"name": "ENS Name Owned Accounts", "version": "1", "chainId": 11155111},
        "message": {"node": node, "accountChainId": chain_id, "account": account, "expiresAt": CONSENT_EXPIRES},
    }
    r = subprocess.run(["cast", "wallet", "sign", "--data", json.dumps(typed), "--private-key", key], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit("sign failed: " + r.stderr[:200].replace(key, "<key>"))
    return r.stdout.strip()


def step_ensip28(s):
    """ENSIP-28 owned accounts: accounts-chains, accounts[<chain>], and EIP-712 consent proofs signed by each desk wallet."""
    pr = s["permissionedResolver"]
    for label, role in DESK_KEYS.items():
        info = s["subnames"][label]
        done = info.setdefault("records", [])
        if "ensip28" in done:
            continue
        key = _desk_key(role)
        account = cast("wallet", "address", "--private-key", key)
        lower = account.lower()
        send(pr, "setData(bytes32,string,bytes)", info["node"], "accounts-chains", cast("abi-encode", "f(uint256,uint256)", *map(str, ACCOUNT_CHAINS)))
        for chain in ACCOUNT_CHAINS:
            send(pr, "setData(bytes32,string,bytes)", info["node"], f"accounts[{chain}]", cast("abi-encode", "f(address)", account))
            sig = _consent_sig(info["node"], chain, account, key)
            _verify_consent(info["node"], chain, account, sig)  # recover with ethers before writing anything
            send(pr, "setData(bytes32,string,bytes)", info["node"], f"accounts[{chain}][{lower}]",
                 cast("abi-encode", "f(uint256,bytes)", str(CONSENT_EXPIRES), sig))
        done.append("ensip28")
        save(s)


def _verify_consent(node, chain, account, sig):
    js = ("const {ethers}=require('ethers');const [n,c,a,e,sig]=process.argv.slice(1);"
          "const r=ethers.verifyTypedData({name:'ENS Name Owned Accounts',version:'1',chainId:11155111},"
          "{Consent:[{name:'node',type:'bytes32'},{name:'accountChainId',type:'uint256'},{name:'account',type:'address'},{name:'expiresAt',type:'uint256'}]},"
          "{node:n,accountChainId:c,account:a,expiresAt:e},sig);process.stdout.write(r)")
    r = subprocess.run(["node", "-e", js, node, str(chain), account, str(CONSENT_EXPIRES), sig],
                       capture_output=True, text=True, cwd=Path(__file__).resolve().parents[2] / "app")
    if r.stdout.lower() != account.lower():
        raise SystemExit(f"ENSIP-28 consent for {account} on {chain} recovers to {r.stdout or r.stderr[:200]}")


def _domain_sep():
    return cast("keccak", cast("abi-encode", "f(bytes32,bytes32,bytes32,uint256)",
                               cast("keccak", "EIP712Domain(string name,string version,uint256 chainId)"),
                               cast("keccak", "ENS Name Owned Accounts"), cast("keccak", "1"), "11155111"))


def _consent_hash(node, chain, account):
    return cast("keccak", cast("abi-encode", "f(bytes32,bytes32,uint256,address,uint256)",
                               cast("keccak", "Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)"),
                               node, str(chain), account, str(CONSENT_EXPIRES)))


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
