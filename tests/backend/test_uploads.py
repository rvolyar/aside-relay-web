import hashlib
import io
import subprocess
import sys
import zipfile
from pathlib import Path
from unittest import skipUnless
from unittest.mock import patch

from tests.backend import support
from fastapi.testclient import TestClient

import config
import server
import uploads

HEIF_HEADER = b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00heic"
MP3_FRAME = b"\xff\xfb\x90\x00" + bytes(413)


def riff_chunk(kind, payload):
    return kind + len(payload).to_bytes(4, "little") + payload + bytes(len(payload) % 2)


def mp4_box(kind, payload):
    return (len(payload) + 8).to_bytes(4, "big") + kind + payload


def ogg_page(packet):
    return b"OggS\x00\x02" + bytes(20) + bytes([1, len(packet)]) + packet


class UploadsTest(support.IsolatedBackendTest):
    def setUp(self):
        super().setUp()
        self.uploads_root = self.root / "uploads"
        self.uploads_root.mkdir()
        self.enterContext(patch.object(config, "UPLOAD_DIR", self.uploads_root))
        self.client = TestClient(server.app)
        self.addCleanup(self.client.close)
        self.auth = {"Authorization": f"Bearer {support.TEST_TOKEN}"}

    async def test_sniff_uses_file_content_and_code_extension(self):
        samples = [
            (b"\xff\xd8\xffbody", "photo.txt", ("image/jpeg", "jpg")),
            (b"%PDF-1.7\n%%EOF", "wrong.png", ("application/pdf", "pdf")),
            (b"\x1aE\xdf\xa3body", "clip.bin", ("video/webm", "webm")),
            (b"\x00\x00\x00\x18ftypisombody", "clip.mov", ("video/mp4", "mp4")),
            (b"\x00\x00\x00\x18ftypqt  body", "clip.mp4", ("video/quicktime", "mov")),
            (b"export const answer = 42\n", "source.ts", ("text/typescript", "ts")),
        ]
        for raw, name, expected in samples:
            with self.subTest(name=name):
                self.assertEqual(uploads.sniff(raw, name), expected)
        self.assertIsNone(uploads.sniff(b"RIFFxxxxNOTW", "fake.webp"))
        self.assertIsNone(uploads.sniff(b"\xff\xfe\x00", "fake.ts"))
        self.assertIsNone(uploads.sniff(b"arbitrary binary", "file.bin"))

    async def test_office_archives_require_expected_package_markers(self):
        def archive(*names: str) -> bytes:
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w") as output:
                for name in names:
                    output.writestr(name, "content")
            return buffer.getvalue()

        docx = archive("[Content_Types].xml", "word/document.xml")
        random_zip = archive("word/document.xml")

        self.assertEqual(
            uploads.sniff(docx, "document.docx"),
            ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"),
        )
        self.assertIsNone(uploads.sniff(random_zip, "document.docx"))

    async def test_media_and_rich_text_are_recognized_without_an_extension(self):
        wave = riff_chunk(b"RIFF", b"WAVE" + riff_chunk(b"fmt ", bytes(16)) + riff_chunk(b"data", b"sound"))
        avi = riff_chunk(b"RIFF", b"AVI " + riff_chunk(b"LIST", b"hdrl") + riff_chunk(b"LIST", b"movi"))
        ftyp = mp4_box(b"ftyp", b"isom" + bytes(4) + b"isom")
        audio = mp4_box(b"trak", mp4_box(b"mdia", mp4_box(b"hdlr", bytes(8) + b"soun")))
        video = mp4_box(b"trak", mp4_box(b"mdia", mp4_box(b"hdlr", bytes(8) + b"vide")))
        samples = [
            (MP3_FRAME * 2, ("audio/mpeg", "mp3")),
            (b"ID3\x04\x00\x00\x00\x00\x00\x04tags" + MP3_FRAME * 2, ("audio/mpeg", "mp3")),
            (wave, ("audio/wav", "wav")),
            (mp4_box(b"ftyp", b"M4A " + bytes(4)), ("audio/mp4", "m4a")),
            (ftyp + mp4_box(b"moov", audio), ("audio/mp4", "m4a")),
            (ftyp + mp4_box(b"moov", audio + video), ("video/mp4", "mp4")),
            (b"fLaC\x80\x00\x00\x22" + bytes(34), ("audio/flac", "flac")),
            (ogg_page(b"OpusHeadpacket"), ("audio/ogg", "opus")),
            (ogg_page(b"\x01vorbispacket"), ("audio/ogg", "ogg")),
            (ogg_page(b"\x80theorapacket"), ("video/ogg", "ogv")),
            (avi, ("video/x-msvideo", "avi")),
            (b"{\\rtf1\\ansi Example.}", ("application/rtf", "rtf")),
        ]
        for raw, expected in samples:
            with self.subTest(mime=expected):
                self.assertEqual(uploads.sniff(raw, "blob"), expected)

        for raw in (b"ID3\x04\x00\x00\x00\x00\x00\x00", MP3_FRAME[:20], b"arbitrary binary"):
            self.assertIsNone(uploads.sniff(raw, "audio.mp3"))
        self.assertIsNone(uploads.sniff(ogg_page(b"arbitrary packet"), "audio.ogg"))
        self.assertIsNone(uploads.sniff(wave[:-5], "audio.wav"))

    async def test_open_document_requires_the_mime_and_content_entries(self):
        def archive(mimetype, include_content=True, compression=zipfile.ZIP_STORED):
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w") as output:
                output.writestr("mimetype", mimetype, compress_type=compression)
                if include_content:
                    output.writestr("content.xml", "<content/>")
            return buffer.getvalue()

        mime = "application/vnd.oasis.opendocument.text"
        self.assertEqual(uploads.sniff(archive(mime), "document"), (mime, "odt"))
        self.assertIsNone(uploads.sniff(archive(mime, include_content=False), "document.odt"))
        self.assertIsNone(uploads.sniff(archive("application/zip"), "document.odt"))
        self.assertIsNone(uploads.sniff(archive(mime, compression=zipfile.ZIP_DEFLATED), "document.odt"))
        corrupted = archive(mime).replace(mime.encode(), mime[:-1].encode() + b"!", 1)
        self.assertIsNone(uploads.sniff(corrupted, "document.odt"))

    async def test_upload_api_serves_mp3_with_detected_type_and_byte_ranges(self):
        raw = MP3_FRAME * 2
        uploaded = self.client.post(
            "/api/upload",
            headers={**self.auth, "X-Filename": "Voice%20note.mp3", "Content-Type": "application/octet-stream"},
            content=raw,
        )
        self.assertEqual(uploaded.status_code, 200, uploaded.text)
        attachment = uploaded.json()
        self.assertEqual(attachment["name"], "Voice note.mp3")
        self.assertEqual(attachment["mime"], "audio/mpeg")
        self.assertTrue(attachment["id"].endswith(".mp3"))
        self.assertEqual(self.client.get(attachment["url"]).status_code, 401)
        response = self.client.get(attachment["url"], headers={**self.auth, "Range": "bytes=0-15"})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.headers["content-type"], "audio/mpeg")
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")
        self.assertEqual(response.content, raw[:16])

    async def test_save_is_bounded_deduplicated_and_metadata_is_canonical(self):
        raw = b"console.log('safe')\n"
        first = uploads.save(raw, "folder/source.js")
        second = uploads.save(raw, "folder/source.js")

        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(list(self.uploads_root.iterdir())), 1)
        self.assertEqual(uploads.metadata(first["id"], "renamed.ts")["mime"], "text/typescript")
        self.assertEqual(first["name"], "folder/source.js")
        with patch.object(config, "UPLOAD_MAX_BYTES", len(raw) - 1):
            with self.assertRaises(ValueError):
                uploads.save(raw, "source.js")

    async def test_save_rejects_candidate_and_root_symlink_writes(self):
        raw = b"hello\n"
        fid = f"{hashlib.sha256(raw).hexdigest()[:16]}.txt"
        outside = self.root / "outside.txt"
        outside.write_bytes(b"unchanged")
        (self.uploads_root / fid).symlink_to(outside)

        with self.assertRaises(ValueError):
            uploads.save(raw, "message.txt")
        self.assertEqual(outside.read_bytes(), b"unchanged")

        linked_root = self.root / "linked-uploads"
        linked_root.symlink_to(self.root, target_is_directory=True)
        escaped_content = b"root escape\n"
        with patch.object(config, "UPLOAD_DIR", linked_root):
            with self.assertRaises(ValueError):
                uploads.save(escaped_content, "message.txt")
        escaped_name = f"{hashlib.sha256(escaped_content).hexdigest()[:16]}.txt"
        self.assertFalse((self.root / escaped_name).exists())

    async def test_upload_api_serves_active_content_as_attachment(self):
        uploaded = self.client.post(
            "/api/upload",
            headers={**self.auth, "X-Filename": "page.html"},
            content=b"<script>top.location='https://example.com'</script>",
        )
        self.assertEqual(uploaded.status_code, 200, uploaded.text)

        response = self.client.get(f"/api/upload/{uploaded.json()['id']}", headers=self.auth)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")
        self.assertIn("sandbox", response.headers["content-security-policy"])
        self.assertIn("attachment", response.headers["content-disposition"])
        self.assertEqual(response.headers["content-type"].split(";")[0], "text/html")

    async def test_upload_api_rejects_oversized_and_unsupported_content(self):
        with patch.object(config, "UPLOAD_MAX_BYTES", 4):
            oversized = self.client.post(
                "/api/upload", headers={**self.auth, "X-Filename": "note.txt"}, content=b"12345"
            )
        unsupported = self.client.post(
            "/api/upload", headers={**self.auth, "X-Filename": "payload.bin"}, content=b"binary"
        )

        self.assertEqual(oversized.status_code, 413)
        self.assertEqual(unsupported.status_code, 415)

    async def test_upload_api_saves_only_the_converted_jpeg(self):
        jpeg = b"\xff\xd8\xffconverted fixture"
        with patch.object(uploads, "_heif_to_jpeg", return_value=jpeg) as convert:
            response = self.client.post(
                "/api/upload", headers={**self.auth, "X-Filename": "folder/Photo.HEIC"}, content=HEIF_HEADER
            )
        convert.assert_called_once_with(HEIF_HEADER)
        self.assertEqual(response.status_code, 200, response.text)
        attachment = response.json()
        self.assertEqual(attachment["name"], "folder/Photo.jpg")
        self.assertEqual(attachment["mime"], "image/jpeg")
        self.assertEqual(list(self.uploads_root.iterdir()), [self.uploads_root / attachment["id"]])
        preview = self.client.get(attachment["url"], headers=self.auth)
        self.assertEqual(preview.headers["content-type"], "image/jpeg")
        self.assertEqual(preview.content, jpeg)

    async def test_heif_conversion_failure_and_oversized_input_leave_no_files(self):
        headers = {**self.auth, "X-Filename": "Photo.HEIC"}
        with patch.object(config, "UPLOAD_MAX_BYTES", len(HEIF_HEADER) - 1), patch.object(uploads, "_heif_to_jpeg") as convert:
            oversized = self.client.post("/api/upload", headers=headers, content=HEIF_HEADER)
            convert.assert_not_called()
        with patch.object(uploads.subprocess, "run", side_effect=subprocess.TimeoutExpired("sips", 15)):
            timed_out = self.client.post("/api/upload", headers=headers, content=HEIF_HEADER)
        self.assertEqual(oversized.status_code, 413)
        self.assertEqual(timed_out.status_code, 415)
        self.assertEqual(timed_out.json()["detail"], "Could not convert this HEIC photo")
        self.assertEqual(list(self.uploads_root.iterdir()), [])

    @skipUnless(sys.platform == "darwin", "HEIC conversion uses macOS sips")
    async def test_upload_api_converts_a_portrait_heic_photo(self):
        # The synthetic fixture is a 320 × 1700 portrait with red and blue stripes.
        heic = Path(__file__).resolve().parents[1] / "fixtures" / "portrait-stripes.heic"
        response = self.client.post(
            "/api/upload", headers={**self.auth, "X-Filename": "portrait.HEIC"}, content=heic.read_bytes()
        )
        self.assertEqual(response.status_code, 200, response.text)
        attachment = response.json()
        self.assertEqual(attachment["name"], "portrait.jpg")
        self.assertEqual(attachment["mime"], "image/jpeg")
        saved = self.uploads_root / attachment["id"]
        shape = subprocess.check_output(["/usr/bin/sips", "-g", "pixelWidth", "-g", "pixelHeight", str(saved)],
                                        text=True, timeout=15)
        self.assertRegex(shape, r"pixelWidth: 30[12]\b")
        self.assertRegex(shape, r"pixelHeight: 1600\b")


if __name__ == "__main__":
    import unittest
    unittest.main()
