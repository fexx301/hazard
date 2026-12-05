#!/usr/bin/env python3
"""Create the ENS pruner: a key that may write ONLY the retirement records, so the hosted demo can retire a breached
supplier by itself (the site checks the hook reports BREACHED first; code decides, not the key).

  may write:  agent.successor, agent.predecessor, agent.risk.breach_count on the v2 supplier names; fleet.active on hazard.eth
  cannot:     odds, cover, status (computed live from the hook), SLA, ERC-8004 links, endpoints, or move any money

The key is generated locally into ~/.config/hazard/pruner.env (chmod 600) and never printed. Funded with 0.003 Sepolia ETH
for gas. Roles are granted by the deployer with PermissionedResolver.authorizeTextRoles, one (name, key) at a time.
Idempotent. To revoke later: authorizeTextRoles(dns, key, pruner, false) for each grant.

Usage: python3 script/ens_pruner.py
"""
import json, os, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ens_setup as E  # noqa: E402

SUPPLIERS = ("oracle-v2", "oracle-v2b", "oracle-v2c", "oracle-v3", "oracle-v3b", "oracle-v3c")
KEYS = ("agent.successor", "agent.predecessor", "agent.risk.breach_count")

envf = Path.home() / ".config/hazard/pruner.env"
if not envf.exists():
    w = json.loads(subprocess.run(["cast", "wallet", "new", "--json"], capture_output=True, text=True, check=True).stdout)[0]
    envf.write_text("# ENS pruner: may write only agent.successor / agent.predecessor / agent.risk.breach_count on supplier names"
                    " and fleet.active on hazard.eth\n" f"PRUNER_ADDRESS={w['address']}\nPRUNER_PRIVATE_KEY={w['private_key']}\n")
    os.chmod(envf, 0o600)
addr = [l.split("=", 1)[1] for l in envf.read_text().splitlines() if l.startswith("PRUNER_ADDRESS=")][0]
print("pruner", addr)

s = E.load()
pr = s["permissionedResolver"]
if float(E.cast("balance", addr, "--rpc-url", E.RPC, "--ether")) < 0.001:
    E.cast("send", addr, "--value", "0.003ether", "--rpc-url", E.RPC)
    print("  funded 0.003 Sepolia ETH")
done = s.setdefault("prunerRoles", [])
grants = [(f"{l}.{E.ROOT_LABEL}.eth", k) for l in SUPPLIERS for k in KEYS] + [(f"{E.ROOT_LABEL}.eth", "fleet.active")]
for name, key in grants:
    tag = f"{name}|{key}"
    if tag in done:
        continue
    E.send(pr, "authorizeTextRoles(bytes,string,address,bool)", E.dns_encode(name), key, addr, "true")
    done.append(tag)
    s["pruner"] = addr
    E.save(s)
print(f"  {len(done)} roles granted; public address recorded in deployments/ens-sepolia.json as 'pruner'")
