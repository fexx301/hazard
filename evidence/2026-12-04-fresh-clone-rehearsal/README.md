# Fresh-clone rehearsal, 4 December 2026

A stranger's path, run before submission: an anonymous clone of the public repo (no stored GitHub credentials) into an empty folder, then the README's commands exactly as written.

| Step | Result | Time |
|---|---|---|
| `git clone --recurse-submodules https://github.com/fexx301/hazard` | ok, all submodules | 104 s |
| `cd contracts && forge test` | 45 passed, 0 failed | 19 s |
| `cd app && npm install` | ok (npm warns that esbuild's install script is held for approval; nothing depends on it) | 170 s |
| `cd app && npm test` | 8 passed, 0 failed | 2 s |
| `./scripts/review.sh` (after pulling the commit that added it) | `ALL CHECKS PASSED`, exit 0 | 22 s |

Logs: [`rehearsal.log`](rehearsal.log) (clone and tests, commit `ac7771b`) and [`review.log`](review.log) (the review script, commit `f1bfa2a`).

Machine: macOS, Foundry, Node 24. No key, wallet or account was used.
