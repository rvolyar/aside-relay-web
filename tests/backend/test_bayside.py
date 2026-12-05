from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

import bayside


class BaysideTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "bayside.sqlite"
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE bayside_sessions (session TEXT PRIMARY KEY, last_seq INTEGER);
                CREATE TABLE bayside_events (session TEXT, seq INTEGER, kind TEXT, body TEXT,
                    PRIMARY KEY (session, seq));
                CREATE TABLE bayside_blobs (key TEXT, part INTEGER, data BLOB, PRIMARY KEY (key, part));
                CREATE TABLE bayside_media_refs (key TEXT, session TEXT, seq INTEGER,
                    PRIMARY KEY (key, session, seq));
                INSERT INTO bayside_sessions VALUES ('demo', 9), ('other', 1);
                INSERT INTO bayside_blobs VALUES ('preview', 0, x'610062'), ('preview', 1, x'63');
                INSERT INTO bayside_media_refs VALUES ('preview', 'demo', 7);
            """)
            for session, seq, kind, body in [
                ("demo", 1, "input", {"message": {"role": "user", "content": "Hi"}}),
                ("demo", 2, "turnStart", {}),
                ("demo", 3, "message", {"message": {"role": "assistant", "content": "Removed"}}),
                ("demo", 4, "message", {"message": {"role": ["invalid"], "content": "Skip"}}),
                ("demo", 5, "message", {"message": {"role": "assistant", "content": "Retained"}}),
                ("demo", 6, "clear", {"seqs": [3]}),
                ("demo", 7, "message", {"message": {"role": "toolResult", "content": [
                    {"type": "image", "data": "", "ref": "preview"},
                ]}}),
                ("demo", 9, "turnEnd", {}),
                ("other", 1, "message", {"message": {"role": "toolResult", "content": [
                    {"type": "image", "data": "", "ref": "preview"},
                ]}}),
            ]:
                db.execute("INSERT INTO bayside_events VALUES (?, ?, ?, ?)",
                           (session, seq, kind, json.dumps(body)))
            db.commit()

    def test_pagination_and_tail_project_clears_against_the_latest_state(self):
        older, cursor = bayside.read_messages(self.path, "demo", before=5)
        self.assertEqual(([seq for seq, _ in older], cursor), ([1], 5))
        page, cursor = bayside.read_messages(self.path, "demo", tail=2)
        self.assertEqual(([seq for seq, _ in page], cursor), ([5, 7], 10))
        self.assertEqual(bayside.read_messages(self.path, "demo", from_seq=10), ([], 10))
        self.assertIsNone(bayside.read_messages(self.path, "missing"))

    def test_image_parts_rehydrate_only_for_the_owning_event(self):
        rows, _ = bayside.read_messages(self.path, "demo", from_seq=7)
        self.assertEqual(rows[0][1]["content"][0]["data"], "YQBiYw==")
        rows, _ = bayside.read_messages(self.path, "other")
        self.assertEqual(rows[0][1]["content"][0]["data"], "")
        rows, _ = bayside.read_messages(self.path, "demo", from_seq=7, resolve_media=False)
        self.assertEqual(rows[0][1]["content"][0]["data"], "")

    def test_steer_replaces_a_canceled_followup_and_appears_only_on_placement(self):
        text = "Use the updated location"

        def write(*events):
            with closing(sqlite3.connect(self.path)) as db, db:
                db.executemany("INSERT INTO bayside_events VALUES ('steer', ?, ?, ?)",
                               ((seq, kind, json.dumps(body)) for seq, kind, body in events))
                db.execute("INSERT OR REPLACE INTO bayside_sessions VALUES ('steer', ?)",
                           (events[-1][0],))

        def input_event(seq, request_id, mode):
            return seq, "input", {
                "requestId": request_id, "mode": mode,
                "message": {"role": "user", "timestamp": seq, "content": text},
            }

        write(input_event(0, "original", "followUp"),
              (1, "message", {"message": {"role": "assistant", "content": "Working"}}))
        rows, cursor = bayside.read_messages(self.path, "steer")
        self.assertEqual([seq for seq, _ in rows], [1])
        self.assertEqual(cursor, 2)

        write((2, "cancel", {"requestId": "original"}),
              input_event(3, "steered", "steer"))
        self.assertEqual(bayside.read_messages(self.path, "steer", from_seq=cursor), ([], 4))

        # Older placement events identify the input only by requestId.
        write((4, "place", {"requestId": "steered", "turnId": "turn"}),
              input_event(5, "repeat", "followUp"),
              (6, "turnStart", {"requestId": "repeat", "inputSeq": 5, "turnId": "next"}))
        rows, cursor = bayside.read_messages(self.path, "steer", from_seq=4)
        self.assertEqual([(seq, body["timestamp"], body["content"]) for seq, body in rows],
                         [(4, 3, text), (6, 5, text)])
        self.assertEqual(cursor, 7)
        self.assertEqual([seq for seq, _ in bayside.read_messages(self.path, "steer", before=4)[0]], [1])
        self.assertEqual([seq for seq, _ in bayside.read_messages(self.path, "steer", tail=2)[0]], [4, 6])

    def test_placed_followup_uses_edited_content_and_its_media_after_the_cursor(self):
        message = {"role": "user", "content": [
            {"type": "text", "text": "Edited"},
            {"type": "image", "data": "", "ref": "preview"},
        ]}
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO bayside_sessions VALUES ('edited', 8)")
            db.execute("INSERT INTO bayside_media_refs VALUES ('preview', 'edited', 5)")
            events = [
                (1, "input", {"requestId": "queued", "mode": "followUp",
                              "message": {"role": "user", "content": "Original"}}),
                (5, "update", {"requestId": "queued", "message": message}),
                (6, "update", {"requestId": "queued", "mode": "steer"}),
                (8, "place", {"requestId": "queued", "inputSeq": 1, "turnId": "turn"}),
            ]
            db.executemany("INSERT INTO bayside_events VALUES ('edited', ?, ?, ?)",
                           ((seq, kind, json.dumps(body)) for seq, kind, body in events))
        rows, cursor = bayside.read_messages(self.path, "edited", from_seq=7)
        self.assertEqual(cursor, 9)
        self.assertEqual(len(rows), 1)
        seq, body = rows[0]
        self.assertEqual(seq, 8)
        self.assertEqual(body["content"][0]["text"], "Edited")
        self.assertEqual(body["content"][1]["data"], "YQBiYw==")

    def test_fork_copies_its_snapshot_before_paginating_live_branch_events(self):
        prefix = [{"role": "user", "content": "Original"}, {"role": "assistant", "content": "Copied reply"}]
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("INSERT INTO bayside_sessions VALUES ('branch', 5)")
            db.execute("INSERT INTO bayside_blobs VALUES ('fork-prefix', 0, ?)", (json.dumps(prefix).encode(),))
            for seq, kind, body in [
                (1, "fork", {"prefixBlob": "fork-prefix"}),
                (4, "input", {"message": {"role": "user", "content": "Continue branch"}}),
                (5, "message", {"message": {"role": "assistant", "content": "New branch reply"}}),
            ]:
                db.execute("INSERT INTO bayside_events VALUES ('branch', ?, ?, ?)", (seq, kind, json.dumps(body)))
            db.commit()

        rows, cursor = bayside.read_messages(self.path, "branch", tail=3)
        self.assertEqual([(seq, body["content"]) for seq, body in rows],
                         [(1, "Copied reply"), (6, "Continue branch"), (7, "New branch reply")])
        self.assertEqual(cursor, 8)
        self.assertEqual(bayside.read_messages(self.path, "branch", before=6), (list(enumerate(prefix)), 6))
        self.assertEqual(bayside.read_messages(self.path, "branch", from_seq=6), (rows[1:], 8))
