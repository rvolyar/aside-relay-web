"""Private full-text search over Relay-visible titles and conversation messages."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import sqlite3
import unicodedata
from contextlib import closing
from difflib import get_close_matches
from pathlib import Path
from threading import Lock
from collections.abc import Iterator

import httpx

import bayside
import config
import sessions

log = logging.getLogger("aside-relay.search")
_WORDS = re.compile(r"[^\W_]+", re.UNICODE)
_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")
_MARKERS = re.compile("[\x01\x02]")
_LOCK = Lock()
_INDEX: sqlite3.Connection | None = None
_VERSIONS: dict[str, tuple] = {}


async def _candidates(*, archived: str, parent: str, order: str) -> list[dict]:
    async def read(scope: str) -> list[dict]:
        items = []
        cursor = 0
        while cursor is not None:
            page = await sessions.native_session_previews(
                cursor=cursor, limit=200, archived=scope, parent=parent, order=order)
            items.extend({**item, "archived": scope == "only"} for item in page["items"])
            cursor = page["nextCursor"]
        return items

    if archived != "include":
        return await read(archived)
    active, archive = await asyncio.gather(read("exclude"), read("only"))
    return sorted(
        {item["id"]: item for item in archive + active}.values(),
        key=lambda item: (item.get("updatedAt") or "", item["id"]),
        reverse=order == "desc",
    )


async def search(*, query: str, archived: str, parent: str, order: str, limit: int,
                 cursor: int, project_ids: list[str] | None, include_unassigned: bool,
                 statuses: list[str] | None) -> dict:
    items = await _candidates(archived=archived, parent=parent, order=order)
    allowed = {
        item["id"]: item for item in items
        if (not statuses or item.get("status", "idle") in statuses)
        and (not project_ids and not include_unassigned
             or item.get("projectId") in (project_ids or [])
             or include_unassigned and not item.get("projectId"))
    }
    matches = await asyncio.to_thread(
        _indexed_search, items, archived == "include", query, allowed)
    page = matches[cursor:cursor + limit]
    return {
        "items": [{**allowed[sid], "searchSnippet": snippet} for sid, snippet in page],
        "nextCursor": cursor + limit if cursor + limit < len(matches) else None,
    }


async def warm() -> None:
    try:
        items = await _candidates(archived="include", parent="root", order="desc")
        await asyncio.to_thread(_indexed_search, items, True)
    except (httpx.HTTPError, OSError, TimeoutError, sqlite3.Error):
        log.info("Conversation search will warm on the first request")


def _bayside_versions(path: Path) -> tuple[tuple[int, int], dict[str, int]] | None:
    if path.is_symlink() or not path.is_file():
        return None
    try:
        info = path.stat()
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=1.5)) as db:
            return (info.st_dev, info.st_ino), dict(db.execute("SELECT session, last_seq FROM bayside_sessions"))
    except (OSError, sqlite3.Error):
        return None


def _raw_jsonl(path: Path) -> Iterator[dict]:
    with path.open("rb") as file:
        for line in file:
            try:
                value = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(value, dict):
                yield value


def _text(value: str) -> str:
    return " ".join(_MARKERS.sub("", value).split())


def _sync_index(db: sqlite3.Connection, items: list[dict], prune: bool) -> None:
    path = config.ASIDE_USER_DIR / "bayside.sqlite"
    bayside_versions = _bayside_versions(path)
    if prune:
        for sid in _VERSIONS.keys() - {item["id"] for item in items}:
            db.execute("DELETE FROM conversations WHERE rowid = ?", (_VERSIONS.pop(sid)[0],))
    for item in items:
        sid, title = item["id"], _text(item.get("title") or "")
        incognito = item.get("incognito") is True
        directory = None if incognito else sessions.session_dir(sid)
        legacy = (sessions.session_file(sid, "messages.jsonl")
                  if directory and (directory / "messages.jsonl").is_file() else None)
        revision = None if incognito or not bayside_versions else bayside_versions[1].get(sid)
        previous = _VERSIONS.get(sid)
        try:
            if legacy:
                stat = legacy.stat()
                source = (legacy, stat.st_ino, stat.st_size, stat.st_mtime_ns)
            else:
                source = (path, bayside_versions[0], revision) if revision is not None else ()
            preview = "" if incognito else _text(item.get("previewText") or "")
            version = (source, title, preview if not source else "")
            if previous and previous[1] == version:
                continue
            if previous:
                db.execute("DELETE FROM conversations WHERE rowid = ?", (previous[0],))
                del _VERSIONS[sid]
            if legacy:
                messages = _raw_jsonl(legacy)
            elif revision is not None:
                result = bayside.read_messages(path, sid, resolve_media=False)
                if result is None:
                    continue
                messages = (message for _, message in result[0])
            else:
                messages = ()
            by_role: dict[str, list[str]] = {"user": [], "assistant": []}
            for message in messages:
                role = message.get("role")
                if role in ("user", "assistant"):
                    text = _text(" ".join(sessions._texts(message.get("content"))))
                    if text:
                        by_role[role].append(text)
            cursor = db.execute("INSERT INTO conversations VALUES (?, ?, ?, ?)", (
                sid, title, "\n".join(by_role["user"]), "\n".join(by_role["assistant"]) or preview))
            _VERSIONS[sid] = (cursor.lastrowid, version)
        except OSError:
            if sid in _VERSIONS:
                db.execute("DELETE FROM conversations WHERE rowid = ?", (_VERSIONS.pop(sid)[0],))


def _phrase(words: list[str]) -> str:
    return '"' + " ".join(words) + '"'


def _matching(db: sqlite3.Connection, expression: str, allowed: dict[str, dict]) -> list[tuple[str, str]]:
    rows = db.execute("""
        SELECT id, title, snippet(conversations, -1, char(1), char(2), '…', 20) AS passage
        FROM conversations WHERE conversations MATCH ?
        ORDER BY bm25(conversations, 0, 12, 5, 1)
    """, (expression,))
    return [(sid, passage if _MARKERS.sub("", passage) != title else "")
            for sid, title, passage in rows if sid in allowed]


def _ranked_matches(db: sqlite3.Connection, query: str, allowed: dict[str, dict]) -> list[tuple[str, str]]:
    words = _WORDS.findall(query.lower())[:16]
    if not words:
        return _literal_matches(db, query, allowed)
    prefix = [f"{_phrase([word])}*" for word in dict.fromkeys(words)]
    matches = _matching(db, " AND ".join(prefix), allowed)
    if matches:
        # Phrases in a title or user message distinguish a topic from a passing mention.
        tiers: dict[str, int] = {}
        for tier, column in enumerate(("title", "prompts", "replies")):
            for (sid,) in db.execute("SELECT id FROM conversations WHERE conversations MATCH ?",
                                     (f"{column} : {_phrase(words)}",)):
                tiers.setdefault(sid, tier)
        return sorted(matches, key=lambda match: tiers.get(match[0], 3))
    if _CJK.search(query):
        return _literal_matches(db, query, allowed)

    fuzzy = False
    for index, word in enumerate(dict.fromkeys(words)):
        if len(word) < 4 or _matching(db, prefix[index], allowed):
            continue
        vocabulary = (term for (term,) in db.execute(
            "SELECT term FROM vocabulary WHERE length(term) BETWEEN ? AND ?", (len(word) - 1, len(word) + 1)))
        alternatives = get_close_matches(word, vocabulary, n=3, cutoff=1 - 1.6 / len(word))
        if alternatives:
            prefix[index] = "(" + " OR ".join([prefix[index], *(_phrase([term]) + "*" for term in alternatives)]) + ")"
            fuzzy = True
    return _matching(db, " AND ".join(prefix), allowed) if fuzzy else []


def _literal_matches(db: sqlite3.Connection, query: str, allowed: dict[str, dict]) -> list[tuple[str, str]]:
    pattern = re.compile(re.escape(query), re.IGNORECASE)
    results = []
    for sid, title, prompts, replies in db.execute("SELECT * FROM conversations"):
        if sid not in allowed:
            continue
        for text in (title, prompts, replies):
            if match := pattern.search(text):
                start, end = max(0, match.start() - 65), min(len(text), match.end() + 85)
                snippet = (("…" if start else "") + text[start:match.start()] + "\x01" + match[0] + "\x02"
                           + text[match.end():end] + ("…" if end < len(text) else ""))
                results.append((sid, "" if text == title else snippet))
                break
    return results


def _indexed_search(items: list[dict], prune: bool, query: str = "",
                    allowed: dict[str, dict] | None = None) -> list[tuple[str, list[str]]]:
    global _INDEX
    with _LOCK:
        if _INDEX is None:
            _INDEX = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
            _INDEX.executescript("""
                CREATE VIRTUAL TABLE conversations USING fts5(
                    id UNINDEXED, title, prompts, replies,
                    tokenize='porter unicode61 remove_diacritics 2', prefix='2 3 4');
                CREATE VIRTUAL TABLE vocabulary USING fts5vocab(conversations, 'row');
            """)
        _sync_index(_INDEX, items, prune)
        if not query or not allowed:
            return []
        matches = _ranked_matches(_INDEX, unicodedata.normalize("NFKC", query), allowed)
        return [(sid, _MARKERS.split(" ".join(snippet.split())[:320]) if snippet else [])
                for sid, snippet in matches]
