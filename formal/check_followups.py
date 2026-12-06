"""Compare Lean's queue cases with the production Python entry points."""
import asyncio
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path
from unittest.mock import AsyncMock, patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from tests.backend.test_queue_regressions import (
    SESSION_ID, ControlledNativeQueue, message, native_item,
)
from followups import FollowupQueue
from native_queue import NativeQueue, NativeQueueError


def make_queue(path, *, running=False, native=None):
    return FollowupQueue(path, AsyncMock(return_value=running), AsyncMock(return_value=True),
                         AsyncMock(), native)


def seed(path, items, *, paused=False, completed=()):
    state = {"items": items, "paused": paused, "completedIds": list(completed)}
    path.write_text(json.dumps({"version": 1, "sessions": {SESSION_ID: state}}))


def stored(path):
    return json.loads(path.read_text())["sessions"][SESSION_ID]


def leased_entry(item_id, status, lease):
    item = {**message(item_id, item_id), "status": status}
    if lease == "live":
        item["heldUntil"] = 1001
    if lease == "expired":
        item["heldUntil"] = 1000
    return item


async def restore_case(path, paused, status, head_lease, next_lease):
    seed(path, [leased_entry("head", status, head_lease),
                leased_entry("next", "queued", next_lease)], paused=paused == "1")
    with patch("followups.time.time", return_value=1000):
        queue = make_queue(path)
        result = await queue.get(SESSION_ID)
        head = result["items"][0]
        await queue._drain_one(SESSION_ID)
    return (str(int(result["isPaused"])), head["status"],
            "live" if head["isEditing"] else "released",
            str(queue.start_prompt.await_count))


async def route_case(path, known, running, paused):
    guard = leased_entry("guard", "queued", "released")
    items = [guard]
    if known == "pending":
        items.append(leased_entry("same", "queued", "released"))
    seed(path, items, paused=paused == "1", completed=["same"] if known == "receipt" else [])
    native = ControlledNativeQueue()
    queue = make_queue(path, native=native, running=running == "1")
    await queue.enqueue(SESSION_ID, message("same", "New content"))
    if native.enqueue_calls:
        return ("native",)
    if any(item["prompt"] == "New content" for item in stored(path)["items"]):
        return ("local",)
    return ("known",)


async def refresh_case(path, link, keys, same_text):
    original = {**message("tracked", "Shared"), "attachments": [{"id": "photo"}]}
    if link:
        initial = native_item(original, link)
    else:
        initial = {**original, "status": "queued"}
    seed(path, [initial])
    native = ControlledNativeQueue()
    native.items = [
        native_item(message(f"native-{key}", "Shared" if same_text == "1" else "Changed"), key)
        for key in keys.split(",") if key
    ]
    queue = make_queue(path, native=native)
    await queue.get(SESSION_ID)
    snapshot = stored(path)
    tracked = next((entry for entry in snapshot["items"] if entry["id"] == "tracked"), None)
    imports = [entry["native"]["key"] for entry in snapshot["items"] if entry is not tracked]
    if tracked is None:
        disposition = "retired" if "tracked" in snapshot["completedIds"] else "lost"
    elif tracked.get("attachments") != original["attachments"]:
        disposition = "attachment-lost"
    elif "native" not in tracked:
        disposition = "local"
    else:
        disposition = "linked"
    return disposition, ",".join(imports)


def observation(value):
    if value == "unavailable":
        return NativeQueueError("Unavailable snapshot")
    if value == "missing":
        return [native_item(message("other", "Other"), "unrelated")]
    if value == "ambiguous":
        return [native_item(message(key, "Submit"), key) for key in ("1", "2")]
    return [native_item(message(value, "Submit"), value)]


async def submit_case(path, accepted, *observations):
    native = NativeQueue(lambda item: item["prompt"])
    native.list = AsyncMock(side_effect=[[], *(observation(value) for value in observations), [], []])
    queue = make_queue(path, native=native, running=True)
    submit = AsyncMock(return_value=accepted == "1")
    item = message("request", "Submit")
    with patch("native_queue.runner.queue", new=submit), patch("native_queue.asyncio.sleep", new=AsyncMock()):
        try:
            await queue.enqueue(SESSION_ID, item)
        except NativeQueueError:
            state = stored(path)
            if state["paused"] and state["items"][0]["status"] == "error":
                return ("error",)
            return ("untracked-error",)
        await queue.enqueue(SESSION_ID, item)
    if submit.await_count != 1:
        return ("replayed",)
    snapshot = stored(path)
    if "request" in snapshot["completedIds"]:
        return ("receipt",)
    return (snapshot["items"][0]["native"]["key"],)


CHECKS = {
    "restore": (restore_case, 4, 54),
    "route": (route_case, 3, 12),
    "refresh": (refresh_case, 3, 16),
    "submit": (submit_case, 4, 250),
}


async def compare(rows):
    counts = Counter()
    successes = Counter()
    failures = []
    inputs = set()
    with tempfile.TemporaryDirectory(prefix="relay-formal-") as temp:
        for row in rows:
            kind, *fields = row.split("|")
            run, input_count, _ = CHECKS[kind]
            args = fields[:input_count]
            case = (kind, *args)
            if case in inputs:
                raise SystemExit(f"Lean emitted duplicate input {case!r}")
            inputs.add(case)
            expected = tuple(fields[input_count:])
            path = Path(temp) / f"{len(inputs)}.json"
            counts[kind] += 1
            try:
                outcome = await run(path, *args)
            except Exception as error:
                outcome = (f"{type(error).__name__}: {error}",)
            if outcome != expected:
                failures.append((case, expected, outcome))
            else:
                successes[kind] += 1

    for kind, (_, _, expected_count) in CHECKS.items():
        if counts[kind] != expected_count:
            raise SystemExit(f"{kind}: expected {expected_count} Lean cases, found {counts[kind]}")
        print(f"{kind}: {successes[kind]}/{counts[kind]} Python results match Lean", flush=True)
    for case, expected, outcome in failures[:8]:
        print(f"{case!r}: expected {expected!r}, got {outcome!r}", file=sys.stderr)
    if failures:
        raise SystemExit(f"{len(failures)} conformance cases failed")


def main():
    lean = os.environ.get("LEAN", "lean")
    toolchain = (HERE / "lean-toolchain").read_text().strip().rsplit(":v", 1)[1]
    version = subprocess.check_output([lean, "--version"], cwd=HERE, text=True).strip()
    if not re.search(rf"\bversion {re.escape(toolchain)}(?=,|\s|$)", version):
        raise SystemExit(f"Lean {toolchain} required. Found {version!r} via {shlex.quote(lean)}")
    output = subprocess.check_output([
        lean, "-DwarningAsError=true", "--run", "FollowupQueue.lean",
    ], cwd=HERE, text=True)
    rows = []
    axioms = 0
    for line in output.splitlines():
        if line.startswith("'Relay."):
            used = re.search(r"depends on axioms: \[([^]]*)\]", line)
            if used and set(used[1].split(", ")) - {"propext", "Quot.sound", "Classical.choice"}:
                raise SystemExit(f"Unchecked theorem: {line}")
            axioms += 1
        else:
            rows.append(line)
    if axioms != 12:
        raise SystemExit(f"Expected 12 audited theorems, found {axioms}")
    print(f"Lean {toolchain} checked the queue proofs.", flush=True)
    asyncio.run(compare(rows))


if __name__ == "__main__":
    main()
