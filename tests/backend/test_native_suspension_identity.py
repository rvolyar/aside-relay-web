"""A Relay reply only resolves the approval or question shown to its user."""
from tests.backend import support


class NativeSuspensionIdentityTests(support.IsolatedBackendTest):
    async def test_each_native_identity_field_is_bound_to_the_displayed_prompt(self):
        for command, kind, body, mutation in (
            ("resolve-suspension", "approval", {"response": {"verdict": "deny"}}, "sessions.resolveSuspension"),
            ("cancel-question", "ask-user-question", {}, "sessions.interrupt"),
        ):
            for field, replacement in (
                ("id", "new-prompt"),
                ("requestId", "new-request"),
                ("toolCallId", "new-tool"),
                ("tool_call_id", "new-legacy-tool"),
                ("kind", "action-confirmation"),
            ):
                with self.subTest(command=command, field=field):
                    self.native_call.reset_mock()
                    suspension = {"kind": kind, "id": "sample-prompt", "requestId": "sample-request",
                                  "toolCallId": "sample-tool", "tool_call_id": "sample-legacy-tool"}

                    async def dispatch(procedure, value, *, mutation=False):
                        if procedure == "sessions.get":
                            return {"id": support.SESSION_ID, "suspension": suspension}
                        if mutation:
                            return {"status": "running"}
                        return []

                    self.native_call.side_effect = dispatch
                    path = f"/api/native/sessions/{support.SESSION_ID}"
                    async with support.api_client() as client:
                        snapshot = await client.get(path, params={"brief": "true"})
                        old_key = snapshot.json()["suspensionKey"]
                        suspension[field] = replacement
                        response = await client.post(path + "/command",
                            json={"command": command, "suspensionKey": old_key, **body})
                        self.assertEqual(response.status_code, 409, response.text)
                        self.assertFalse(any(call.kwargs.get("mutation") for call in self.native_call.await_args_list))

                        if field != "kind":
                            snapshot = await client.get(path, params={"brief": "true"})
                            current_key = snapshot.json()["suspensionKey"]
                            self.assertNotEqual(current_key, old_key)
                            response = await client.post(path + "/command",
                                json={"command": command, "suspensionKey": current_key, **body})
                            self.assertEqual(response.status_code, 200, response.text)
                            self.assertEqual(self.native_call.await_args.args[0], mutation)
                            self.assertIs(self.native_call.await_args.kwargs["mutation"], True)

    async def test_unkeyed_native_prompt_and_unkeyed_client_reply_are_not_forwarded(self):
        self.native_call.side_effect = None
        self.native_call.return_value = {"id": support.SESSION_ID, "suspension": {"kind": "ask-user-question"}}
        async with support.api_client() as client:
            path = f"/api/native/sessions/{support.SESSION_ID}/command"
            for body, expected in (
                ({"command": "cancel-question", "suspensionKey": "previous"}, 409),
                ({"command": "cancel-question"}, 400),
                ({"command": "cancel-question", "suspensionKey": ""}, 400),
            ):
                response = await client.post(path, json=body)
                self.assertEqual(response.status_code, expected, response.text)
        self.assertFalse(any(call.kwargs.get("mutation") for call in self.native_call.await_args_list))

    async def test_question_with_tool_call_id_as_its_visible_identity_still_resolves(self):
        async def dispatch(procedure, value, *, mutation=False):
            if procedure == "sessions.get":
                return {"id": support.SESSION_ID, "suspension": {
                    "kind": "ask-user-question", "toolCallId": "question-tool",
                }}
            return [] if not mutation else {"status": "running"}

        self.native_call.side_effect = dispatch
        path = f"/api/native/sessions/{support.SESSION_ID}"
        async with support.api_client() as client:
            snapshot = await client.get(path, params={"brief": "true"})
            response = await client.post(
                path + "/command",
                json={
                    "command": "resolve-suspension", "suspensionKey": snapshot.json()["suspensionKey"],
                    "response": {"answers": [{"header": "Choice", "answer": "Sample"}]},
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        method = self.native_call.await_args_list[-1]
        self.assertEqual(method.args[0], "sessions.resolveSuspension")
        self.assertEqual(method.args[1]["toolCallId"], "question-tool")
        self.assertNotIn("suspensionId", method.args[1])
        self.assertTrue(method.kwargs["mutation"])
