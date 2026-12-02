"""Authorized local JSON and CSV history import."""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import uuid
import zipfile
from pathlib import PurePosixPath
from typing import Any

from . import storage

FIELD_ALIASES = {
    "external_id": ("external_id", "post_id", "message_id", "id"),
    "channel_id": ("channel_id", "channel", "username"),
    "channel_name": ("channel_name", "name"),
    "text": ("text", "caption", "message", "content"),
    "topic": ("topic", "theme"),
    "published_at": ("published_at", "date", "timestamp"),
    "media_name": ("media_name", "image_name", "media"),
    "media_type": ("media_type", "mime_type"),
    "media_description": ("media_description", "image_description", "alt_text"),
    "views": ("views", "view_count"),
    "reactions": ("reactions", "reaction_count"),
    "comments": ("comments", "comment_count"),
    "forwards": ("forwards", "forward_count", "shares"),
    "metrics_at": ("metrics_at", "measured_at", "snapshot_at"),
    "observation_window_hours": ("observation_window_hours", "observed_after_hours", "window_hours"),
    "image_features": ("image_features", "visual_features"),
}


def _get(row: dict[str, Any], field: str, default: Any = "") -> Any:
    for alias in FIELD_ALIASES[field]:
        value = row.get(alias)
        if value is not None and str(value).strip() != "":
            return value
    return default


def _number(value: Any, *, integer: bool = False) -> int | float | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        number = float(str(value).replace(",", "."))
        if number < 0:
            return None
        return int(number) if integer else number
    except (ValueError, TypeError):
        return None


def _rows(data: bytes, filename: str) -> list[dict[str, Any]]:
    suffix = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
    if suffix == "json" or data.lstrip().startswith((b"{", b"[")):
        payload = json.loads(data.decode("utf-8-sig"))
        if isinstance(payload, dict):
            payload = payload.get("posts", payload.get("items", []))
        if not isinstance(payload, list):
            raise ValueError("JSON должен содержать массив публикаций или поле posts.")
        if any(not isinstance(item, dict) for item in payload):
            raise ValueError("Каждая запись в JSON должна быть объектом.")
        return payload
    if suffix == "csv":
        text = data.decode("utf-8-sig")
        return [dict(row) for row in csv.DictReader(io.StringIO(text))]
    raise ValueError("Поддерживаются файлы JSON и CSV.")


def _archive(data: bytes) -> tuple[list[dict[str, Any]], dict[str, tuple[bytes, str]], str]:
    media_assets: dict[str, tuple[bytes, str]] = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        infos = [info for info in archive.infolist() if not info.is_dir()]
        if len(infos) > 2000:
            raise ValueError("В архиве слишком много файлов (лимит 2000).")
        total_size = sum(info.file_size for info in infos)
        if total_size > 64 * 1024 * 1024:
            raise ValueError("Распакованный архив превышает лимит 64 МБ.")
        data_files: list[tuple[str, bytes]] = []
        for info in infos:
            path = PurePosixPath(info.filename.replace("\\", "/"))
            mode = (info.external_attr >> 16) & 0xFFFF
            if path.is_absolute() or ".." in path.parts or mode & 0o170000 == 0o120000:
                raise ValueError("В архиве найден небезопасный путь.")
            safe_name = path.as_posix()
            suffix = path.suffix.lower()
            if suffix in (".csv", ".json"):
                data_files.append((safe_name, archive.read(info)))
            elif suffix in (".png", ".jpg", ".jpeg", ".webp"):
                media_assets[safe_name] = (archive.read(info), suffix)
        if len(data_files) != 1:
            raise ValueError("ZIP должен содержать один CSV или JSON с публикациями.")
        filename, payload = data_files[0]
        return _rows(payload, filename), media_assets, filename


def _features(value: Any) -> str:
    if not value:
        return ""
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except json.JSONDecodeError:
            return ""
    else:
        decoded = value
    if not isinstance(decoded, dict):
        return ""
    histogram = decoded.get("histogram")
    if not isinstance(histogram, list) or not histogram or len(histogram) > 256:
        return ""
    try:
        cleaned = [max(0.0, min(1.0, float(x))) for x in histogram]
    except (TypeError, ValueError):
        return ""
    safe = {
        "histogram": cleaned,
        "brightness": _number(decoded.get("brightness")),
        "saturation": _number(decoded.get("saturation")),
        "aspect_ratio": _number(decoded.get("aspect_ratio")),
        "color_richness": _number(decoded.get("color_richness")),
    }
    return json.dumps(safe, ensure_ascii=False)


def import_history(data: bytes, filename: str, default_channel_id: str = "") -> dict[str, Any]:
    if filename.lower().endswith(".zip"):
        try:
            rows, media_assets, dataset_filename = _archive(data)
        except zipfile.BadZipFile as error:
            raise ValueError("ZIP-архив поврежден или имеет неверный формат.") from error
    else:
        dataset_filename = filename
        rows, media_assets = _rows(data, filename), {}
    report: dict[str, Any] = {
        "rows_total": len(rows), "inserted": 0, "updated": 0, "invalid": 0,
        "missing_text": 0, "missing_published_at": 0, "missing_views": 0,
        "missing_metrics_at": 0, "missing_observation_window": 0,
        "missing_media_file": 0, "channels": [], "issues": [],
    }
    known_channels: set[str] = set()
    with storage.connect() as db:
        csv_source = dataset_filename.lower().endswith(".csv")
        for index, row in enumerate(rows, start=2 if csv_source else 1):
            channel_id = str(_get(row, "channel_id", default_channel_id) or "").strip().lstrip("@")
            if not channel_id:
                report["invalid"] += 1
                report["issues"].append({"row": index, "message": "Не указан channel_id и не выбран канал для импорта."})
                continue
            channel_id = re.sub(r"[^\w.-]+", "-", channel_id, flags=re.UNICODE).strip("-")[:80] or "channel"
            channel_name = str(_get(row, "channel_name", channel_id)).strip() or channel_id
            db.execute(
                "INSERT INTO channels(id, name) VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
                (channel_id, channel_name),
            )
            known_channels.add(channel_id)

            text = str(_get(row, "text", "") or "").strip()
            published_at = str(_get(row, "published_at", "") or "").strip()
            topic = str(_get(row, "topic", "") or "").strip()
            media_name = str(_get(row, "media_name", "") or "").strip()
            media_type = str(_get(row, "media_type", "") or "").strip()
            media_description = str(_get(row, "media_description", "") or "").strip()
            media_path = ""
            if media_name and media_assets:
                key = PurePosixPath(media_name.replace("\\", "/")).as_posix()
                asset = media_assets.get(key)
                if asset is None:
                    matches = [value for asset_name, value in media_assets.items() if PurePosixPath(asset_name).name == PurePosixPath(key).name]
                    if len(matches) == 1:
                        asset = matches[0]
                if asset:
                    asset_bytes, extension = asset
                    if asset_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
                        media_type = "image/png"
                        extension = ".png"
                    elif asset_bytes.startswith(b"\xff\xd8"):
                        media_type = "image/jpeg"
                        extension = ".jpg"
                    elif asset_bytes.startswith(b"RIFF") and asset_bytes[8:12] == b"WEBP":
                        media_type = "image/webp"
                        extension = ".webp"
                    else:
                        report["missing_media_file"] += 1
                        report["issues"].append({"row": index, "message": f"Медиа {media_name} не похоже на PNG, JPEG или WebP."})
                        asset = None
                    if asset:
                        media_path = f"{uuid.uuid4().hex}{extension}"
                        (storage.MEDIA_DIR / media_path).write_bytes(asset_bytes)
                elif media_name:
                    report["missing_media_file"] += 1
                    report["issues"].append({"row": index, "message": f"Медиа {media_name} не найдено в ZIP."})
            external_id = str(_get(row, "external_id", "") or "").strip()
            if not text:
                report["missing_text"] += 1
            if not published_at:
                report["missing_published_at"] += 1
            views = _number(_get(row, "views", None))
            reactions = _number(_get(row, "reactions", None))
            comments = _number(_get(row, "comments", None))
            forwards = _number(_get(row, "forwards", None))
            if views is None:
                report["missing_views"] += 1
            window = _number(_get(row, "observation_window_hours", None))
            if window is None:
                report["missing_observation_window"] += 1
            metrics_at = str(_get(row, "metrics_at", "") or "").strip()
            if not metrics_at:
                report["missing_metrics_at"] += 1
            if not external_id:
                seed = "|".join((channel_id, published_at, text, media_name))
                external_id = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:24]
            feature_json = _features(_get(row, "image_features", None))
            existed = db.execute(
                "SELECT 1 FROM posts WHERE channel_id = ? AND external_id = ?", (channel_id, external_id)
            ).fetchone()
            db.execute(
                """INSERT INTO posts(
                    channel_id, external_id, text, topic, published_at, media_name, media_type,
                    media_path, media_description, views, reactions, comments, forwards, metrics_at,
                    observation_window_hours, image_features
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(channel_id, external_id) DO UPDATE SET
                    text=excluded.text, topic=excluded.topic, published_at=excluded.published_at,
                    media_name=excluded.media_name, media_type=excluded.media_type,
                    media_path=CASE WHEN excluded.media_path <> '' THEN excluded.media_path ELSE posts.media_path END,
                    media_description=excluded.media_description, views=excluded.views,
                    reactions=excluded.reactions, comments=excluded.comments, forwards=excluded.forwards,
                    metrics_at=excluded.metrics_at, observation_window_hours=excluded.observation_window_hours,
                    image_features=excluded.image_features, imported_at=CURRENT_TIMESTAMP""",
                (channel_id, external_id, text, topic, published_at, media_name, media_type,
                 media_path, media_description, views, reactions, comments, forwards, metrics_at, window, feature_json),
            )
            report["updated" if existed else "inserted"] += 1
    report["channels"] = sorted(known_channels)
    report["issues"] = report["issues"][:50]
    return report
