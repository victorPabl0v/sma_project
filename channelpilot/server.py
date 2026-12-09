"""Local-only HTTP interface for ChannelPilot; uses only the Python standard library."""
from __future__ import annotations

import json
import mimetypes
import re
import struct
import uuid
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from . import analysis, importer, storage

STATIC_DIR = Path(__file__).resolve().parents[1] / "static"
MAX_BODY_BYTES = 16 * 1024 * 1024
MAX_IMAGE_BYTES = 12 * 1024 * 1024


def _json_number(value: Any, *, integer: bool = False) -> int | float | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        number = float(str(value).replace(",", "."))
        if number <= 0:
            return None
        return int(number) if integer else number
    except (ValueError, TypeError):
        return None


def _slug(value: str) -> str:
    cleaned = re.sub(r"[^\w.-]+", "-", value.strip().lower(), flags=re.UNICODE).strip("-.")
    return cleaned[:70] or f"channel-{uuid.uuid4().hex[:8]}"


def _parse_body(content_type: str, body: bytes) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    if "application/json" in content_type:
        payload = json.loads(body.decode("utf-8")) if body else {}
        if not isinstance(payload, dict):
            raise ValueError("Ожидался JSON-объект.")
        return payload, {}
    if "multipart/form-data" in content_type:
        envelope = (
            f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("ascii") + body
        )
        message = BytesParser(policy=default).parsebytes(envelope)
        fields: dict[str, Any] = {}
        files: dict[str, dict[str, Any]] = {}
        if not message.is_multipart():
            raise ValueError("Не удалось разобрать форму загрузки.")
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if not name:
                continue
            payload = part.get_payload(decode=True) or b""
            filename = part.get_filename()
            if filename:
                files[name] = {"filename": filename, "content_type": part.get_content_type(), "data": payload}
            else:
                charset = part.get_content_charset() or "utf-8"
                fields[name] = payload.decode(charset, errors="replace")
        return fields, files
    if "application/x-www-form-urlencoded" in content_type:
        parsed = parse_qs(body.decode("utf-8", errors="replace"), keep_blank_values=True)
        return {key: values[-1] for key, values in parsed.items()}, {}
    raise ValueError("Поддерживаются JSON и multipart/form-data.")


def _detect_image(data: bytes) -> tuple[str, str, int | None, int | None] | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24:
        width, height = struct.unpack(">II", data[16:24])
        return "image/png", ".png", width, height
    if data.startswith(b"\xff\xd8"):
        width = height = None
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            i += 2
            if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                continue
            if i + 2 > len(data):
                break
            length = int.from_bytes(data[i:i + 2], "big")
            if length < 2 or i + length > len(data):
                break
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                height = int.from_bytes(data[i + 3:i + 5], "big")
                width = int.from_bytes(data[i + 5:i + 7], "big")
                break
            i += length
        return "image/jpeg", ".jpg", width, height
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp", ".webp", None, None
    return None


class ChannelPilotHandler(BaseHTTPRequestHandler):
    server_version = "ChannelPilot/0.1"
    demo_profiles: dict[str, Any] = {}

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[{self.log_date_time_string()}] {fmt % args}")

    def _send(self, status: int, body: bytes, content_type: str = "application/json; charset=utf-8", extra: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self' blob: data:; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'")
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status: int, value: Any) -> None:
        self._send(status, json.dumps(value, ensure_ascii=False).encode("utf-8"))

    def _read(self) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ValueError("Некорректный Content-Length.")
        if length < 0 or length > MAX_BODY_BYTES:
            raise OverflowError("Размер запроса превышает лимит 16 МБ.")
        body = self.rfile.read(length)
        return _parse_body(self.headers.get("Content-Type", ""), body)

    def do_GET(self) -> None:  # noqa: N802 - standard library handler API
        parsed = urlsplit(self.path)
        path = unquote(parsed.path)
        query = parse_qs(parsed.query)
        if path == "/":
            return self._static("index.html", "text/html; charset=utf-8")
        if path == "/app.js":
            return self._static("app.js", "text/javascript; charset=utf-8")
        if path == "/styles.css":
            return self._static("styles.css", "text/css; charset=utf-8")
        asset_types = {
            "/assets/manrope-latin.woff2": "font/woff2",
            "/assets/manrope-cyrillic.woff2": "font/woff2",
            "/assets/icons.svg": "image/svg+xml",
            "/assets/favicon.svg": "image/svg+xml",
        }
        if path in asset_types:
            return self._static(path.lstrip("/"), asset_types[path])
        if path.startswith("/media/"):
            name = Path(path.removeprefix("/media/")).name
            if not name or name.startswith("."):
                return self._json(404, {"error": "Файл не найден."})
            media_path = storage.MEDIA_DIR / name
            if not media_path.is_file():
                return self._json(404, {"error": "Файл не найден."})
            mime = {".webp": "image/webp", ".jpg": "image/jpeg", ".png": "image/png"}.get(Path(name).suffix.lower()) or mimetypes.guess_type(name)[0] or "application/octet-stream"
            return self._send(200, media_path.read_bytes(), mime)
        if path == "/api/health":
            return self._json(200, {"ok": True, "version": "0.1.0", "storage": "local"})
        if path == "/api/channels":
            channels = storage.get_channels()
            for channel in channels:
                if channel["id"] in self.demo_profiles:
                    channel["demo"] = self.demo_profiles[channel["id"]]
            return self._json(200, {"channels": channels})
        if path == "/api/posts":
            channel_id = query.get("channel_id", [""])[0]
            posts = storage.get_posts(channel_id or None)
            return self._json(200, {"posts": posts, "count": len(posts)})
        if path == "/api/analyses":
            channel_id = query.get("channel_id", [""])[0]
            if not channel_id or not storage.get_channel(channel_id):
                return self._json(400, {"error": "Выберите существующий канал."})
            return self._json(200, {
                "analyses": storage.get_analyses(channel_id),
                "feedback": storage.get_feedback_summary(channel_id),
            })
        if path == "/api/export":
            channel_id = query.get("channel_id", [""])[0]
            channel = storage.get_channel(channel_id) if channel_id else None
            if not channel:
                return self._json(400, {"error": "Укажите существующий channel_id."})
            payload = {"channel": channel, "posts": storage.get_posts(channel_id)}
            return self._send(
                200, json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
                "application/json; charset=utf-8",
                {"Content-Disposition": f'attachment; filename="channelpilot-{_slug(channel_id)}.json"'},
            )
        return self._json(404, {"error": "Маршрут не найден."})

    def _static(self, filename: str, content_type: str) -> None:
        file_path = STATIC_DIR / filename
        if not file_path.is_file():
            return self._json(404, {"error": "Файл интерфейса не найден."})
        self._send(200, file_path.read_bytes(), content_type)

    def do_POST(self) -> None:  # noqa: N802
        try:
            origin = self.headers.get("Origin")
            if origin:
                supplied_host = urlsplit(origin).netloc.lower()
                expected_host = self.headers.get("Host", "").lower()
                if supplied_host != expected_host:
                    return self._json(403, {"error": "Запрос отклонен: интерфейс доступен только с этого локального адреса."})
            fields, files = self._read()
            path = urlsplit(self.path).path
            if path == "/api/channels":
                return self._create_channel(fields)
            if path == "/api/import":
                return self._import(fields, files)
            if path == "/api/posts/features":
                return self._save_post_features(fields)
            if path == "/api/analyze":
                return self._analyze(fields, files)
            if path == "/api/feedback":
                return self._feedback(fields)
            return self._json(404, {"error": "Маршрут не найден."})
        except OverflowError as error:
            return self._json(413, {"error": str(error)})
        except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as error:
            return self._json(400, {"error": str(error)})
        except Exception as error:  # Keep the local UI useful while avoiding stack traces in responses.
            print(f"Request failed: {type(error).__name__}: {error}")
            return self._json(500, {"error": "Внутренняя ошибка. Подробность записана в локальный терминал."})

    def _create_channel(self, fields: dict[str, Any]) -> None:
        name = str(fields.get("name", "")).strip()
        if not name:
            return self._json(400, {"error": "Укажите название канала."})
        channel_id = str(fields.get("id", "")).strip().lstrip("@") or _slug(name)
        channel_id = re.sub(r"[^\w.-]+", "-", channel_id, flags=re.UNICODE).strip("-.")[:80]
        if not channel_id:
            return self._json(400, {"error": "Не удалось сформировать идентификатор канала."})
        audience = _json_number(fields.get("audience_size"), integer=True)
        window = _json_number(fields.get("observation_window_hours"))
        channel = storage.save_channel(
            channel_id, name, audience, window, str(fields.get("style_notes", "")).strip()[:1000]
        )
        return self._json(200, {"channel": channel})

    def _import(self, fields: dict[str, Any], files: dict[str, dict[str, Any]]) -> None:
        upload = files.get("file")
        if not upload or not upload.get("data"):
            return self._json(400, {"error": "Выберите CSV или JSON с публикациями."})
        if len(upload["data"]) > MAX_BODY_BYTES - 1024:
            return self._json(413, {"error": "Файл истории слишком большой (лимит 16 МБ)."})
        report = importer.import_history(upload["data"], upload["filename"], str(fields.get("channel_id", "")))
        return self._json(200, {"report": report})

    def _save_post_features(self, fields: dict[str, Any]) -> None:
        try:
            post_id = int(fields.get("post_id", 0))
            features = json.loads(str(fields.get("image_features", "null")))
        except (TypeError, ValueError, json.JSONDecodeError):
            return self._json(400, {"error": "Некорректные визуальные признаки."})
        normalized = importer._features(features)
        if post_id <= 0 or not normalized:
            return self._json(400, {"error": "Не удалось сохранить визуальные признаки."})
        saved = storage.update_post_features(str(fields.get("channel_id", "")), post_id, json.loads(normalized))
        if not saved:
            return self._json(404, {"error": "Публикация не найдена в выбранном канале."})
        return self._json(200, {"saved": True, "post_id": post_id})

    def _analyze(self, fields: dict[str, Any], files: dict[str, dict[str, Any]]) -> None:
        channel_id = str(fields.get("channel_id", "")).strip()
        channel = storage.get_channel(channel_id)
        if not channel:
            return self._json(400, {"error": "Сначала создайте или выберите канал."})
        draft_text = str(fields.get("text", "")).strip()
        topic = str(fields.get("topic", "")).strip()
        media_description = str(fields.get("media_description", "")).strip()
        if not draft_text:
            return self._json(400, {"error": "Введите текст черновика."})
        try:
            requested_window = _json_number(fields.get("observation_window_hours"))
            image_features = json.loads(str(fields.get("image_features", "null")))
        except json.JSONDecodeError:
            return self._json(400, {"error": "Не удалось разобрать визуальные признаки изображения."})
        if not isinstance(image_features, dict):
            image_features = None

        media_name = ""
        media_url = ""
        upload = files.get("image")
        if upload and upload.get("data"):
            data = upload["data"]
            if len(data) > MAX_IMAGE_BYTES:
                return self._json(413, {"error": "Изображение превышает лимит 12 МБ."})
            detected = _detect_image(data)
            if not detected:
                return self._json(400, {"error": "Загрузите изображение PNG, JPEG или WebP."})
            media_type, extension, width, height = detected
            media_name = f"{uuid.uuid4().hex}{extension}"
            (storage.MEDIA_DIR / media_name).write_bytes(data)
            media_url = f"/media/{media_name}"
            if image_features is None:
                image_features = {}
            if width and height:
                image_features.setdefault("aspect_ratio", round(width / height, 5))
                image_features.setdefault("width", width)
                image_features.setdefault("height", height)
            image_features["media_type"] = media_type

        all_posts = storage.get_posts()
        channels = storage.get_channels()
        result = analysis.analyze_draft(
            channel=channel,
            all_posts=all_posts,
            all_channels=channels,
            draft_text=draft_text,
            topic=topic,
            media_description=media_description,
            image_features=image_features,
            has_image=bool(upload and upload.get("data")),
            requested_window=requested_window,
        )
        result["draft_media_url"] = media_url
        analysis_id = storage.add_analysis(channel_id, draft_text, topic, media_name, result)
        return self._json(200, {"analysis_id": analysis_id, "result": result})

    def _feedback(self, fields: dict[str, Any]) -> None:
        try:
            analysis_id = int(fields.get("analysis_id", 0))
            recommendation_index = int(fields.get("recommendation_index", -1))
            rating = int(fields.get("rating", 0))
        except (TypeError, ValueError):
            return self._json(400, {"error": "Некорректные данные оценки."})
        if analysis_id <= 0 or recommendation_index < 0 or rating not in (-1, 1):
            return self._json(400, {"error": "Оценка должна быть полезно или не полезно."})
        storage.save_feedback(analysis_id, recommendation_index, rating, str(fields.get("note", "")))
        return self._json(200, {"saved": True})


def serve(host: str = "127.0.0.1", port: int = 8765, *, demo_profiles: dict[str, Any] | None = None) -> None:
    storage.init_store()
    ChannelPilotHandler.demo_profiles = demo_profiles or {}
    httpd = ThreadingHTTPServer((host, port), ChannelPilotHandler)
    httpd.daemon_threads = True
    print(f"ChannelPilot работает локально: http://{host}:{port}")
    print(f"Локальные данные: {storage.DATA_DIR}")
    print("Остановите сервер сочетанием Ctrl+C.")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nChannelPilot остановлен.")
    finally:
        httpd.server_close()
