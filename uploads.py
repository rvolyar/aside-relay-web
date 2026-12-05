"""첨부 파일 저장/조회.

핵심 제약(실측):
  · `aside exec` 에는 첨부 옵션이 없다. 이미지를 프롬프트에 실어 보낼 방법이 없다.
  · repl 의 fs 는 "Project and session roots" 밖을 거부한다.
    ~/aside-relay/cache 에 두면 에이전트가 못 읽는다.
  · 반면 Aside 유저 루트(~/.aside/u/0) 안은 읽힌다. 세션 디렉토리가 생기기 전에도 쓸 수 있어
    새 대화의 경쟁 상태도 없다.
→ 그래서 업로드는 ~/.aside/u/0/uploads/ 에 두고, 프롬프트에 그 경로를 적어
  에이전트가 fs.readFile + display() 로 직접 보게 한다.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import os
import subprocess
import tempfile
import threading
import zipfile
from collections.abc import Iterator
from pathlib import Path

import config

log = logging.getLogger("aside-relay.uploads")

# 매직 바이트로 판별한다. 확장자나 클라이언트가 보낸 content-type 을 믿지 않는다.
_MAGIC = [
    (b"\xff\xd8\xff", "image/jpeg", "jpg"),
    (b"\x89PNG\r\n\x1a\n", "image/png", "png"),
    (b"GIF8", "image/gif", "gif"),
    (b"%PDF-", "application/pdf", "pdf"),
    (b"\x1aE\xdf\xa3", "video/webm", "webm"),
]

_TEXT_EXTENSIONS = {
    "c", "cc", "conf", "cpp", "css", "csv", "go", "h", "hpp", "html", "ini",
    "java", "js", "json", "jsx", "kt", "log", "md", "mjs", "py", "rb", "rs",
    "sh", "sql", "svg", "toml", "ts", "tsx", "txt", "xml", "yaml", "yml",
}
_TEXT_MIME = {
    "csv": "text/csv", "css": "text/css", "html": "text/html", "js": "text/javascript",
    "json": "application/json", "jsx": "text/javascript", "md": "text/markdown", "mjs": "text/javascript",
    "py": "text/x-python", "sh": "text/x-shellscript", "svg": "image/svg+xml", "ts": "text/typescript",
    "tsx": "text/typescript", "xml": "application/xml", "yaml": "application/yaml", "yml": "application/yaml",
}
_OFFICE_KINDS = {
    "word/": ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"),
    "xl/": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"),
    "ppt/": ("application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"),
}
_OPEN_DOCUMENT_KINDS = {
    b"application/vnd.oasis.opendocument.text": ("application/vnd.oasis.opendocument.text", "odt"),
    b"application/vnd.oasis.opendocument.spreadsheet": ("application/vnd.oasis.opendocument.spreadsheet", "ods"),
    b"application/vnd.oasis.opendocument.presentation": ("application/vnd.oasis.opendocument.presentation", "odp"),
}
_OPEN_DOCUMENT_MIME_LENGTHS = {len(mime) for mime in _OPEN_DOCUMENT_KINDS}
_AVIF_BRANDS = {b"avif", b"avis"}
_HEIF_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1"}
_HEIF_KIND = ("image/heif", "heif")
_HEIF_CONVERSIONS = threading.BoundedSemaphore(2)
_MP3_BITRATES = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
_MP3_LOW_SAMPLE_BITRATES = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
_MP3_SAMPLE_RATES = (44_100, 48_000, 32_000)


def sniff(raw: bytes, name: str | None = None) -> tuple[str, str] | None:
    kind = _detect_kind(raw, name)
    return None if kind == _HEIF_KIND else kind


def _detect_kind(raw: bytes, name: str | None) -> tuple[str, str] | None:
    for magic, mime, ext in _MAGIC:
        if raw.startswith(magic):
            return mime, ext
    if raw.startswith(b"RIFF"):
        kind = _riff_kind(raw)
        if kind:
            return kind
    if raw.startswith(b"OggS"):
        kind = _ogg_kind(raw)
        if kind:
            return kind
    if raw.startswith(b"fLaC") and len(raw) >= 42 and raw[4] & 0x7f == 0 and raw[5:8] == b"\0\0\x22":
        return "audio/flac", "flac"
    if raw.startswith(b"{\\rtf") and raw[5:6].isdigit():
        return "application/rtf", "rtf"
    if _is_mp3(raw):
        return "audio/mpeg", "mp3"
    if len(raw) >= 12 and raw[4:8] == b"ftyp":
        brand = raw[8:12]
        box_size = int.from_bytes(raw[:4], "big")
        if brand in _AVIF_BRANDS:
            return "image/avif", "avif"
        is_heif = brand in _HEIF_BRANDS
        if 16 <= box_size <= len(raw):
            for offset in range(16, box_size - 3, 4):
                compatible_brand = raw[offset:offset + 4]
                if compatible_brand in _AVIF_BRANDS:
                    return "image/avif", "avif"
                is_heif = is_heif or compatible_brand in _HEIF_BRANDS
        if is_heif:
            return _HEIF_KIND
        if brand == b"qt  ":
            return "video/quicktime", "mov"
        if brand in {b"M4A ", b"M4B ", b"M4P "} or _is_mp4_audio(raw):
            return "audio/mp4", "m4a"
        return "video/mp4", "mp4"
    if raw.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                names = archive.namelist()
                if "[Content_Types].xml" in names:
                    for prefix, kind in _OFFICE_KINDS.items():
                        if any(item.startswith(prefix) for item in names):
                            return kind
                if "mimetype" in names and "content.xml" in names:
                    info = archive.getinfo("mimetype")
                    # ODF puts its uncompressed MIME marker in the first ZIP member.
                    if (info.header_offset == 0 and info.compress_type == zipfile.ZIP_STORED
                            and info.file_size == info.compress_size and info.file_size in _OPEN_DOCUMENT_MIME_LENGTHS
                            and raw[8:10] == b"\0\0" and raw[26:38] == b"\x08\0\0\0mimetype"):
                        with archive.open(info) as mimetype:
                            return _OPEN_DOCUMENT_KINDS.get(mimetype.read(info.file_size + 1))
        except (EOFError, OSError, RuntimeError, zipfile.BadZipFile):
            return None
    extension = Path(name or "").suffix.lower().lstrip(".")
    if extension not in _TEXT_EXTENSIONS or b"\x00" in raw:
        return None
    try:
        raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return _TEXT_MIME.get(extension, "text/plain"), extension


def _riff_kind(raw: bytes) -> tuple[str, str] | None:
    form = raw[8:12]
    if form == b"WEBP":
        return "image/webp", "webp"
    if form not in (b"WAVE", b"AVI "):
        return None
    end = int.from_bytes(raw[4:8], "little") + 8
    if end > len(raw):
        return None
    offset = 12
    seen: set[bytes] = set()
    while offset + 8 <= end:
        kind = raw[offset:offset + 4]
        size = int.from_bytes(raw[offset + 4:offset + 8], "little")
        start = offset + 8
        if start + size > end:
            return None
        if form == b"WAVE":
            if kind == b"fmt " and size >= 16:
                seen.add(kind)
            if kind == b"data" and size and b"fmt " in seen:
                return "audio/wav", "wav"
        elif kind == b"LIST" and size >= 4:
            seen.add(raw[start:start + 4])
            if {b"hdrl", b"movi"} <= seen:
                return "video/x-msvideo", "avi"
        offset = start + size + (size & 1)
    return None


def _ogg_kind(raw: bytes) -> tuple[str, str] | None:
    if len(raw) < 28 or raw[4] != 0 or not raw[5] & 2 or not raw[26]:
        return None
    start = 27 + raw[26]
    end = start + raw[27]
    if end > len(raw):
        return None
    packet = raw[start:end]
    if packet.startswith(b"OpusHead"):
        return "audio/ogg", "opus"
    if packet.startswith((b"\x01vorbis", b"\x7fFLAC", b"Speex   ")):
        return "audio/ogg", "ogg"
    if packet.startswith(b"\x80theora"):
        return "video/ogg", "ogv"
    return None


def _mp3_frame(raw: bytes, offset: int) -> tuple[int, int] | None:
    if len(raw) < offset + 4:
        return None
    header = int.from_bytes(raw[offset:offset + 4], "big")
    version = (header >> 19) & 3
    bitrate_index = (header >> 12) & 15
    rate_index = (header >> 10) & 3
    if header >> 21 != 0x7ff or version == 1 or (header >> 17) & 3 != 1:
        return None
    if not 0 < bitrate_index < 15 or rate_index == 3:
        return None
    rate = _MP3_SAMPLE_RATES[rate_index] // {3: 1, 2: 2, 0: 4}[version]
    bitrates = _MP3_BITRATES if version == 3 else _MP3_LOW_SAMPLE_BITRATES
    length = (144_000 if version == 3 else 72_000) * bitrates[bitrate_index] // rate
    return length + ((header >> 9) & 1), rate


def _is_mp3(raw: bytes) -> bool:
    offset = 0
    if raw.startswith(b"ID3"):
        if len(raw) < 10 or raw[3] not in (2, 3, 4) or any(part >= 128 for part in raw[6:10]):
            return False
        # An ID3 tag is metadata. Require actual MPEG Layer III audio after it.
        tag_length = sum(part << (7 * index) for index, part in enumerate(reversed(raw[6:10])))
        offset = 10 + tag_length + (10 if raw[3] == 4 and raw[5] & 0x10 else 0)
    first = _mp3_frame(raw, offset)
    if first is None:
        return False
    length, rate = first
    next_offset = offset + length
    if next_offset == len(raw):
        return True
    next_frame = _mp3_frame(raw, next_offset)
    return next_frame is not None and next_frame[1] == rate and next_offset + next_frame[0] <= len(raw)


def _mp4_boxes(raw: bytes, start: int, end: int) -> Iterator[tuple[bytes, int, int]]:
    while start + 8 <= end:
        size = int.from_bytes(raw[start:start + 4], "big")
        kind = raw[start + 4:start + 8]
        header = 8
        if size == 0:
            size = end - start
        elif size == 1 and start + 16 <= end:
            size = int.from_bytes(raw[start + 8:start + 16], "big")
            header = 16
        if size < header or start + size > end:
            return
        yield kind, start + header, start + size
        start += size


def _is_mp4_audio(raw: bytes) -> bool:
    movies = ((start, end) for kind, start, end in _mp4_boxes(raw, 0, len(raw)) if kind == b"moov")
    handlers = set()
    for movie_start, movie_end in movies:
        for kind, track_start, track_end in _mp4_boxes(raw, movie_start, movie_end):
            if kind != b"trak":
                continue
            for kind, media_start, media_end in _mp4_boxes(raw, track_start, track_end):
                if kind != b"mdia":
                    continue
                for kind, start, end in _mp4_boxes(raw, media_start, media_end):
                    if kind == b"hdlr" and end - start >= 12:
                        handlers.add(raw[start + 8:start + 12])
    return b"soun" in handlers and b"vide" not in handlers


def save(raw: bytes, name: str | None = None) -> dict:
    return _save_prepared(*_prepare_upload(raw, name))


async def save_upload(raw: bytes, name: str | None = None) -> dict:
    prepared = await asyncio.to_thread(_prepare_upload, raw, name)
    # Publish the completed file on the server thread so other requests cannot
    # read or deduplicate it while it is still being written.
    return _save_prepared(*prepared)


def _prepare_upload(raw: bytes, name: str | None) -> tuple[bytes, str | None, tuple[str, str]]:
    if not raw or len(raw) > config.UPLOAD_MAX_BYTES:
        raise ValueError("File is empty or exceeds the upload size limit")
    kind = _detect_kind(raw, name)
    if kind == _HEIF_KIND:
        raw = _heif_to_jpeg(raw)
        path = Path(_safe_name(name))
        name = (path.parent / f"{path.stem or 'photo'}.jpg").as_posix()
        kind = ("image/jpeg", "jpg")
    if not kind:
        raise ValueError("Choose an image, PDF, audio, video, Office document, or UTF-8 text/code file")
    return raw, name, kind


def _save_prepared(raw: bytes, name: str | None, kind: tuple[str, str]) -> dict:
    mime, ext = kind
    digest = hashlib.sha256(raw).hexdigest()[:16]
    fid = f"{digest}.{ext}"
    if not _safe_upload_root():
        raise ValueError("Upload storage is unavailable")
    path = config.UPLOAD_DIR / fid
    if path.is_symlink():
        raise ValueError("Upload path is unsafe")
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        descriptor = os.open(path, flags, 0o600)
    except FileExistsError:
        existing = path_of(fid)
        try:
            is_same_file = existing is not None and existing.stat().st_size == len(raw) and existing.read_bytes() == raw
        except OSError:
            is_same_file = False
        if not is_same_file:
            raise ValueError("Upload path is unsafe")
    except OSError as error:
        raise ValueError("Upload path is unsafe") from error
    else:
        with os.fdopen(descriptor, "wb") as file:
            file.write(raw)
    return {
        "id": fid,
        "path": str(path),        # 에이전트가 읽을 절대경로
        "name": _safe_name(name) or fid,
        "mime": mime,
        "bytes": len(raw),
        "url": f"/api/upload/{fid}",
    }


def _heif_to_jpeg(raw: bytes) -> bytes:
    """Render the primary HEIF image with macOS ImageIO through sips."""
    with _HEIF_CONVERSIONS, tempfile.TemporaryDirectory(prefix="aside-relay-photo-") as directory:
        source = Path(directory) / "photo.heic"
        target = Path(directory) / "photo.jpg"
        try:
            source.write_bytes(raw)
            subprocess.run(
                ["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", "85",
                 "-Z", "1600", str(source), "--out", str(target)],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
            )
            if not 0 < target.stat().st_size <= config.UPLOAD_MAX_BYTES:
                raise ValueError("Converted photo exceeds the upload size limit")
            converted = target.read_bytes()
        except FileNotFoundError as exc:
            if exc.filename == "/usr/bin/sips":
                raise ValueError("HEIC conversion requires macOS. Export the photo as JPEG and try again.") from exc
            raise ValueError("Could not convert this HEIC photo") from exc
        except (OSError, subprocess.SubprocessError) as exc:
            raise ValueError("Could not convert this HEIC photo") from exc
        if not converted.startswith(b"\xff\xd8\xff"):
            raise ValueError("Could not convert this HEIC photo")
        return converted


def path_of(fid: str) -> Path | None:
    if "/" in fid or "\\" in fid or ".." in fid:
        return None
    if not _safe_upload_root():
        return None
    base = config.UPLOAD_DIR
    candidate = base / fid
    if base.is_symlink() or candidate.is_symlink():
        return None
    p = candidate.resolve()
    try:
        p.relative_to(base.resolve())
    except ValueError:
        return None
    return p if p.is_file() else None


def _safe_upload_root() -> bool:
    root = config.UPLOAD_DIR
    if root.is_symlink():
        return False
    try:
        return root.resolve(strict=True).is_dir()
    except OSError:
        return False


def metadata(fid: str, name: str | None = None) -> dict | None:
    path = path_of(fid)
    if path is None:
        return None
    try:
        if path.stat().st_size > config.UPLOAD_MAX_BYTES:
            return None
        raw = path.read_bytes()
        clean_name = _safe_name(name)
        kind = sniff(raw, clean_name or path.name)
    except OSError:
        return None
    if kind is None:
        return None
    mime, _extension = kind
    return {
        "id": fid,
        "name": clean_name or path.name,
        "mime": mime,
        "bytes": len(raw),
        "url": f"/api/upload/{fid}",
    }


# 프롬프트 앞에 붙는 첨부 블록. 사람이 읽어도 자연스럽고, UI 가 파싱하기도 쉽게.
MARK = "[Attached files]"


def prompt_prefix(atts: list[dict]) -> str:
    if not atts:
        return ""
    lines = [MARK]
    for a in atts:
        lines.append(f"- {a['name']} → {a['path']}")
    lines.append("Inspect the attached files with the appropriate tools before replying.")
    lines.append("")
    return "\n".join(lines)


def _safe_name(name: str | None) -> str:
    if not isinstance(name, str) or not name:
        return ""
    normalized = name.replace("\\", "/")
    parts = [part.strip() for part in normalized.split("/") if part.strip() not in ("", ".", "..")]
    clean = "/".join("".join(character for character in part if character >= " " and character != "\x7f") for part in parts)
    return clean[:120]
