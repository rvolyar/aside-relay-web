"""On-demand dictation through a private, already-running Whisper worker."""
from __future__ import annotations

import asyncio
import io
import os
import re
import shutil
import wave
from collections.abc import AsyncIterable
from pathlib import Path

import httpx

import config

MAX_AUDIO_MIB = 24
MAX_AUDIO_BYTES = MAX_AUDIO_MIB * 1024 * 1024
MAX_AUDIO_MINUTES = 10
MAX_AUDIO_SECONDS = MAX_AUDIO_MINUTES * 60
SAMPLE_RATE = 16_000
SAMPLE_WIDTH = 2
MAX_PCM_BYTES = MAX_AUDIO_SECONDS * SAMPLE_RATE * SAMPLE_WIDTH
# Allow the browser's stop event and encoder to finish, then trim to the recording limit.
MAX_DECODED_SAMPLES = (MAX_AUDIO_SECONDS + 2) * SAMPLE_RATE
UPLOAD_TIMEOUT = 90.0
CONVERT_TIMEOUT = 20.0
INFERENCE_TIMEOUT = 180.0
_audio_formats = {
    "audio/mp4": "mov",
    "video/mp4": "mov",
    "audio/webm": "matroska",
    "video/webm": "matroska",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
}
_silence_markers = re.compile(r"(?:\s*(?:\[(?:blank_audio|no speech|silence)\]|\((?:no speech|silence)\)))+\s*", re.I)
_job = asyncio.Lock()


class TranscriptionError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _socket() -> Path | None:
    if not config.WHISPER_SOCKET:
        return None
    path = Path(config.WHISPER_SOCKET).expanduser()
    try:
        if path.is_absolute() and path.is_socket():
            return path
    except OSError:
        pass
    return None


def _ffmpeg() -> str | None:
    if config.FFMPEG:
        path = Path(config.FFMPEG).expanduser()
        choices = (str(path),) if path.is_absolute() else ()
    else:
        choices = (shutil.which("ffmpeg"), "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg")
    return next((path for path in choices if path and os.path.isfile(path) and os.access(path, os.X_OK)), None)


def _client(socket: Path, timeout: float) -> httpx.AsyncClient:
    return httpx.AsyncClient(base_url="http://whisper", trust_env=False, timeout=timeout,
                             transport=httpx.AsyncHTTPTransport(uds=os.fspath(socket), trust_env=False))


async def available() -> bool:
    socket = _socket()
    if socket is None or _ffmpeg() is None:
        return False
    try:
        async with asyncio.timeout(0.35), _client(socket, 0.35) as client:
            response = await client.get("/health")
            return response.status_code == 200
    except (httpx.HTTPError, TimeoutError):
        return False


async def _read_audio(chunks: AsyncIterable[bytes]) -> bytearray:
    audio = bytearray()
    try:
        async with asyncio.timeout(UPLOAD_TIMEOUT):
            async for chunk in chunks:
                if len(audio) + len(chunk) > MAX_AUDIO_BYTES:
                    raise TranscriptionError(413, f"Recording exceeds the {MAX_AUDIO_MIB} MiB limit.")
                audio.extend(chunk)
    except TimeoutError as exc:
        raise TranscriptionError(408, "Uploading the recording took too long. Try a shorter recording.") from exc
    if not audio:
        raise TranscriptionError(400, "There is no audio to transcribe.")
    return audio


async def _normalize(ffmpeg: str, audio: bytearray, demuxer: str) -> bytes:
    # MP4 metadata can follow the audio. Cache the bounded input so FFmpeg can
    # seek back to the audio after reading the metadata.
    input_options = ["-protocol_whitelist", "pipe", "-i", "pipe:0"]
    if demuxer == "mov":
        input_options = ["-protocol_whitelist", "cache,pipe", "-read_ahead_limit", "-1", "-i", "cache:pipe:0"]
    try:
        process = await asyncio.create_subprocess_exec(
            ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
            "-max_alloc", str(32 * 1024 * 1024),
            "-f", demuxer, "-threads", "1", *input_options, "-map", "0:a:0",
            "-vn", "-sn", "-dn", "-filter_threads", "1",
            "-af", f"aresample={SAMPLE_RATE},atrim=end_sample={MAX_DECODED_SAMPLES + 1}",
            "-ac", "1", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError as exc:
        raise TranscriptionError(503, "Audio conversion is unavailable on the Mac.") from exc
    try:
        pcm, _ = await asyncio.wait_for(process.communicate(audio), CONVERT_TIMEOUT)
    except (TimeoutError, asyncio.CancelledError) as exc:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.communicate()
        if isinstance(exc, asyncio.CancelledError):
            raise
        raise TranscriptionError(504, "Audio conversion took too long. Try a shorter recording.") from exc
    if process.returncode or not pcm:
        raise TranscriptionError(415, "Could not read the recording. Try recording again.")
    if len(pcm) > MAX_DECODED_SAMPLES * SAMPLE_WIDTH:
        raise TranscriptionError(413, f"Recording exceeds the {MAX_AUDIO_MINUTES}-minute limit.")
    pcm = pcm[:MAX_PCM_BYTES]
    if not pcm.strip(b"\0"):
        return b""

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setparams((1, SAMPLE_WIDTH, SAMPLE_RATE, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    return buffer.getvalue()


async def _infer(socket: Path, wav: bytes) -> str:
    try:
        async with asyncio.timeout(INFERENCE_TIMEOUT), _client(socket, INFERENCE_TIMEOUT) as client:
            response = await client.post("/inference", files={"file": ("dictation.wav", wav, "audio/wav")},
                                         data={"response_format": "json", "no_timestamps": "true"})
            response.raise_for_status()
            payload = response.json()
    except (httpx.TimeoutException, TimeoutError) as exc:
        raise TranscriptionError(504, "Whisper took too long. Try a shorter recording.") from exc
    except httpx.ConnectError as exc:
        raise TranscriptionError(503, "Whisper is unavailable on the Mac. Try again shortly.") from exc
    except (httpx.HTTPError, ValueError) as exc:
        raise TranscriptionError(502, "Whisper could not transcribe the recording. Try again.") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("text"), str):
        raise TranscriptionError(502, "Whisper returned an invalid transcript. Try again.")
    text = payload["text"].strip()
    return "" if _silence_markers.fullmatch(text) else text


async def transcript(content_type: str, chunks: AsyncIterable[bytes]) -> str:
    socket, ffmpeg = _socket(), _ffmpeg()
    if socket is None or ffmpeg is None:
        raise TranscriptionError(503, "Whisper is unavailable on the Mac. Try again shortly.")
    demuxer = _audio_formats.get(content_type.split(";", 1)[0].strip().lower())
    if demuxer is None:
        raise TranscriptionError(415, "This recording format is unsupported.")
    if _job.locked():
        raise TranscriptionError(429, "Whisper is busy. Try again shortly.")
    async with _job:
        wav = await _normalize(ffmpeg, await _read_audio(chunks), demuxer)
        return await _infer(socket, wav) if wav else ""
