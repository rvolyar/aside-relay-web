"""Browser boundary regressions using real authenticated ASGI requests."""
import json
import subprocess
from tests.backend import support

from unittest.mock import AsyncMock, patch

import browser


class BrowserControlContractTests(support.IsolatedBackendTest):
    async def test_open_tab_rejects_non_web_and_malformed_destinations(self):
        opened = AsyncMock(return_value={"targetId": "tab-test"})
        with patch("server.browser.open_tab", new=opened):
            async with support.api_client() as client:
                for url in ("javascript:alert(1)", "data:text/html,hello", "file:///tmp/test", "https://", "http://[invalid"):
                    with self.subTest(url=url):
                        response = await client.post("/api/tabs", json={"url": url})
                        self.assertEqual(response.status_code, 400)
                opened.assert_not_awaited()
                response = await client.post("/api/tabs", json={"url": "  https://example.test/page  "})
                self.assertEqual(response.status_code, 200)
                opened.assert_awaited_once_with("https://example.test/page", session_id=None)

    async def test_click_does_not_evaluate_fields_for_unselected_actions(self):
        repl = AsyncMock(return_value={"ok": True})
        with patch("browser._require_awake", new=AsyncMock(return_value={})), patch("browser.mcp.repl_json", new=repl):
            async with support.api_client() as client:
                response = await client.post("/api/native/browser/tabs/tab-test/control", json={
                    "action": "click", "x": .25, "y": .75, "deltaX": {}, "deltaY": [],
                })
        self.assertEqual(response.status_code, 200)
        code = repl.await_args.args[0]
        self.assertIn("pg.mouse.click", code)
        self.assertNotIn("pg.mouse.wheel", code)

    async def test_tab_list_only_exposes_the_public_tab_contract(self):
        public = {
            "targetId": "tab-test", "title": "Example", "url": "https://example.test/",
            "favicon": None, "active": True, "loaded": True, "lastAccessed": 123,
        }
        internal = {**public, "windowId": 99, "chromeId": 88, "index": 0, "status": "complete", "internalSentinel": "private"}
        with patch("server.browser.list_tabs", new=AsyncMock(return_value=[internal])):
            async with support.api_client() as client:
                response = await client.get("/api/tabs")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["tabs"], [public])

    async def test_scroll_requires_a_valid_preview_position(self):
        control = AsyncMock(return_value={"ok": True})
        with patch("browser.control_tab", new=control):
            async with support.api_client() as client:
                for point in ({}, {"x": True, "y": .5}, {"x": .5, "y": 2}):
                    response = await client.post("/api/native/browser/tabs/tab-test/control", json={
                        "action": "scroll", "deltaY": 300, **point,
                    })
                    self.assertEqual(response.status_code, 400)
        control.assert_not_awaited()

    async def test_scroll_moves_to_the_preview_position_before_dispatching_wheel(self):
        repl = AsyncMock(return_value={"ok": True})
        with patch("browser._require_awake", new=AsyncMock(return_value={})), patch("browser.mcp.repl_json", new=repl):
            await browser.control_tab("tab-test", "scroll", x=.75, y=.25, delta_y=300)
        code = repl.await_args.args[0]
        self.assertIn("viewport.width * 0.75", code)
        self.assertIn("viewport.height * 0.25", code)
        self.assertLess(code.index("pg.mouse.move"), code.index("pg.mouse.wheel"))

    async def test_manual_controls_dispatch_once_with_vault_protected_page_evaluation(self):
        driver = """
import fs from 'node:fs';
const { code, tabInfo } = JSON.parse(fs.readFileSync(0, 'utf8'));
const calls = [];
const denied = () => { throw Error('Aside Vault blocks page evaluation'); };
const record = name => (...args) => calls.push([name, ...args]);
const page = {
  evaluate: denied, title: denied, url: () => 'https://test.invalid/form',
  viewportSize: () => null, refreshViewportSize: denied,
  mouse: { click: record('click'), move: record('move'), wheel: record('wheel') },
  keyboard: { insertText: record('type'), press: record('key') },
};
const chrome = { tabs: { get(id) {
  if (id !== 88 || !tabInfo) throw Error('Tab metadata unavailable');
  return tabInfo;
} } };
const attach = target => { if (target !== 'tab-test') throw Error('Wrong tab'); return page; };
let result;
const log = { log: value => { result = JSON.parse(value); } };
const execute = new (Object.getPrototypeOf(async function () {}).constructor)('attachBrowserTab', 'chrome', 'console', code);
try { await execute(attach, chrome, log); } catch (error) { result = { error: error.message }; }
process.stdout.write(JSON.stringify({ calls, result }));
"""
        repl = AsyncMock(return_value={"ok": True})
        tab = {"chromeId": 88, "url": "https://test.invalid/form", "title": "Form"}
        size = {"id": 88, "width": 1440, "height": 900}
        cases = [
            ("click", {"x": .25, "y": .75}, size, [["click", 360, 675]]),
            ("scroll", {"x": .75, "y": .25, "delta_y": 300}, size, [["move", 1080, 225], ["wheel", 0, 300]]),
            ("type", {"text": "Café"}, None, [["type", "Café"]]),
            ("key", {"key": "Enter"}, None, [["key", "Enter"]]),
            ("click", {"x": .25, "y": .75}, {**size, "id": 89}, []),
        ]
        with patch("browser._require_awake", new=AsyncMock(return_value=tab)), patch("browser.mcp.repl_json", new=repl):
            for action, params, tab_info, expected_calls in cases:
                with self.subTest(action=action, tab_info=tab_info):
                    await browser.control_tab("tab-test", action, **params)
                    code = repl.await_args.args[0]
                    result = subprocess.run(["node", "--input-type=module", "-e", driver], check=True,
                                            input=json.dumps({"code": code, "tabInfo": tab_info}),
                                            text=True, capture_output=True, timeout=5)
                    observed = json.loads(result.stdout)
                    self.assertEqual(observed["calls"], expected_calls)
                    if expected_calls:
                        self.assertTrue(observed["result"]["ok"])
                    else:
                        self.assertEqual(observed["result"]["error"], "Browser preview size is unavailable.")
