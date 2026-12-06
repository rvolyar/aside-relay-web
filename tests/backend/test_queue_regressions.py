"""Regression coverage for native follow-up queue races."""
import asyncio
from unittest.mock import AsyncMock, patch

from tests.backend import support

import followups
import native_queue


SESSION_ID = support.SESSION_ID


def message(item_id, prompt):
    return {"id": item_id, "prompt": prompt, "attachments": []}


def native_item(item, key):
    native_message = {
        "role": "user",
        "timestamp": key,
        "content": [{"type": "text", "text": item["prompt"]}],
    }
    return {
        **item,
        "status": "queued",
        "native": {"key": key, "message": native_message, "metadata": None},
        "nativePrompt": item["prompt"],
    }


class ControlledNativeQueue:
    def __init__(self):
        self.items = []
        self.enqueue_calls = 0
        self.active_enqueues = 0
        self.max_active_enqueues = 0
        self.enqueue_started = asyncio.Event()
        self.enqueue_release = asyncio.Event()
        self.should_block_enqueue = False
        self.list_started = asyncio.Event()
        self.list_release = asyncio.Event()
        self.should_block_list = False

    def prompt(self, item):
        return item["prompt"]

    async def enqueue(self, _session_id, item):
        self.enqueue_calls += 1
        self.active_enqueues += 1
        self.max_active_enqueues = max(self.max_active_enqueues, self.active_enqueues)
        self.enqueue_started.set()
        try:
            if self.should_block_enqueue:
                await self.enqueue_release.wait()
            value = native_item(item, f"native-{self.enqueue_calls}")
            self.items.append(value)
            return value
        finally:
            self.active_enqueues -= 1

    async def list(self, _session_id):
        snapshot = [dict(item) for item in self.items]
        if self.should_block_list:
            self.should_block_list = False
            self.list_started.set()
            await self.list_release.wait()
        return snapshot

    async def update(self, _session_id, original, update):
        value = native_item(update, original["native"]["key"])
        self.items = [
            value if item["native"]["key"] == original["native"]["key"] else item
            for item in self.items
        ]
        return value


class QueueRegressionTests(support.IsolatedBackendTest):
    def make_queue(self, native):
        return followups.FollowupQueue(
            self.root / "followups.json",
            AsyncMock(return_value=True),
            AsyncMock(return_value=True),
            AsyncMock(),
            native,
        )

    async def test_native_enqueue_ignores_another_clients_new_message(self):
        queue = native_queue.NativeQueue(lambda item: item["prompt"])
        old = native_item(message("old", "Old"), "old")["native"]["message"]
        own = native_item(message("own", "Mine"), "own")["native"]["message"]
        other = native_item(message("other", "Other"), "other")["native"]["message"]
        self.native_call.side_effect = [
            {"queuedMessages": [old]},
            {"queuedMessages": [old, own, other]},
        ]

        with patch("native_queue.runner.queue", new=AsyncMock(return_value=True)), \
                patch("native_queue.asyncio.sleep", new=AsyncMock()):
            result = await queue.enqueue(SESSION_ID, message("local", "Mine"))

        self.assertEqual(result["prompt"], "Mine")
        self.assertEqual(result["native"]["message"], own)

    async def test_same_session_native_enqueues_keep_their_local_ids(self):
        native = ControlledNativeQueue()
        native.should_block_enqueue = True
        queue = self.make_queue(native)

        first = asyncio.create_task(queue.enqueue(SESSION_ID, message("first", "Same")))
        await asyncio.wait_for(native.enqueue_started.wait(), timeout=1)
        native.enqueue_started.clear()
        second = asyncio.create_task(queue.enqueue(SESSION_ID, message("second", "Same")))
        await asyncio.sleep(0)

        self.assertEqual(native.enqueue_calls, 1)
        self.assertFalse(native.enqueue_started.is_set())
        native.enqueue_release.set()
        await asyncio.wait_for(asyncio.gather(first, second), timeout=1)
        result = await queue.get(SESSION_ID)

        self.assertEqual(native.max_active_enqueues, 1)
        self.assertEqual({item["id"] for item in result["items"]}, {"first", "second"})

    async def test_native_sync_cannot_apply_a_snapshot_taken_before_edit(self):
        native = ControlledNativeQueue()
        queue = self.make_queue(native)
        await queue.enqueue(SESSION_ID, message("edit", "Before"))
        native.should_block_list = True

        sync = asyncio.create_task(queue._sync_native(SESSION_ID))
        await asyncio.wait_for(native.list_started.wait(), timeout=1)
        edit = asyncio.create_task(
            queue.edit(SESSION_ID, "edit", {"prompt": "After"}, False)
        )
        await asyncio.sleep(0)
        native.list_release.set()
        await asyncio.wait_for(asyncio.gather(sync, edit), timeout=1)

        result = await queue.get(SESSION_ID)
        self.assertEqual(result["items"][0]["prompt"], "After")
        self.assertEqual(result["items"][0]["status"], "queued")


    async def test_restart_pauses_queue_when_an_edit_lease_expired(self):
        path = self.root / "followups.json"
        running = AsyncMock(return_value=False)
        deliver = AsyncMock(return_value=True)
        changed = AsyncMock()
        queue = followups.FollowupQueue(path, running, deliver, changed)
        with patch("followups.time.time", return_value=1000):
            await queue.enqueue(SESSION_ID, message("draft", "Still editing"))
            await queue.edit(SESSION_ID, "draft", None, True)

        with patch("followups.time.time", return_value=1301):
            restarted = followups.FollowupQueue(path, running, deliver, changed)
            await restarted._drain_one(SESSION_ID)
            result = await restarted.get(SESSION_ID)
            self.assertTrue(result["isPaused"])
            self.assertFalse(result["items"][0]["isEditing"])
            deliver.assert_not_awaited()

            await restarted.resume(SESSION_ID)
            await restarted._drain_one(SESSION_ID)
            await restarted.enqueue(SESSION_ID, message("draft", "Retry"))
            await restarted._drain_one(SESSION_ID)
            deliver.assert_awaited_once()
            self.assertEqual((await restarted.get(SESSION_ID))["items"], [])

    async def test_native_refresh_does_not_claim_a_local_item_by_text(self):
        native = ControlledNativeQueue()
        queue = self.make_queue(native)
        queue.is_running.return_value = False
        await queue.enqueue(SESSION_ID, {
            **message("local", "Same text"),
            "attachments": [{"id": "photo"}],
        })
        native.items = [native_item(message("external", "Same text"), "external-key")]

        result = await queue.get(SESSION_ID)
        self.assertEqual([item["id"] for item in result["items"]], ["local", "external"])
        native.items.clear()
        result = await queue.get(SESSION_ID)
        self.assertEqual([item["id"] for item in result["items"]], ["local"])
        self.assertEqual(result["items"][0]["attachments"], [{"id": "photo"}])

    async def test_pause_during_running_check_keeps_new_item_local(self):
        native = ControlledNativeQueue()
        queue = self.make_queue(native)
        queue.is_running.return_value = False
        await queue.enqueue(SESSION_ID, message("first", "First"))
        running_started = asyncio.Event()
        running_release = asyncio.Event()

        async def running(_session_id):
            running_started.set()
            await running_release.wait()
            return True

        queue.is_running.side_effect = running
        enqueue = asyncio.create_task(queue.enqueue(SESSION_ID, message("next", "Next")))
        await asyncio.wait_for(running_started.wait(), timeout=1)
        await queue.pause(SESSION_ID)
        running_release.set()
        result = await asyncio.wait_for(enqueue, timeout=1)

        self.assertTrue(result["isPaused"])
        self.assertEqual([item["id"] for item in result["items"]], ["first", "next"])
        self.assertEqual(native.enqueue_calls, 0)

    async def test_confirmed_native_enqueue_is_not_retried_after_read_failure(self):
        adapter = native_queue.NativeQueue(lambda item: item["prompt"])
        queue = self.make_queue(adapter)
        adapter.list = AsyncMock(side_effect=[
            [],
            *(native_queue.NativeQueueError("temporary read failure")
              for _ in native_queue._POLL_DELAYS),
        ])
        submit = AsyncMock(return_value=True)

        with patch("native_queue.runner.queue", new=submit), \
                patch("native_queue.asyncio.sleep", new=AsyncMock()):
            item = message("next", "Next")
            result = await queue.enqueue(SESSION_ID, item)
            self.assertEqual(result, {"items": [], "isPaused": False})
            await queue.enqueue(SESSION_ID, item)
            submit.assert_awaited_once()
