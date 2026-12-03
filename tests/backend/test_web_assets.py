import gzip
from unittest.mock import patch

from tests.backend import support

import server


class WebAssetTests(support.IsolatedBackendTest):
    def setUp(self):
        super().setUp()
        assets = self.root / "assets"
        assets.mkdir()
        self.path = "/assets/main-aBc123xy.js"
        self.source = b"console.log('Relay');\n" * 200
        self.compressed = gzip.compress(self.source, mtime=0)
        (assets / "main-aBc123xy.js").write_bytes(self.source)
        (assets / "main-aBc123xy.js.gz").write_bytes(self.compressed)
        (assets / "plain-dEf456zy.js").write_bytes(self.source)
        self.enterContext(patch.object(server, "WEB_DIST_DIR", self.root))

    async def test_gzip_variant_transfers_fewer_bytes_and_keeps_original_mime(self):
        async with support.api_client() as client:
            async with client.stream("GET", self.path, headers={"Accept-Encoding": "br, gzip"}) as response:
                wire = b"".join([chunk async for chunk in response.aiter_raw()])
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["content-encoding"], "gzip")
                self.assertIn("javascript", response.headers["content-type"])
                self.assertEqual(response.headers["vary"], "Accept-Encoding")
                self.assertEqual(response.headers["cache-control"], "public, max-age=31536000, immutable")
                self.assertEqual(int(response.headers["content-length"]), len(wire))
                self.assertEqual(wire, self.compressed)
                self.assertEqual(gzip.decompress(wire), self.source)

    async def test_identity_is_served_when_preferred_or_variant_is_missing(self):
        async with support.api_client() as client:
            for value in ("", "br", "gzip;q=0, *;q=1", "gzip;q=0.2, identity;q=1", "gzip;q=invalid"):
                with self.subTest(encoding=value):
                    response = await client.get(self.path, headers={"Accept-Encoding": value})
                    self.assertEqual(response.status_code, 200)
                    self.assertNotIn("content-encoding", response.headers)
                    self.assertEqual(response.headers["vary"], "Accept-Encoding")
                    self.assertEqual(response.content, self.source)
            missing = await client.get("/assets/plain-dEf456zy.js", headers={"Accept-Encoding": "gzip"})
            direct = await client.get(self.path + ".gz")
        self.assertNotIn("content-encoding", missing.headers)
        self.assertEqual(missing.content, self.source)
        self.assertEqual(direct.status_code, 404)

    async def test_ranges_use_identity_and_conditional_requests_match_the_selected_encoding(self):
        async with support.api_client() as client:
            gzip_response = await client.get(self.path, headers={"Accept-Encoding": "*"})
            ranged = await client.get(self.path, headers={"Accept-Encoding": "gzip", "Range": "bytes=0-7"})
            unchanged = await client.get(self.path, headers={
                "Accept-Encoding": "gzip", "If-None-Match": "W/" + gzip_response.headers["etag"],
            })
            changed_encoding = await client.get(self.path, headers={
                "Accept-Encoding": "identity", "If-None-Match": gzip_response.headers["etag"],
            })
        self.assertEqual(gzip_response.headers["content-encoding"], "gzip")
        self.assertNotIn("content-encoding", ranged.headers)
        self.assertEqual(ranged.status_code, 206)
        self.assertEqual(ranged.content, self.source[:8])
        self.assertEqual(unchanged.status_code, 304)
        self.assertEqual(unchanged.headers["vary"], "Accept-Encoding")
        self.assertEqual(unchanged.headers["etag"], gzip_response.headers["etag"])
        self.assertEqual(changed_encoding.status_code, 200)
        self.assertEqual(changed_encoding.content, self.source)
