import asyncio
import io
import subprocess
import wave
from pathlib import Path
from unittest import skipUnless
from unittest.mock import AsyncMock, patch

from tests.backend import support

import httpx

import config
import server
import transcribe


class DictationTest(support.IsolatedBackendTest):
    async def test_auth_is_required_and_unconfigured_workers_are_unavailable(self):
        unauthenticated = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://relay")
        async with unauthenticated:
            self.assertEqual((await unauthenticated.get("/api/transcribe")).status_code, 401)
            self.assertEqual((await unauthenticated.post("/api/transcribe", content=b"audio")).status_code, 401)
        with patch.object(config, "WHISPER_SOCKET", ""):
            async with support.api_client() as client:
                status = await client.get("/api/transcribe")
                self.assertEqual(status.json(), {"available": False})
                self.assertEqual(status.headers["cache-control"], "no-store")
                self.assertEqual((await client.post("/api/transcribe", content=b"audio")).status_code, 503)

    async def test_bounds_and_mime_validation_precede_processing(self):
        with patch.object(transcribe, "_socket", return_value=Path("/worker.sock")), \
                patch.object(transcribe, "_ffmpeg", return_value="ffmpeg"), \
                patch.object(transcribe, "_normalize", new_callable=AsyncMock) as normalize, \
                patch.object(transcribe, "MAX_AUDIO_BYTES", 2):
            async with support.api_client() as client:
                self.assertEqual((await client.post("/api/transcribe", content=b"input")).status_code, 415)
                headers = {"content-type": "audio/mp4; codecs=mp4a.40.2"}
                self.assertEqual((await client.post("/api/transcribe", headers=headers)).status_code, 400)
                too_large = await client.post("/api/transcribe", headers=headers, content=b"abc")
                self.assertEqual(too_large.status_code, 413)
                other_origin = await client.post("/api/transcribe", headers={**headers, "sec-fetch-site": "cross-site"})
                self.assertEqual(other_origin.status_code, 403)
            normalize.assert_not_called()

    async def test_tracks_one_job_and_calls_the_fixed_worker_route(self):
        started = asyncio.Event()
        finished = asyncio.Event()

        async def worker(request):
            if request.url.path == "/health":
                return httpx.Response(200, json={"status": "ok"})
            self.assertEqual(request.url.path, "/inference")
            content = await request.aread()
            self.assertIn(b'filename="dictation.wav"', content)
            self.assertIn(b"converted audio", content)
            started.set()
            await finished.wait()
            return httpx.Response(200, json={"text": " Test transcript. "})

        worker_client = lambda *_: httpx.AsyncClient(base_url="http://whisper", transport=httpx.MockTransport(worker))
        with patch.object(transcribe, "_socket", return_value=Path("/worker.sock")), \
                patch.object(transcribe, "_ffmpeg", return_value="ffmpeg"), \
                patch.object(transcribe, "_normalize", new_callable=AsyncMock, return_value=b"converted audio") as normalize, \
                patch.object(transcribe, "_client", side_effect=worker_client):
            async with support.api_client() as client:
                self.assertEqual((await client.get("/api/transcribe")).json(), {"available": True})
                headers = {"content-type": "audio/webm; codecs=opus"}
                primary = asyncio.create_task(client.post("/api/transcribe", headers=headers, content=b"recording"))
                try:
                    await asyncio.wait_for(started.wait(), 2)
                    self.assertEqual((await client.post("/api/transcribe", headers=headers, content=b"extra")).status_code, 429)
                finally:
                    finished.set()
                    response = await primary
                self.assertEqual(response.json(), {"text": "Test transcript."})
                self.assertEqual(response.headers["cache-control"], "no-store")
                normalize.assert_awaited_once_with("ffmpeg", bytearray(b"recording"), "matroska")

    async def test_worker_failures_have_safe_errors_and_silence_is_empty(self):
        async def infer(status, payload):
            transport = httpx.MockTransport(lambda _: httpx.Response(status, json=payload))
            with patch.object(transcribe, "_client", return_value=httpx.AsyncClient(base_url="http://whisper", transport=transport)):
                return await transcribe._infer(Path("/worker.sock"), b"wav")

        self.assertEqual(await infer(200, {"text": " [BLANK_AUDIO] (silence) "}), "")
        self.assertEqual(await infer(200, {"text": "Write [silence] as the stage direction."}), "Write [silence] as the stage direction.")
        for status, payload in [(500, {"detail": "/local/private/socket"}), (200, {"text": 1})]:
            with self.assertRaises(transcribe.TranscriptionError) as caught:
                await infer(status, payload)
            self.assertEqual(caught.exception.status, 502)
            self.assertNotIn("private", str(caught.exception))

    @skipUnless(transcribe._ffmpeg(), "FFmpeg is required to verify the real audio converter")
    async def test_mp4_with_audio_before_metadata_is_transcribed(self):
        path = self.root / "recording.mp4"
        subprocess.run([
            transcribe._ffmpeg(), "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "sine=duration=40", "-c:a", "aac", "-b:a", "64k", str(path),
        ], check=True, capture_output=True, timeout=6)
        recording = path.read_bytes()
        self.assertLess(recording.index(b"mdat"), recording.index(b"moov"))
        with patch.object(transcribe, "_socket", return_value=Path("/worker.sock")), \
                patch.object(transcribe, "_infer", new_callable=AsyncMock, return_value="Transcript.") as infer:
            async with support.api_client() as client:
                response = await client.post("/api/transcribe", headers={"Content-Type": "audio/mp4"}, content=recording)
            self.assertEqual(response.status_code, 200, response.json())
            self.assertEqual(response.json(), {"text": "Transcript."})
            with wave.open(io.BytesIO(infer.await_args.args[1]), "rb") as wav:
                self.assertGreaterEqual(wav.getnframes(), 40 * 16_000)

    @skipUnless(transcribe._ffmpeg(), "FFmpeg is required to verify the real audio converter")
    async def test_real_ffmpeg_normalizes_both_browser_formats_and_rejects_long_audio(self):
        ffmpeg = transcribe._ffmpeg()
        for demuxer, options in [
            ("mov", ("-c:a", "aac", "-movflags", "+empty_moov+frag_keyframe+default_base_moof", "-f", "mp4")),
            ("matroska", ("-c:a", "libopus", "-f", "webm")),
        ]:
            with self.subTest(demuxer=demuxer):
                recording = subprocess.run(
                    [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=0.5", *options, "pipe:1"],
                    check=True, capture_output=True, timeout=5,
                ).stdout
                result = await transcribe._normalize(ffmpeg, bytearray(recording), demuxer)
                with wave.open(io.BytesIO(result), "rb") as wav:
                    self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()), (1, 2, 16_000))
                    self.assertGreater(wav.getnframes(), 7_500)

        def wav_bytes(seconds, sample=b"\0\0"):
            buffer = io.BytesIO()
            with wave.open(buffer, "wb") as wav:
                wav.setparams((1, 2, 16_000, 0, "NONE", "not compressed"))
                wav.writeframes(sample * int(16_000 * seconds))
            return bytearray(buffer.getvalue())

        self.assertEqual(await transcribe._normalize(ffmpeg, wav_bytes(0.2), "wav"), b"")
        for duration in (600, 601):
            with self.subTest(duration=duration):
                recording = await transcribe._read_audio(_one_chunk(wav_bytes(duration, b"\0\1")))
                result = await transcribe._normalize(ffmpeg, recording, "wav")
                with wave.open(io.BytesIO(result), "rb") as wav:
                    self.assertEqual(wav.getnframes(), 600 * 16_000)
        with self.assertRaises(transcribe.TranscriptionError) as caught:
            await transcribe._normalize(ffmpeg, wav_bytes(603), "wav")
        self.assertEqual(caught.exception.status, 413)


async def _one_chunk(data):
    yield bytes(data)
