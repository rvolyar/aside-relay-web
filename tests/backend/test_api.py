"""HTTP authentication, run lifecycle, queue errors, and request recovery."""
import json
import re
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from tests.backend import support

import followups
import native_queue
import server


class ApiTests(support.IsolatedBackendTest):
    async def test_every_protected_http_route_rejects_missing_and_wrong_credentials(self):
        protected = []
        for route in server.app.routes:
            dependant = getattr(route, "dependant", None)
            if dependant and any(item.call is server.require_auth for item in dependant.dependencies):
                protected.extend((route.path, method) for method in route.methods)
        for router in (server.native_sessions.router, server.native_sessions.projects_router,
                       server.native_files.router, server.native_browser.router, server.native_workspace.router):
            protected.extend((route.path, method) for route in router.routes for method in route.methods)
        self.assertIn(('/api/native/browser/tabs/{target_id}/control', 'POST'), protected)
        self.assertIn(('/api/native/sessions', 'GET'), protected)
        self.assertGreater(len(protected), 40)
        async with support.api_client() as client:
            for path, method in protected:
                path = re.sub(r"\{[^}]+\}", support.SESSION_ID, path)
                for headers in ({}, {"Authorization": "Bearer wrong"}):
                    with self.subTest(path=path, method=method, headers=bool(headers)):
                        client.headers.clear()
                        response = await client.request(method, path, json={}, headers=headers)
                        self.assertEqual(response.status_code, 401)
        self.native_call.assert_not_awaited()

    async def test_header_and_http_only_cookie_authenticate_but_query_token_does_not(self):
        with patch("server.sessions.session_status", new=AsyncMock(return_value="idle")), \
                patch("server.runner.get_run", return_value=None):
            async with support.api_client() as client:
                self.assertEqual((await client.get(f"/api/sessions/{support.SESSION_ID}/status")).status_code, 200)
                client.headers.clear()
                response = await client.get(f"/api/sessions/{support.SESSION_ID}/status?token={support.TEST_TOKEN}")
                self.assertEqual(response.status_code, 401)
                client.cookies.set(server.COOKIE, support.TEST_TOKEN)
                self.assertEqual((await client.get(f"/api/sessions/{support.SESSION_ID}/status")).status_code, 200)

    async def test_remote_bootstrap_rejects_spoofed_loopback_and_bad_access_assertion(self):
        with patch("server.cfaccess.verify", new=AsyncMock(return_value=None)):
            async with support.api_client() as client:
                client.headers.clear()
                for headers, status in (({}, 401), ({"X-Forwarded-For": "127.0.0.1", "X-Forwarded-Host": "localhost"}, 401), ({"cf-access-jwt-assertion": "invalid"}, 403)):
                    with self.subTest(headers=headers):
                        response = await client.get('/api/web-token', headers=headers)
                        self.assertEqual(response.status_code, status)
                        self.assertNotIn(support.TEST_TOKEN, response.text)

    async def test_authenticated_bootstrap_sets_secure_http_only_cookie(self):
        async with support.api_client() as client:
            response = await client.post('https://isolated-tests.local/api/auth')
        self.assertEqual(response.status_code, 200)
        cookie = response.headers['set-cookie'].lower()
        for attribute in ('httponly', 'secure', 'samesite=lax', 'path=/'):
            self.assertIn(attribute, cookie)

    async def test_model_catalog_normalizes_default_and_session_model_speed(self):
        current = {"provider": "openai-codex", "modelId": "synthetic", "thinkingLevel": "high"}
        available = [{"provider": "openai-codex", "id": "synthetic", "name": "Synthetic",
                      "availableThinkingLevels": ["low", "high"], "supportsFastMode": True}]
        expected_items = [{"provider": "openai-codex", "id": "synthetic", "name": "Synthetic",
                           "thinkingLevels": ["low", "high"], "supportsFastMode": True}]
        for native_speed, fast_mode in (({"speed": "fast"}, True), ({"speed": "standard"}, False),
                                        ({"fastMode": True}, True), ({}, False)):
            native_model = {**current, **native_speed}
            with self.subTest(native_speed=native_speed):
                self.native_call.side_effect = [available, native_model, available, {"model": native_model}]
                with patch("server.sessions.session_dir", return_value=self.root):
                    async with support.api_client() as client:
                        default = await client.get("/api/models")
                        existing = await client.get("/api/models", params={"session_id": support.SESSION_ID})
                for response in (default, existing):
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json(), {"items": expected_items,
                                                       "current": {**current, "fastMode": fast_mode}})

    async def test_model_update_preserves_fast_only_for_a_supported_model(self):
        selection = {"provider": "openai-codex", "modelId": "synthetic", "thinkingLevel": "high"}
        previous = {"provider": "openai-codex", "modelId": "previous", "thinkingLevel": "low"}
        for speed_key, fast, default in (("speed", "fast", "standard"), ("fastMode", True, False)):
            for supports_fast in (True, False):
                native_model = {**selection, speed_key: fast if supports_fast else default}
                available = [{"provider": "openai-codex", "id": "synthetic",
                              "availableThinkingLevels": ["low", "high"], "supportsFastMode": supports_fast}]
                with self.subTest(speed_key=speed_key, supports_fast=supports_fast):
                    self.native_call.reset_mock()
                    self.native_call.side_effect = [available, {"model": {**previous, speed_key: fast}},
                                                    {"model": native_model}]
                    with patch("server.sessions.session_dir", return_value=self.root):
                        async with support.api_client() as client:
                            response = await client.put(f"/api/sessions/{support.SESSION_ID}/model", json=selection)
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json(), {**selection, "fastMode": supports_fast})
                    self.native_call.assert_awaited_with("sessions.update", {
                        "accountId": server.ACCOUNT_ID, "sessionId": support.SESSION_ID, "model": native_model,
                    }, mutation=True)

    async def test_message_history_pages_have_exclusive_cursors_and_rewrite_sandbox_links(self):
        url = f"/api/sessions/{support.SESSION_ID}/messages"
        session_file = f"/Users/relay/.aside/u/0/sessions/2026-12-01_{support.SESSION_ID}/artifacts/clip.mp4"
        content = f"[Clip](sandbox:{session_file}) ![Image](sandbox://{session_file})"
        log = self.root / "messages.jsonl"
        rows = [
            {"role": "user", "content": "First", "timestamp": 1},
            {"role": "assistant", "content": content, "timestamp": 2},
            {"role": "turn-lifecycle", "timestamp": 3},
            {"role": "user", "content": "Second", "timestamp": 4},
            {"role": "assistant", "content": "Latest", "timestamp": 5},
        ]
        log.write_text("".join(json.dumps(row) + "\n" for row in rows))
        with patch("server.sessions.session_dir", return_value=self.root), \
                patch("server.sessions.session_runtime", new=AsyncMock(return_value={"status": "idle", "incognito": False, "ephemeral": False})):
            async with support.api_client() as client:
                latest = (await client.get(url, params={"tail": 2})).json()
                older = (await client.get(url, params={"tail": 2, "before": 3})).json()
                empty = (await client.get(url, params={"tail": 2, "before": 0})).json()

        self.assertEqual([m["seq"] for m in latest["messages"]], [3, 4])
        self.assertTrue(latest["hasOlder"])
        self.assertEqual(latest["nextSeq"], 5)
        self.assertTrue(latest["cacheable"])
        self.assertEqual(latest["offset"], log.stat().st_size)
        self.assertEqual([m["seq"] for m in older["messages"]], [0, 1])
        self.assertFalse(older["hasOlder"])
        link = f"/api/sessions/{support.SESSION_ID}/file/artifacts/clip.mp4"
        self.assertEqual(older["messages"][1]["blocks"][0]["text"], f"[Clip]({link}) ![Image]({link})")
        self.assertEqual(empty["messages"], [])
        self.assertFalse(empty["hasOlder"])

    async def test_new_run_forwards_options_and_returns_acceptance_without_waiting_for_answer(self):
        run = SimpleNamespace(session_id=support.SESSION_ID, stream_id="run-1", running=True)
        start = AsyncMock(return_value=run)
        with patch("server.runner.start_run", new=start), patch.object(server.hub, "ensure_stream"), \
                patch.object(server.hub, "watch_run", new=AsyncMock()):
            async with support.api_client() as client:
                response = await client.post('/api/runs', json={"prompt": " Hello ", "model": "model", "effort": "high", "mode": "incognito", "projectId": "project-1"})
        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.json(), {"sessionId": support.SESSION_ID, "runId": "run-1", "running": True})
        self.assertEqual(start.await_args.args, ("Hello",))
        self.assertTrue(start.await_args.kwargs['incognito'])
        self.assertEqual(start.await_args.kwargs['project_id'], 'project-1')

    async def test_history_cache_requires_explicit_non_private_runtime_flags(self):
        async with support.api_client() as client:
            for runtime in (
                {},
                {"status": "idle"},
                {"status": "idle", "incognito": True, "ephemeral": False},
                {"status": "idle", "incognito": False, "ephemeral": True},
            ):
                with self.subTest(runtime=runtime), patch("server.sessions.session_runtime", new=AsyncMock(return_value=runtime)):
                    response = await client.get(f"/api/sessions/{support.SESSION_ID}/messages?tail=2")
                    self.assertEqual(response.status_code, 200)
                    self.assertFalse(response.json()["cacheable"])

    async def test_native_child_history_pages_without_renumbering_live_turns(self):
        transcript = {
            "old": [{"role": "user", "content": "Earlier question"}, {"role": "assistant", "content": "Earlier answer"}],
            "new": [{"role": "user", "content": "New question"}, {"role": "assistant", "content": "New answer"}],
        }

        def native(procedure, request):
            if procedure == "sessions.get":
                return {"id": support.SESSION_ID, "trigger": {"type": trigger_type}, "status": "idle"}
            if procedure == "sessions.turns.list":
                if request.get("cursor", 8) <= 7:
                    return {"transcriptRevision": 1, "turns": [{"id": "old", "ordinal": 3}]}
                return {"transcriptRevision": 1, "turns": [{"id": "new", "ordinal": 7}], "nextCursor": 7}
            if procedure == "sessions.turns.messages":
                return {"messages": transcript[request["turnId"]]}
            self.fail(f"Unexpected native procedure {procedure}")

        self.native_call.side_effect = native
        path = f"/api/sessions/{support.SESSION_ID}/messages"
        for trigger_type in ("sidechat", "subagent"):
            with self.subTest(trigger=trigger_type), patch("server.sessions.session_dir", return_value=self.root):
                async with support.api_client() as client:
                    page = (await client.get(path, params={"tail": 2})).json()
                    self.assertEqual([m["blocks"][0]["text"] for m in page["messages"]], ["New question", "New answer"])
                    before = page["messages"][0]["seq"]
                    older = (await client.get(path, params={"tail": 2, "before": before})).json()
                    all_messages = (await client.get(path, params={"tail": 5})).json()

                self.assertTrue(page["hasOlder"])
                self.assertFalse(older["hasOlder"])
                self.assertEqual([m["blocks"][0]["text"] for m in older["messages"]], ["Earlier question", "Earlier answer"])
                self.assertEqual(all_messages["messages"], older["messages"] + page["messages"])

    async def test_invalid_run_input_never_launches_an_agent(self):
        start = AsyncMock()
        with patch("server.runner.start_run", new=start):
            async with support.api_client() as client:
                for payload in ({}, {"prompt": " "}, {"prompt": False}, {"prompt": "Hi", "mode": "unknown"}, {"prompt": "Hi", "projectId": False}, {"prompt": "Hi", "model": {}}):
                    with self.subTest(payload=payload):
                        self.assertEqual((await client.post('/api/runs', json=payload)).status_code, 400)
        start.assert_not_awaited()

    async def test_failed_launch_hides_cli_update_account_and_email_diagnostics(self):
        secret_log = 'Aside CLI update available user@example.test /Users/private/account-token'
        with patch("server.runner.start_run", new=AsyncMock(side_effect=RuntimeError(secret_log))), patch("server.log.exception"):
            async with support.api_client() as client:
                response = await client.post('/api/runs', json={"prompt": "Hello"})
        self.assertEqual(response.status_code, 502)
        self.assertNotIn(secret_log, response.text)
        self.assertNotIn('user@example.test', response.text)

    async def test_continue_rejects_missing_or_busy_session_without_duplicate_launch(self):
        start = AsyncMock()
        with patch("server.runner.continue_run", new=start):
            async with support.api_client() as client:
                with patch("server.sessions.session_dir", return_value=None):
                    response = await client.post(f'/api/sessions/{support.SESSION_ID}/messages', json={"prompt": "Hello"})
                    self.assertEqual(response.status_code, 404)
                with patch("server.sessions.session_dir", return_value=self.root), patch("server.runner.get_run", return_value=SimpleNamespace(running=True)):
                    response = await client.post(f'/api/sessions/{support.SESSION_ID}/messages', json={"prompt": "Hello"})
                    self.assertEqual(response.status_code, 409)
        start.assert_not_awaited()

    async def test_abort_pauses_queue_before_stopping_run(self):
        operations = []
        async def pause(session_id): operations.append(('pause', session_id))
        async def abort(session_id): operations.append(('abort', session_id)); return True
        with patch.object(server.followup_queue, 'pause', side_effect=pause), patch("server.runner.abort", new=AsyncMock(side_effect=abort)):
            async with support.api_client() as client:
                response = await client.post(f'/api/sessions/{support.SESSION_ID}/abort')
        self.assertEqual(response.json(), {"aborted": True})
        self.assertEqual(operations, [('pause', support.SESSION_ID), ('abort', support.SESSION_ID)])

    async def test_default_steer_delivery_enqueues_then_steers_only_if_still_pending(self):
        item_id = str(uuid.uuid4())
        pending = {"items": [{"id": item_id}], "isPaused": False}
        enqueue = AsyncMock(return_value=pending)
        steer = AsyncMock(return_value={"items": [], "isPaused": False})
        with patch("server.sessions.session_dir", return_value=self.root), patch.object(server.followup_queue, 'enqueue', new=enqueue), patch.object(server.followup_queue, 'steer', new=steer):
            async with support.api_client() as client:
                response = await client.post(f'/api/sessions/{support.SESSION_ID}/followups', json={"id": item_id, "prompt": "Follow up", "delivery": "steer"})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['items'], [])
                steer.assert_awaited_once()
                enqueue.return_value = {"items": [], "isPaused": False}
                steer.reset_mock()
                response = await client.post(f'/api/sessions/{support.SESSION_ID}/followups', json={"id": item_id, "prompt": "Follow up", "delivery": "steer"})
                self.assertEqual(response.status_code, 200)
                steer.assert_not_awaited()

    async def test_queue_conflicts_and_native_errors_have_actionable_statuses(self):
        item_id = str(uuid.uuid4())
        path = f'/api/sessions/{support.SESSION_ID}/followups/{item_id}'
        with patch("server.sessions.session_dir", return_value=self.root):
            async with support.api_client() as client:
                for error, status in ((followups.ItemNotFound(), 404), (followups.ItemSending(), 409), (native_queue.NativeQueueError('private daemon log'), 502)):
                    with self.subTest(error=type(error).__name__), patch.object(server.followup_queue, 'delete', new=AsyncMock(side_effect=error)):
                        response = await client.delete(path)
                        self.assertEqual(response.status_code, status)
                        self.assertNotIn('private daemon log', response.text)

    async def test_queue_accepts_an_archived_chat_omitted_from_the_cli_list(self):
        self.native_call.side_effect = None
        self.native_call.return_value = {"status": "idle", "archivedAt": 1796420000}
        queue = followups.FollowupQueue(
            self.root / "followups.json", server._queue_is_running, AsyncMock(), AsyncMock(),
            server.native_followups,
        )
        message_id = str(uuid.uuid4())
        with patch("server.sessions.session_dir", return_value=self.root), \
                patch("server.sessions.live_sessions", new=AsyncMock(return_value=[])) as cli_list, \
                patch.object(server, "followup_queue", queue):
            async with support.api_client() as client:
                response = await client.post(f"/api/sessions/{support.SESSION_ID}/followups",
                                             json={"id": message_id, "prompt": "Archived follow-up"})

        self.assertEqual(response.status_code, 200)
        self.assertEqual([item["id"] for item in response.json()["items"]], [message_id])
        cli_list.assert_not_awaited()
        self.native_call.assert_awaited_once_with(
            "sessions.get", {"accountId": server.ACCOUNT_ID, "sessionId": support.SESSION_ID},
        )

    async def test_run_receipt_recovers_disconnect_without_exposing_internal_timestamps(self):
        request_id = str(uuid.uuid4())
        with patch.object(server, '_run_requests', {}):
            first, accepted = server._begin_run_request(request_id)
            repeated, again = server._begin_run_request(request_id)
            self.assertTrue(accepted)
            self.assertFalse(again)
            self.assertIs(first, repeated)
            server._finish_run_request(request_id, {
                "status": "started", "sessionId": support.SESSION_ID, "runId": "run-1",
            })
            async with support.api_client() as client:
                response = await client.get(f'/api/run-requests/{request_id}')
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {"status": "started", "sessionId": support.SESSION_ID, "runId": "run-1"})
