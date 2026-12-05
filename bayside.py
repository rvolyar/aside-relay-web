"""Read the local Aside 2 transcript without modifying Aside's database."""
from __future__ import annotations

import base64
import json
import logging
import sqlite3
from contextlib import closing
from pathlib import Path

log = logging.getLogger("aside-relay.bayside")
_MESSAGE_ROLES = ("user", "assistant", "toolResult", "system-message")
_MAX_IMAGE_BYTES = 32 * 1024 * 1024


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

    Sequence values are original Bayside event numbers. The upper bound is
    exclusive. Clear events apply to the entire view, even while paging older turns.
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
            next_seq = row[0] + 1
            if before is not None:
                next_seq = min(next_seq, before)
            cleared = _cleared_sequences(db, session_id)
            order = "DESC" if tail else "ASC"
            events = db.execute(
                f"""SELECT seq, body FROM bayside_events
                    WHERE session = ? AND seq >= ? AND seq < ? AND kind IN ('input', 'message')
                    ORDER BY seq {order}""",
                (session_id, from_seq, next_seq),
            )
            messages = []
            for seq, body in events:
                if seq in cleared:
                    continue
                message = _read_object(body).get("message")
                if not isinstance(message, dict) or message.get("role") not in _MESSAGE_ROLES:
                    continue
                if resolve_media:
                    _restore_image_data(db, session_id, seq, message)
                messages.append((seq, message))
                if tail and len(messages) >= tail:
                    break
            if tail:
                messages.reverse()
            return messages, next_seq
    except sqlite3.Error:
        log.warning("Aside 2 transcript store could not be read", exc_info=True)
        return None
