"""Read independent mobile UX council votes for a sealed screenshot set."""

import hashlib
import json
import math
import os
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
STATES = ("chat", "drawer", "working", "agents", "approval", "chat-browser", "browser", "browser-fullscreen")
DIMENSIONS = ("chat", "activity", "browser", "polish")


def digest(paths):
    checksum = hashlib.sha256()
    for path in paths:
        checksum.update(path.name.encode())
        checksum.update(hashlib.sha256(path.read_bytes()).digest())
    return checksum.hexdigest()


directory = Path(os.environ["RELAY_UX_COUNCIL"])
web_paths = sorted(path for path in (ROOT / "web/src").rglob("*") if path.is_file())
seal = {
    "source": digest([ROOT / "web/index.html", *web_paths]),
    "screens": digest([directory / (state + ".png") for state in STATES]),
}
seal_file = directory / "seal.json"
if sys.argv[1:] == ["--seal"]:
    seal_file.write_text(json.dumps(seal) + "\n")
    sys.exit(0)
if json.loads(seal_file.read_text()) != seal:
    raise SystemExit("The app source or screenshots have changed since this review was sealed.")

averages = []
for name in ("a", "b", "c"):
    vote = json.loads((directory / "votes" / f"{name}.json").read_text())
    scores = [vote[dimension] for dimension in DIMENSIONS]
    if not all(isinstance(score, (int, float)) and math.isfinite(score) and 0 <= score <= 10 for score in scores):
        raise SystemExit(f"Judge {name} provided a score outside 0–10.")
    if not all(isinstance(vote.get(field), str) and vote[field].strip() for field in ("worst", "fix")):
        raise SystemExit(f"Judge {name} did not identify the biggest gap and next fix.")
    averages.append(statistics.fmean(scores))
    print(f"{name}: {averages[-1]:.2f} | {vote['worst']} | {vote['fix']}")
print(f"{statistics.median(averages):.3f}")
