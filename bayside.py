"""Read the local Aside 2 transcript without modifying Aside's database."""
from __future__ import annotations

import base64
import json
import logging
import sqlite3
from contextlib import closing
from functools import lru_cache
from pathlib import Path

log = logging.getLogger("aside-relay.bayside")
_MESSAGE_ROLES = ("user", "assistant", "toolResult", "system-message")
_MAX_IMAGE_BYTES = 32 * 1024 * 1024
_MAX_FORK_PREFIX_BYTES = 32 * 1024 * 1024
_REQUEST_ID_SQL = "CASE WHEN json_valid(body) THEN json_extract(body, '$.requestId') END"


def _read_object(body: str) -> dict:
    try:
        value = json.loads(body)
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


def _cleared_sequences(db: sqlite3.Connection, session_id: str) -> set[int]:
    cleared = set()
    for (body,) in db.execute(
        "SELECT body FROM bayside_events WHERE session = ? AND kind = 'clear'",
        (session_id,),
    ):
        seqs = _read_object(body).get("seqs")
        if isinstance(seqs, list):
            cleared.update(seq for seq in seqs if type(seq) is int)
    return cleared


def _fork_prefix(db: sqlite3.Connection, path: Path, session_id: str) -> list[dict]:
    row = db.execute(
        "SELECT kind, body FROM bayside_events WHERE session = ? ORDER BY seq LIMIT 1",
        (session_id,),
    ).fetchone()
    blob = _read_object(row[1]).get("prefixBlob") if row and row[0] == "fork" else None
    if not isinstance(blob, str) or not blob:
        return []
    return _cached_prefix(path, blob)


@lru_cache(maxsize=2)
def _cached_prefix(path: Path, blob: str) -> list[dict]:
    prefix = bytearray()
    with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=1.5)) as db:
        for index, (part, chunk) in enumerate(db.execute(
                "SELECT part, data FROM bayside_blobs WHERE key = ? ORDER BY part", (blob,))):
            if part != index or not isinstance(chunk, bytes) or len(prefix) + len(chunk) > _MAX_FORK_PREFIX_BYTES:
                return []
            prefix.extend(chunk)
    try:
        messages = json.loads(prefix)
    except (ValueError, TypeError):
        return []
    if not isinstance(messages, list):
        return []
    return [message for message in messages
            if isinstance(message, dict) and message.get("role") in _MESSAGE_ROLES]


def _restore_image_data(db: sqlite3.Connection, session_id: str, seq: int, message: dict) -> None:
    content = message.get("content")
    if not isinstance(content, list):
        return
    for block in content:
        if not isinstance(block, dict) or block.get("type") != "image" or block.get("data"):
            continue
        ref = block.get("ref")
        if not isinstance(ref, str) or not ref:
            continue
        parts = db.execute(
            """SELECT blob.part, blob.data
               FROM bayside_media_refs AS media
               JOIN bayside_blobs AS blob ON media.key = blob.key
               WHERE media.session = ? AND media.seq = ? AND media.key = ?
               ORDER BY blob.part""",
            (session_id, seq, ref),
        )
        data = bytearray()
        for index, (part, chunk) in enumerate(parts):
            if part != index or not isinstance(chunk, bytes) or len(data) + len(chunk) > _MAX_IMAGE_BYTES:
                break
            data.extend(chunk)
        else:
            if data:
                block["data"] = base64.b64encode(data).decode("ascii")


def _is_deferred_user_input(event: dict) -> bool:
    message = event.get("message")
    return (
        event.get("mode") in ("followUp", "steer")
        and isinstance(event.get("requestId"), str)
        and isinstance(message, dict)
        and message.get("role") == "user"
    )


def _placed_user_input(
    db: sqlite3.Connection, session_id: str, placement_seq: int, placement: dict,
) -> tuple[int, int, dict] | None:
    request_id = placement.get("requestId")
    if not isinstance(request_id, str):
        return None
    input_seq = placement.get("inputSeq")
    if type(input_seq) is int:
        if not 0 <= input_seq < placement_seq:
            return None
        row = db.execute(
            "SELECT seq, body FROM bayside_events WHERE session = ? AND seq = ? AND kind = 'input'",
            (session_id, input_seq),
        ).fetchone()
    else:
        row = db.execute(
            f"""SELECT seq, body FROM bayside_events
                WHERE session = ? AND seq < ? AND kind = 'input' AND {_REQUEST_ID_SQL} = ?
                ORDER BY seq DESC LIMIT 1""",
            (session_id, placement_seq, request_id),
        ).fetchone()
    if row is None:
        return None
    input_seq, body = row
    event = _read_object(body)
    if not _is_deferred_user_input(event) or event["requestId"] != request_id:
        return None
    media_seq = input_seq
    message = event["message"]
    for update_seq, kind, body in db.execute(
        f"""SELECT seq, kind, body FROM bayside_events
            WHERE session = ? AND seq > ? AND seq < ? AND kind IN ('update', 'cancel')
            AND {_REQUEST_ID_SQL} = ? ORDER BY seq""",
        (session_id, input_seq, placement_seq, request_id),
    ):
        if kind == "cancel":
            return None
        updated_message = _read_object(body).get("message")
        if isinstance(updated_message, dict):
            message = updated_message
            media_seq = update_seq
    return input_seq, media_seq, message


def read_messages(
    path: Path,
    session_id: str,
    *,
    from_seq: int = 0,
    before: int | None = None,
    tail: int | None = None,
    resolve_media: bool = True,
) -> tuple[list[tuple[int, dict]], int] | None:
    """Return visible raw messages and the next event sequence, or None if unavailable.

    Sequence values follow Bayside events, with a stable prefix reserved for a fork's
    copied messages. The upper bound is exclusive. Clear events apply to the entire view.
    """
    if path.is_symlink() or not path.is_file():
        return None
    try:
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=1.5)) as db:
            db.execute("PRAGMA query_only = ON")
            db.execute("BEGIN")
            row = db.execute(
                "SELECT last_seq FROM bayside_sessions WHERE session = ?", (session_id,),
            ).fetchone()
            if row is None or type(row[0]) is not int:
                return None
            prefix = _fork_prefix(db, path, session_id)
            prefix_size = len(prefix)
            next_seq = row[0] + 1 + prefix_size
            if before is not None:
                next_seq = min(next_seq, before)
            cleared = _cleared_sequences(db, session_id)
            order = "DESC" if tail else "ASC"
            events = db.execute(
                f"""SELECT seq, kind, body FROM bayside_events
                    WHERE session = ? AND seq >= ? AND seq < ?
                    AND kind IN ('input', 'message', 'turnStart', 'place')
                    ORDER BY seq {order}""",
                (session_id, max(0, from_seq - prefix_size), next_seq - prefix_size),
            )
            messages = []
            for seq, kind, body in events:
                if seq in cleared:
                    continue
                event = _read_object(body)
                media_seq = seq
                if kind in ("turnStart", "place"):
                    placed = _placed_user_input(db, session_id, seq, event)
                    if placed is None or placed[0] in cleared:
                        continue
                    # A live reader may already have passed the original queue event.
                    _, media_seq, message = placed
                else:
                    if kind == "input" and _is_deferred_user_input(event):
                        continue
                    message = event.get("message")
                if not isinstance(message, dict) or message.get("role") not in _MESSAGE_ROLES:
                    continue
                if resolve_media:
                    _restore_image_data(db, session_id, media_seq, message)
                messages.append((seq + prefix_size, message))
                if tail and len(messages) >= tail:
                    break
            if tail:
                messages.reverse()
            copied = list(enumerate(prefix[from_seq:next_seq], start=from_seq))
            if tail:
                remaining = tail - len(messages)
                copied = copied[-remaining:] if remaining > 0 else []
            return copied + messages, next_seq
    except sqlite3.Error:
        log.warning("Aside 2 transcript store could not be read", exc_info=True)
        return None
