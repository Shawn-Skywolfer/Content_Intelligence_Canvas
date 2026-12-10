from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator

from app.domain.knowledge import ParsedWikiDocument


class KnowledgeManifestRepository:
    def __init__(self, database_path: Path) -> None:
        self.database_path = database_path
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.database_path)
        connection.row_factory = sqlite3.Row
        try:
            yield connection
            connection.commit()
        finally:
            connection.close()

    def _initialize(self) -> None:
        with self._connect() as db:
            db.executescript(
                """
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS knowledge_sources (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    connector_type TEXT NOT NULL,
                    root_path TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS knowledge_documents (
                    source_id TEXT NOT NULL,
                    relative_path TEXT NOT NULL,
                    document_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    document_type TEXT NOT NULL,
                    revision_hash TEXT NOT NULL,
                    mtime_ns INTEGER NOT NULL,
                    size INTEGER NOT NULL,
                    metadata_json TEXT NOT NULL,
                    wikilinks_json TEXT NOT NULL,
                    references_json TEXT NOT NULL,
                    indexed_at TEXT NOT NULL,
                    PRIMARY KEY (source_id, relative_path)
                );
                CREATE INDEX IF NOT EXISTS ix_documents_id ON knowledge_documents(document_id);
                """
            )
            db.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in db.execute("PRAGMA table_info(knowledge_sources)")}
            for name, definition in {
                "owner_id": "TEXT",
                "parse_status": "TEXT NOT NULL DEFAULT 'pending'",
                "parse_error": "TEXT NOT NULL DEFAULT ''",
                "article_count": "INTEGER NOT NULL DEFAULT 0",
                "ai_summary": "TEXT NOT NULL DEFAULT ''",
                "ai_domains_json": "TEXT NOT NULL DEFAULT '[]'",
                "parsed_model": "TEXT NOT NULL DEFAULT ''",
                "last_parsed_at": "TEXT NOT NULL DEFAULT ''",
            }.items():
                if name not in columns:
                    db.execute(f"ALTER TABLE knowledge_sources ADD COLUMN {name} {definition}")

            db.execute("CREATE INDEX IF NOT EXISTS ix_knowledge_sources_owner ON knowledge_sources(owner_id)")

    @staticmethod
    def _source(row: sqlite3.Row) -> dict[str, Any]:
        item = dict(row)
        item["enabled"] = bool(item["enabled"])
        item["ai_domains"] = json.loads(item.pop("ai_domains_json"))
        return item

    def upsert_source(self, source_id: str, name: str, root_path: str, *, owner_id: str | None = None) -> None:
        now = datetime.utcnow().isoformat()
        with self._connect() as db:
            db.execute(
                """
                INSERT INTO knowledge_sources(id, name, connector_type, root_path, created_at, updated_at, owner_id)
                VALUES (?, ?, 'local_vault', ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  name=excluded.name, root_path=excluded.root_path, updated_at=excluded.updated_at
                """,
                (source_id, name, root_path, now, now, owner_id),
            )

    def get_source(self, source_id: str) -> dict[str, Any] | None:
        with self._connect() as db:
            row = db.execute("SELECT * FROM knowledge_sources WHERE id = ?", (source_id,)).fetchone()
            return self._source(row) if row else None

    def list_sources(self) -> list[dict[str, Any]]:
        with self._connect() as db:
            return [self._source(row) for row in db.execute("SELECT * FROM knowledge_sources ORDER BY created_at")]

    def _update_source(self, source_id: str, **values: Any) -> dict[str, Any] | None:
        values["updated_at"] = datetime.utcnow().isoformat()
        assignments = ", ".join(f"{key}=?" for key in values)
        with self._connect() as db:
            row = db.execute(
                f"UPDATE knowledge_sources SET {assignments} WHERE id=? RETURNING *",
                (*values.values(), source_id),
            ).fetchone()
            return self._source(row) if row else None

    def set_source_enabled(self, source_id: str, enabled: bool) -> dict[str, Any] | None:
        return self._update_source(source_id, enabled=enabled)

    def interrupt_source_parses(self) -> None:
        with self._connect() as db:
            db.execute(
                """UPDATE knowledge_sources SET parse_status='failed', parse_error=?, updated_at=?
                   WHERE parse_status='parsing'""",
                ("应用已重启，请重新解析知识库", datetime.utcnow().isoformat()),
            )

    def rename_source(self, source_id: str, name: str) -> dict[str, Any] | None:
        return self._update_source(source_id, name=name)

    def update_source_parse_state(
        self, source_id: str, *, parse_status: str, parse_error: str = "",
        article_count: int | None = None, ai_summary: str | None = None,
        ai_domains: list[str] | None = None, parsed_model: str | None = None,
        last_parsed_at: str | None = None,
    ) -> dict[str, Any] | None:
        fields = {
            "article_count": article_count, "ai_summary": ai_summary, "parsed_model": parsed_model,
            "last_parsed_at": last_parsed_at,
            "ai_domains_json": json.dumps(ai_domains, ensure_ascii=False) if ai_domains is not None else None,
        }
        return self._update_source(
            source_id, parse_status=parse_status, parse_error=parse_error,
            **{key: value for key, value in fields.items() if value is not None},
        )

    def replace_source_location(self, source_id: str, name: str, root_path: str) -> dict[str, Any] | None:
        with self._connect() as db:
            row = db.execute(
                """UPDATE knowledge_sources SET name=?, root_path=?, updated_at=?,
                   parse_status='pending', parse_error='', article_count=0, ai_summary='',
                   ai_domains_json='[]', parsed_model='', last_parsed_at='' WHERE id=? RETURNING *""",
                (name, root_path, datetime.utcnow().isoformat(), source_id),
            ).fetchone()
            if row:
                db.execute("UPDATE knowledge_documents SET mtime_ns=-1 WHERE source_id=?", (source_id,))
            return self._source(row) if row else None

    def delete_source(self, source_id: str) -> list[str]:
        """Remove a source manifest and return its indexed document ids."""
        with self._connect() as db:
            rows = db.execute(
                "SELECT document_id FROM knowledge_documents WHERE source_id = ?", (source_id,)
            ).fetchall()
            db.execute("DELETE FROM knowledge_documents WHERE source_id = ?", (source_id,))
            db.execute("DELETE FROM knowledge_sources WHERE id = ?", (source_id,))
        return [str(row["document_id"]) for row in rows]

    def clear_source_documents(self, source_id: str) -> None:
        with self._connect() as db:
            db.execute("DELETE FROM knowledge_documents WHERE source_id = ?", (source_id,))

    def documents_for_source(self, source_id: str) -> dict[str, dict[str, Any]]:
        with self._connect() as db:
            rows = db.execute(
                "SELECT * FROM knowledge_documents WHERE source_id = ?", (source_id,)
            ).fetchall()
        result: dict[str, dict[str, Any]] = {}
        for row in rows:
            item = dict(row)
            item["metadata"] = json.loads(item.pop("metadata_json"))
            item["wikilinks"] = json.loads(item.pop("wikilinks_json"))
            item["references"] = json.loads(item.pop("references_json"))
            result[item["relative_path"]] = item
        return result

    def upsert_document(self, document: ParsedWikiDocument, size: int) -> None:
        now = datetime.utcnow().isoformat()
        with self._connect() as db:
            db.execute(
                """
                INSERT INTO knowledge_documents(
                  source_id, relative_path, document_id, title, document_type,
                  revision_hash, mtime_ns, size, metadata_json, wikilinks_json,
                  references_json, indexed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id, relative_path) DO UPDATE SET
                  document_id=excluded.document_id, title=excluded.title,
                  document_type=excluded.document_type, revision_hash=excluded.revision_hash,
                  mtime_ns=excluded.mtime_ns, size=excluded.size,
                  metadata_json=excluded.metadata_json, wikilinks_json=excluded.wikilinks_json,
                  references_json=excluded.references_json, indexed_at=excluded.indexed_at
                """,
                (
                    document.source_id,
                    document.relative_path,
                    document.document_id,
                    document.title,
                    document.document_type,
                    document.revision,
                    document.mtime_ns,
                    size,
                    json.dumps(document.metadata, ensure_ascii=False),
                    json.dumps(document.wikilinks, ensure_ascii=False),
                    json.dumps(document.references, ensure_ascii=False),
                    now,
                ),
            )

    def delete_document(self, source_id: str, relative_path: str) -> str | None:
        with self._connect() as db:
            row = db.execute(
                "SELECT document_id FROM knowledge_documents WHERE source_id=? AND relative_path=?",
                (source_id, relative_path),
            ).fetchone()
            db.execute(
                "DELETE FROM knowledge_documents WHERE source_id=? AND relative_path=?",
                (source_id, relative_path),
            )
        return str(row["document_id"]) if row else None
