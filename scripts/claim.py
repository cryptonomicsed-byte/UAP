#!/usr/bin/env python3
"""Atomically claim a rework/pending UAP item on canonical main.

Usage: python3 scripts/claim.py <worker-id>
Prints CLAIM <id> <desc> only when origin/main contains the claim.
Prints NOTHING <reason> otherwise; exit 3 on a failed/unconfirmed push.
The working tree and index of unrelated files are never reset.
"""
import fcntl
import json
import os
import re
import subprocess
import sys
import time

U = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LEDGER = "build-ledger.json"
worker = sys.argv[1] if len(sys.argv) > 1 else "worker-unknown"
if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", worker):
    print("NOTHING invalid-worker-id")
    sys.exit(2)


def git(*args):
    return subprocess.run(["git", *args], cwd=U, capture_output=True, text=True)


def value(*args):
    result = git(*args)
    return result.stdout.strip() if result.returncode == 0 else ""


common = value("rev-parse", "--git-common-dir")
if not common:
    print("NOTHING git-unavailable")
    sys.exit(3)
# A lock inside the common git dir is writable on Linux AND Android, and covers
# every worktree of this clone. Separate clones use push's non-fast-forward check.
common = common if os.path.isabs(common) else os.path.join(U, common)
LOCK = os.path.join(common, "uap-build-claim.lock")

with open(LOCK, "a", encoding="utf8") as lf:
    fcntl.flock(lf, fcntl.LOCK_EX)
    if value("symbolic-ref", "--quiet", "--short", "HEAD") != "main":
        print("NOTHING not-main (claim from the main checkout)")
        sys.exit(0)
    if git("status", "--porcelain", "--", LEDGER).stdout:
        print("NOTHING ledger-dirty (preserve another worker's edit)")
        sys.exit(0)
    pull = git("pull", "--ff-only", "-q", "origin", "main")
    if pull.returncode or value("rev-parse", "HEAD") != value("rev-parse", "origin/main"):
        print("NOTHING pull-failed (tree dirty or diverged) — fix the tree first")
        sys.exit(0)
    current = git("show", f"origin/main:{LEDGER}")
    if current.returncode != 0:
        print("NOTHING ledger-unavailable")
        sys.exit(3)
    data = json.loads(current.stdout)
    pick = next((it for it in data["items"] if it["status"] == "rework"), None)
    if pick is None:
        pick = next((it for it in data["items"] if it["status"] == "pending"), None)
    if pick is None:
        print("NOTHING all-claimed-or-blocked")
        sys.exit(0)
    base = value("rev-parse", "HEAD")
    pick["status"] = "claimed"
    pick["claimed_by"] = worker
    pick["claimed_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with open(os.path.join(U, LEDGER), "w", encoding="utf8") as out:
        json.dump(data, out, indent=1)
        out.write("\n")
    # --only constructs a temporary index for the ledger and preserves every
    # other staged file in the shared clone (unlike git reset -q HEAD).
    commit = git("-c", "user.name=build-agent", "-c", "user.email=build@uap.local",
                 "commit", "-q", "-m", f"claim {pick['id']} by {worker}",
                 "--only", "--", LEDGER)
    if commit.returncode:
        git("restore", "--source=HEAD", "--staged", "--worktree", "--", LEDGER)
        print("NOTHING push-failed (claim commit rejected)")
        sys.exit(3)
    head = value("rev-parse", "HEAD")
    push = git("push", "-q", "origin", "HEAD:refs/heads/main")
    remote_result = git("ls-remote", "origin", "refs/heads/main")
    remote = remote_result.stdout.split()[0] if remote_result.returncode == 0 and remote_result.stdout.split() else ""
    # A fast-following worker may already have advanced main. Accept the claim
    # only if the advertised ref contains our commit and still records our item.
    landed = False
    if remote:
        git("fetch", "-q", "origin", "main")
        included = git("merge-base", "--is-ancestor", head, "origin/main").returncode == 0
        remote_ledger = git("show", f"origin/main:{LEDGER}")
        if included and remote_ledger.returncode == 0:
            try:
                row = next((it for it in json.loads(remote_ledger.stdout)["items"] if it["id"] == pick["id"]), None)
                landed = bool(row and row.get("claimed_by") == worker
                              and row.get("claimed_at") == pick["claimed_at"]
                              and row.get("status") in ("claimed", "done", "verified"))
            except (ValueError, KeyError):
                pass
    if landed:
        print(f"CLAIM {pick['id']} {pick['desc']}")
        sys.exit(0)
    # A failed push is not a claim. Roll back only our commit and ledger path;
    # preserve unrelated tracked edits AND their staged state.
    git("reset", "-q", "--soft", base)
    git("restore", "--source=HEAD", "--staged", "--worktree", "--", LEDGER)
    detail = " ".join(push.stderr.split())[:120]
    print(f"NOTHING push-failed ({detail or 'origin/main did not confirm claim'})")
    sys.exit(3)
