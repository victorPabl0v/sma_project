"""SQLite persistence for the local ChannelPilot prototype."""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DATA_DIR = PROJECT_ROOT.parent.parent / "work" / "channelpilot-data"
DATA_DIR = Path(os.environ.get("CHANNELPILOT_DATA_DIR", str(DEFAULT_DATA_DIR))).expanduser().resolve()
MEDIA_DIR = DATA_DIR / "media"
DB_PATH = DATA_DIR / "channelpilot.sqlite3"


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> Any:
        try:
            return super().__exit__(exc_type, exc, traceback)
        finally:
            self.close()


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=20, factory=ClosingConnection)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def init_store() -> None:
    with connect() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS channels (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                audience_size INTEGER,
                observation_window_hours REAL,
                style_notes TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                external_id TEXT NOT NULL,
                text TEXT NOT NULL DEFAULT '',
                topic TEXT NOT NULL DEFAULT '',
                published_at TEXT NOT NULL DEFAULT '',
                media_name TEXT NOT NULL DEFAULT '',
                media_type TEXT NOT NULL DEFAULT '',
                media_path TEXT NOT NULL DEFAULT '',
                media_description TEXT NOT NULL DEFAULT '',
                views REAL,
                reactions REAL,
                comments REAL,
                forwards REAL,
                metrics_at TEXT NOT NULL DEFAULT '',
                observation_window_hours REAL,
                image_features TEXT NOT NULL DEFAULT '',
                imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(channel_id, external_id)
            );
            CREATE INDEX IF NOT EXISTS posts_channel_date_idx ON posts(channel_id, published_at);
            CREATE INDEX IF NOT EXISTS posts_window_idx ON posts(channel_id, observation_window_hours);
            CREATE TABLE IF NOT EXISTS analyses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                draft_text TEXT NOT NULL,
                topic TEXT NOT NULL DEFAULT '',
                media_name TEXT NOT NULL DEFAULT '',
                result_json TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS recommendation_feedback (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                analysis_id INTEGER NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
                recommendation_index INTEGER NOT NULL,
                rating INTEGER NOT NULL CHECK (rating IN (-1, 1)),
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(analysis_id, recommendation_index)
            );
            """
        )
        post_columns = {row["name"] for row in db.execute("PRAGMA table_info(posts)").fetchall()}
        if "media_path" not in post_columns:
            db.execute("ALTER TABLE posts ADD COLUMN media_path TEXT NOT NULL DEFAULT ''")


def row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    result = dict(row)
    if result.get("image_features"):
        try:
            result["image_features"] = json.loads(result["image_features"])
        except (json.JSONDecodeError, TypeError):
            result["image_features"] = None
    else:
        result["image_features"] = None
    return result


def get_channels() -> list[dict[str, Any]]:
    with connect() as db:
        rows = db.execute(
            """SELECT c.*, COUNT(p.id) AS post_count,
                      SUM(CASE WHEN p.views IS NOT NULL THEN 1 ELSE 0 END) AS posts_with_views
               FROM channels c LEFT JOIN posts p ON p.channel_id = c.id
               GROUP BY c.id ORDER BY c.name COLLATE NOCASE"""
        ).fetchall()
    return [dict(row) for row in rows]


def get_channel(channel_id: str) -> dict[str, Any] | None:
    with connect() as db:
        row = db.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
    return dict(row) if row else None


def save_channel(
    channel_id: str,
    name: str,
    audience_size: int | None,
    observation_window_hours: float | None,
    style_notes: str,
) -> dict[str, Any]:
    with connect() as db:
        db.execute(
            """INSERT INTO channels(id, name, audience_size, observation_window_hours, style_notes)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 audience_size = excluded.audience_size,
                 observation_window_hours = excluded.observation_window_hours,
                 style_notes = excluded.style_notes,
                 updated_at = CURRENT_TIMESTAMP""",
            (channel_id, name, audience_size, observation_window_hours, style_notes),
        )
        row = db.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
    return dict(row)


def get_posts(channel_id: str | None = None) -> list[dict[str, Any]]:
    with connect() as db:
        if channel_id:
            rows = db.execute(
                "SELECT * FROM posts WHERE channel_id = ? ORDER BY published_at DESC, id DESC",
                (channel_id,),
            ).fetchall()
        else:
            rows = db.execute("SELECT * FROM posts ORDER BY published_at DESC, id DESC").fetchall()
    return [row_to_dict(row) for row in rows]


def update_post_features(channel_id: str, post_id: int, features: dict[str, Any]) -> bool:
    with connect() as db:
        cursor = db.execute(
            "UPDATE posts SET image_features = ? WHERE channel_id = ? AND id = ?",
            (json.dumps(features, ensure_ascii=False), channel_id, post_id),
        )
        return cursor.rowcount == 1


def add_analysis(channel_id: str, draft_text: str, topic: str, media_name: str, result: dict[str, Any]) -> int:
    with connect() as db:
        cursor = db.execute(
            "INSERT INTO analyses(channel_id, draft_text, topic, media_name, result_json) VALUES (?, ?, ?, ?, ?)",
            (channel_id, draft_text, topic, media_name, json.dumps(result, ensure_ascii=False)),
        )
        return int(cursor.lastrowid)


def save_feedback(analysis_id: int, recommendation_index: int, rating: int, note: str = "") -> None:
    with connect() as db:
        db.execute(
            """INSERT INTO recommendation_feedback(analysis_id, recommendation_index, rating, note)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(analysis_id, recommendation_index) DO UPDATE SET
                 rating=excluded.rating, note=excluded.note, created_at=CURRENT_TIMESTAMP""",
            (analysis_id, recommendation_index, rating, note[:1000]),
        )


def get_analyses(channel_id: str, limit: int = 20) -> list[dict[str, Any]]:
    with connect() as db:
        rows = db.execute(
            "SELECT id, channel_id, draft_text, topic, media_name, result_json, created_at "
            "FROM analyses WHERE channel_id = ? ORDER BY id DESC LIMIT ?",
            (channel_id, limit),
        ).fetchall()
    output = []
    for row in rows:
        item = dict(row)
        item["result"] = json.loads(item.pop("result_json"))
        output.append(item)
    return output


def get_feedback_summary(channel_id: str) -> dict[str, Any]:
    with connect() as db:
        row = db.execute(
            """SELECT COUNT(*) AS total,
                      SUM(CASE WHEN f.rating = 1 THEN 1 ELSE 0 END) AS helpful,
                      SUM(CASE WHEN f.rating = -1 THEN 1 ELSE 0 END) AS not_helpful
               FROM recommendation_feedback f
               JOIN analyses a ON a.id = f.analysis_id
               WHERE a.channel_id = ?""",
            (channel_id,),
        ).fetchone()
    return {"total": row["total"] or 0, "helpful": row["helpful"] or 0, "not_helpful": row["not_helpful"] or 0}
