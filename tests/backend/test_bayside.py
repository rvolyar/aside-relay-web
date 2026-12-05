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
