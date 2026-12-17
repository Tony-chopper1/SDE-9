"""Optional, text-only SQLite history for explicitly enabled visual observations."""

from __future__ import annotations

import os
import sqlite3
import stat
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterator, List

from packages.context_reasoning import redact_sensitive_text


class VisualContextStore:
    def __init__(self, path: str | None = None, retention_days: int | None = None) -> None:
        configured_days = (
            os.getenv("VISUAL_CONTEXT_RETENTION_DAYS", "1")
            if retention_days is None
            else str(retention_days)
        )
        try:
            self.retention_days = max(0, min(30, int(configured_days)))
        except ValueError as exc:
            raise ValueError("VISUAL_CONTEXT_RETENTION_DAYS must be an integer from 0 to 30.") from exc
        configured_path = path or os.getenv("VISUAL_CONTEXT_DB_PATH")
        self.path = Path(configured_path).expanduser() if configured_path else (
            Path.home() / ".local" / "share" / "emerald-vortex" / "visual_context.sqlite3"
        )

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            self.path.parent.chmod(0o700)
        except OSError:
            pass
        connection = sqlite3.connect(self.path, timeout=5)
        try:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS visual_observations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    observed_at REAL NOT NULL,
                    application TEXT NOT NULL,
                    window_title TEXT NOT NULL,
                    activity TEXT NOT NULL,
                    detected_issue TEXT,
                    confidence REAL NOT NULL
                )
                """
            )
            try:
                self.path.chmod(stat.S_IRUSR | stat.S_IWUSR)
            except OSError:
                pass
            with connection:
                yield connection
        finally:
            connection.close()

    def _expire(self, connection: sqlite3.Connection, now: float) -> None:
        if self.retention_days == 0:
            connection.execute("DELETE FROM visual_observations")
        else:
            connection.execute(
                "DELETE FROM visual_observations WHERE observed_at < ?",
                (now - self.retention_days * 86400,),
            )

    def record(
        self,
        *,
        session_id: str,
        observed_at: float,
        application: str,
        window_title: str,
        activity: str,
        detected_issue: str | None,
        confidence: float,
    ) -> None:
        if self.retention_days == 0:
            with self._connect() as connection:
                connection.execute("DELETE FROM visual_observations")
            return
        import time

        with self._connect() as connection:
            self._expire(connection, time.time())
            connection.execute(
                """
                INSERT INTO visual_observations
                    (session_id, observed_at, application, window_title, activity, detected_issue, confidence)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    observed_at,
                    redact_sensitive_text(application)[:200],
                    redact_sensitive_text(window_title)[:400],
                    redact_sensitive_text(activity)[:4000],
                    redact_sensitive_text(detected_issue)[:1000] if detected_issue else None,
                    max(0.0, min(1.0, float(confidence))),
                ),
            )

    def get_recent(self, session_id: str, limit: int = 8) -> List[Dict[str, Any]]:
        import time

        if self.retention_days == 0:
            with self._connect() as connection:
                connection.execute("DELETE FROM visual_observations")
            return []
        with self._connect() as connection:
            self._expire(connection, time.time())
            rows = connection.execute(
                """
                SELECT observed_at, application, window_title, activity, detected_issue, confidence
                FROM visual_observations
                WHERE session_id = ?
                ORDER BY observed_at DESC, id DESC
                LIMIT ?
                """,
                (session_id, max(1, min(20, limit))),
            ).fetchall()
        return [dict(row) for row in rows]

    def delete_session(self, session_id: str) -> None:
        with self._connect() as connection:
            connection.execute(
                "DELETE FROM visual_observations WHERE session_id = ?",
                (session_id,),
            )

    def history_turns(self, session_id: str, limit: int = 5) -> List[Dict[str, str]]:
        rows = reversed(self.get_recent(session_id, limit))
        return [
            {
                "role": "assistant",
                "content": (
                    f"Previous visual observation ({row['application']} — {row['window_title']}): "
                    f"{row['activity']}"
                    + (f" Visible issue: {row['detected_issue']}" if row["detected_issue"] else "")
                ),
            }
            for row in rows
        ]


visual_context_store = VisualContextStore()
