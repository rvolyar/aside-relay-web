"""Search saved conversation text through the authenticated library endpoint."""
from tests.backend import support

import json
import sqlite3
from contextlib import closing
from unittest.mock import patch

import config
import sessions


class SessionSearchTests(support.IsolatedBackendTest):
    async def test_archived_transcript_matches_rank_and_refresh(self):
        target = "SIGNEDRECORD0001"
        mention = "BRIEFMENTION0002"
        hidden = "HIDDENRECORD0003"
        root = self.root / "sessions"
        root.mkdir()

        def write(sid, text, role="user"):
            directory = root / f"chat_{sid}"
            directory.mkdir(exist_ok=True)
            (directory / "messages.jsonl").write_text(
                json.dumps({"role": role, "content": text}) + "\n", encoding="utf-8")

        write(target, "Find an autographed Olivia Rodrigo CD from the official store.")
        write(mention, "Olivia Rodrigo appears in the credits.", "assistant")
        write(hidden, "Olivia Rodrigo vinyl")

        def previews(_procedure, value, **_):
            return ([{"id": target, "title": "Record shopping"}] if value["archived"] == "only"
                    else [{"id": mention, "title": "Film credits"}]) if not value.get("q") else []

        self.native_call.side_effect = previews
        with (patch.object(config, "SESSIONS_DIR", root),
              patch.object(sessions, "_dir_index", {}), patch.object(sessions, "_dir_index_at", 0),
              patch.object(config, "ASIDE_USER_DIR", self.root)):
            async with support.api_client() as client:
                params = {"q": "Olivia Rodrigo", "archived": "include", "limit": 1}
                response = await client.get("/api/native/sessions", params=params)
                self.assertEqual(response.status_code, 200)
                page = response.json()
                self.assertEqual([item["id"] for item in page["items"]], [target])
                self.assertTrue(page["items"][0]["archived"])
                self.assertIn("Olivia Rodrigo", "".join(page["items"][0]["searchSnippet"]))
                second = await client.get("/api/native/sessions", params={**params, "cursor": page["nextCursor"]})
                self.assertEqual([item["id"] for item in second.json()["items"]], [mention])
                typo = await client.get("/api/native/sessions", params={**params, "q": "Olvia Rodrigo CDs"})
                self.assertEqual([item["id"] for item in typo.json()["items"]], [target])
                active = await client.get("/api/native/sessions", params={**params, "archived": "exclude"})
                self.assertEqual([item["id"] for item in active.json()["items"]], [mention])
                write(target, "Find a different record by another artist.")
                updated = await client.get("/api/native/sessions", params=params)
                self.assertEqual([item["id"] for item in updated.json()["items"]], [mention])

    async def test_bayside_search_excludes_cleared_and_internal_messages(self):
        sid = "BAYSIDESEARCH001"
        path = self.root / "bayside.sqlite"
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("""
                CREATE TABLE bayside_sessions (session TEXT PRIMARY KEY, last_seq INTEGER);
                CREATE TABLE bayside_events (session TEXT, seq INTEGER, kind TEXT, body TEXT,
                    PRIMARY KEY (session, seq));
            """)
            db.execute("INSERT INTO bayside_sessions VALUES (?, 3)", (sid,))
            db.executemany("INSERT INTO bayside_events VALUES (?, ?, 'message', ?)", [
                (sid, 1, json.dumps({"message": {"role": "user", "content": "Café tickets"}})),
                (sid, 2, json.dumps({"message": {"role": "assistant", "content": "Try the Lisbon show."}})),
                (sid, 3, json.dumps({"message": {"role": "toolResult", "content": "INTERNALONLY"}})),
            ])
        self.native_call.side_effect = None
        self.native_call.return_value = [{"id": sid, "title": "Travel", "projectId": "music"}]
        with patch.object(config, "ASIDE_USER_DIR", self.root):
            async with support.api_client() as client:
                async def search(query, **filters):
                    response = await client.get("/api/native/sessions", params={"q": query, **filters})
                    self.assertEqual(response.status_code, 200)
                    return [item["id"] for item in response.json()["items"]]

                self.assertEqual(await search("CAFE Lisbon", projectId="music"), [sid])
                self.assertEqual(await search("CAFE Lisbon", projectId="other"), [])
                self.assertEqual(await search("INTERNALONLY"), [])
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("INSERT INTO bayside_events VALUES (?, 4, 'clear', ?)",
                               (sid, json.dumps({"seqs": [1]})))
                    db.execute("UPDATE bayside_sessions SET last_seq = 4 WHERE session = ?", (sid,))
                self.assertEqual(await search("CAFE Lisbon"), [])
                self.assertEqual(await search("Lisbon"), [sid])
