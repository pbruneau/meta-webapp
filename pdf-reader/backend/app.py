from __future__ import annotations

import hashlib
import os
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from flask import Flask, abort, jsonify, request, send_file, send_from_directory
from werkzeug.exceptions import HTTPException

from backend.annotations import (
    AnnotationError,
    add_highlight,
    delete_highlight,
    update_highlight,
)


SAMPLE_SIZE = 1024 * 1024
DEFAULT_MOBILE_ZOOM_PERCENT = 200
MIN_MOBILE_ZOOM_PERCENT = 100
MAX_MOBILE_ZOOM_PERCENT = 500
PLATFORMS = ("desktop", "mobile")
ZOOM_PRESETS = ("page-width", "page-fit", "auto")
MAX_ZOOM_RATIO = 20.0
MAX_QUADS = 500
MAX_COMMENT_LENGTH = 10000
MAX_COORDINATE = 1_000_000.0


def utc_timestamp() -> str:
    return datetime.now(timezone.utc).isoformat()


def document_version(size: int, modified_ns: int) -> str:
    """Identify the bytes of a file, so that clients notice changes."""
    return f"{size}-{modified_ns}"


class LibraryStore:
    def __init__(self, library_root: Path, database_path: Path) -> None:
        self.library_root = library_root.resolve()
        self.database_path = database_path
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self._library_lock = threading.Lock()
        self._initialize_database()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=30)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA busy_timeout = 30000")
        return connection

    def _initialize_database(self) -> None:
        with self._connect() as connection:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS documents (
                    id TEXT PRIMARY KEY,
                    fingerprint TEXT NOT NULL,
                    relative_path TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    size INTEGER NOT NULL,
                    modified_ns INTEGER NOT NULL,
                    modified_at TEXT NOT NULL,
                    discovered_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS reading_states (
                    document_id TEXT PRIMARY KEY,
                    page_number INTEGER NOT NULL,
                    anchor_x REAL NOT NULL,
                    anchor_y REAL NOT NULL,
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS document_zooms (
                    document_id TEXT NOT NULL,
                    platform TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    ratio REAL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (document_id, platform),
                    FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT
                );
                """
            )
            columns = {
                row["name"]
                for row in connection.execute("PRAGMA table_info(documents)").fetchall()
            }
            if "fingerprint" not in columns:
                connection.execute("ALTER TABLE documents ADD COLUMN fingerprint TEXT")
                connection.execute(
                    "UPDATE documents SET fingerprint = id WHERE fingerprint IS NULL"
                )

    def _document_fingerprint(self, path: Path, size: int) -> str:
        digest = hashlib.sha256()
        digest.update(str(size).encode("ascii"))
        digest.update(b"\0")

        with path.open("rb") as source:
            if size <= SAMPLE_SIZE * 3:
                for chunk in iter(lambda: source.read(SAMPLE_SIZE), b""):
                    digest.update(chunk)
            else:
                offsets = (0, max(0, (size - SAMPLE_SIZE) // 2), size - SAMPLE_SIZE)
                for offset in offsets:
                    source.seek(offset)
                    digest.update(source.read(SAMPLE_SIZE))
                    digest.update(b"\0")

        return digest.hexdigest()

    def scan_library(self) -> None:
        with self._library_lock:
            self.library_root.mkdir(parents=True, exist_ok=True)
            paths = sorted(
                path
                for path in self.library_root.rglob("*")
                if path.is_file()
                and not path.is_symlink()
                and path.suffix.lower() == ".pdf"
            )

            with self._connect() as connection:
                cached_rows = connection.execute(
                    """
                    SELECT id, fingerprint, relative_path, size, modified_ns
                    FROM documents
                    """
                ).fetchall()
                cached_by_path = {row["relative_path"]: row for row in cached_rows}
                current_paths = {
                    path.relative_to(self.library_root).as_posix() for path in paths
                }
                rename_candidates: dict[str, list[sqlite3.Row]] = {}
                for row in cached_rows:
                    if row["relative_path"] not in current_paths:
                        rename_candidates.setdefault(row["fingerprint"], []).append(row)
                discovered_ids: set[str] = set()

                for path in paths:
                    relative_path = path.relative_to(self.library_root).as_posix()
                    stat = path.stat()
                    cached = cached_by_path.get(relative_path)

                    if (
                        cached is not None
                        and cached["size"] == stat.st_size
                        and cached["modified_ns"] == stat.st_mtime_ns
                    ):
                        fingerprint = cached["fingerprint"]
                        document_id = cached["id"]
                    else:
                        fingerprint = self._document_fingerprint(path, stat.st_size)
                        if cached is not None and cached["fingerprint"] == fingerprint:
                            document_id = cached["id"]
                        else:
                            candidates = rename_candidates.get(fingerprint, [])
                            candidate = next(
                                (
                                    row
                                    for row in candidates
                                    if row["id"] not in discovered_ids
                                ),
                                None,
                            )
                            if candidate is not None:
                                document_id = candidate["id"]
                            else:
                                identity = f"{fingerprint}\0{relative_path}".encode("utf-8")
                                document_id = hashlib.sha256(identity).hexdigest()

                    connection.execute(
                        "DELETE FROM documents WHERE relative_path = ? AND id <> ?",
                        (relative_path, document_id),
                    )
                    connection.execute(
                        """
                        INSERT INTO documents (
                            id, fingerprint, relative_path, name, size, modified_ns,
                            modified_at, discovered_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                            fingerprint = excluded.fingerprint,
                            relative_path = excluded.relative_path,
                            name = excluded.name,
                            size = excluded.size,
                            modified_ns = excluded.modified_ns,
                            modified_at = excluded.modified_at
                        """,
                        (
                            document_id,
                            fingerprint,
                            relative_path,
                            path.name,
                            stat.st_size,
                            stat.st_mtime_ns,
                            datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
                            utc_timestamp(),
                        ),
                    )
                    discovered_ids.add(document_id)

                stored_ids = {
                    row["id"]
                    for row in connection.execute("SELECT id FROM documents").fetchall()
                }
                for missing_id in stored_ids - discovered_ids:
                    connection.execute("DELETE FROM documents WHERE id = ?", (missing_id,))

                current = connection.execute(
                    "SELECT value FROM settings WHERE key = 'current_document_id'"
                ).fetchone()
                if current is not None and current["value"] not in discovered_ids:
                    connection.execute(
                        "DELETE FROM settings WHERE key = 'current_document_id'"
                    )

    def list_documents(self) -> list[dict[str, Any]]:
        self.scan_library()
        return self._read_documents()

    def _read_documents(self, document_id: str | None = None) -> list[dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                """
                SELECT
                    d.id, d.relative_path, d.name, d.size, d.modified_ns,
                    d.modified_at, r.page_number, r.updated_at
                FROM documents d
                LEFT JOIN reading_states r ON r.document_id = d.id
                WHERE ?1 IS NULL OR d.id = ?1
                ORDER BY d.relative_path COLLATE NOCASE
                """,
                (document_id,),
            ).fetchall()

        return [
            {
                "id": row["id"],
                "path": row["relative_path"],
                "name": row["name"],
                "folder": str(Path(row["relative_path"]).parent.as_posix())
                if "/" in row["relative_path"]
                else "",
                "size": row["size"],
                "modifiedAt": row["modified_at"],
                "version": document_version(row["size"], row["modified_ns"]),
                "lastPage": row["page_number"],
                "lastReadAt": row["updated_at"],
            }
            for row in rows
        ]

    def get_document(self, document_id: str) -> sqlite3.Row | None:
        with self._connect() as connection:
            return connection.execute(
                "SELECT * FROM documents WHERE id = ?", (document_id,)
            ).fetchone()

    def require_document(self, document_id: str) -> sqlite3.Row:
        document = self.get_document(document_id)
        if document is None:
            self.scan_library()
            document = self.get_document(document_id)
        if document is None:
            abort(404, description="Document not found")
        return document

    def document_path(self, document: sqlite3.Row) -> Path:
        path = (self.library_root / document["relative_path"]).resolve()
        try:
            path.relative_to(self.library_root)
        except ValueError:
            abort(404, description="Document not found")
        if not path.is_file() or path.suffix.lower() != ".pdf":
            abort(404, description="Document not found")
        return path

    def current_version(self, document: sqlite3.Row) -> str:
        stat = self.document_path(document).stat()
        return document_version(stat.st_size, stat.st_mtime_ns)

    def mutate_document(
        self,
        document_id: str,
        expected_version: str | None,
        operation: Callable[[Path], Any],
    ) -> tuple[dict[str, Any], Any]:
        """Change the content of a PDF while keeping its identity and state.

        The library lock keeps a concurrent scan from seeing the new file before
        its row is updated, which would give the document a new ID.
        """
        self.require_document(document_id)
        with self._library_lock:
            document = self.get_document(document_id)
            if document is None:
                abort(404, description="Document not found")
            path = self.document_path(document)
            if expected_version not in (None, self.current_version(document)):
                abort(409, description="The PDF changed in the meantime")

            result = operation(path)

            stat = path.stat()
            with self._connect() as connection:
                connection.execute(
                    """
                    UPDATE documents
                    SET fingerprint = ?, size = ?, modified_ns = ?, modified_at = ?
                    WHERE id = ?
                    """,
                    (
                        self._document_fingerprint(path, stat.st_size),
                        stat.st_size,
                        stat.st_mtime_ns,
                        datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
                        document_id,
                    ),
                )
            return self._read_documents(document_id)[0], result

    def get_reading_state(self, document_id: str) -> dict[str, Any] | None:
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT page_number, anchor_x, anchor_y, updated_at
                FROM reading_states WHERE document_id = ?
                """,
                (document_id,),
            ).fetchone()
            zoom_rows = connection.execute(
                "SELECT platform, mode, ratio FROM document_zooms WHERE document_id = ?",
                (document_id,),
            ).fetchall()
        if row is None:
            return None
        zooms: dict[str, Any] = dict.fromkeys(PLATFORMS)
        for zoom_row in zoom_rows:
            zooms[zoom_row["platform"]] = {
                "mode": zoom_row["mode"],
                "ratio": zoom_row["ratio"],
            }
        return {
            "pageNumber": row["page_number"],
            "anchorX": row["anchor_x"],
            "anchorY": row["anchor_y"],
            "updatedAt": row["updated_at"],
            "zooms": zooms,
        }

    def save_reading_state(
        self,
        document_id: str,
        page_number: int,
        anchor_x: float,
        anchor_y: float,
        platform: str | None = None,
        zoom: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.require_document(document_id)
        updated_at = utc_timestamp()
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO reading_states (
                    document_id, page_number, anchor_x, anchor_y, updated_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(document_id) DO UPDATE SET
                    page_number = excluded.page_number,
                    anchor_x = excluded.anchor_x,
                    anchor_y = excluded.anchor_y,
                    updated_at = excluded.updated_at
                """,
                (document_id, page_number, anchor_x, anchor_y, updated_at),
            )
            if platform is not None and zoom is not None:
                connection.execute(
                    """
                    INSERT INTO document_zooms (
                        document_id, platform, mode, ratio, updated_at
                    ) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(document_id, platform) DO UPDATE SET
                        mode = excluded.mode,
                        ratio = excluded.ratio,
                        updated_at = excluded.updated_at
                    """,
                    (document_id, platform, zoom["mode"], zoom["ratio"], updated_at),
                )
        return self.get_reading_state(document_id)

    def set_current_document(self, document_id: str | None) -> None:
        if document_id is not None:
            self.require_document(document_id)
        with self._connect() as connection:
            if document_id is None:
                connection.execute(
                    "DELETE FROM settings WHERE key = 'current_document_id'"
                )
            else:
                connection.execute(
                    """
                    INSERT INTO settings (key, value)
                    VALUES ('current_document_id', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value
                    """,
                    (document_id,),
                )

    def get_mobile_zoom_percent(self) -> int:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT value FROM settings WHERE key = 'mobile_zoom_percent'"
            ).fetchone()
        if row is None:
            return DEFAULT_MOBILE_ZOOM_PERCENT
        try:
            value = int(row["value"])
        except (TypeError, ValueError):
            return DEFAULT_MOBILE_ZOOM_PERCENT
        if not MIN_MOBILE_ZOOM_PERCENT <= value <= MAX_MOBILE_ZOOM_PERCENT:
            return DEFAULT_MOBILE_ZOOM_PERCENT
        return value

    def set_mobile_zoom_percent(self, percent: int) -> None:
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO settings (key, value)
                VALUES ('mobile_zoom_percent', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (str(percent),),
            )

    def get_application_state(self) -> dict[str, Any]:
        self.scan_library()
        with self._connect() as connection:
            current = connection.execute(
                "SELECT value FROM settings WHERE key = 'current_document_id'"
            ).fetchone()
        current_document_id = current["value"] if current is not None else None
        return {
            "currentDocumentId": current_document_id,
            "mobileZoomPercent": self.get_mobile_zoom_percent(),
            "readingState": self.get_reading_state(current_document_id)
            if current_document_id
            else None,
        }


def parse_zoom(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        abort(400, description="zoom must be a JSON object")
    mode = value.get("mode")
    if mode in ZOOM_PRESETS:
        return {"mode": mode, "ratio": None}
    if mode != "custom":
        abort(400, description="Unknown zoom mode")
    ratio = value.get("ratio")
    if isinstance(ratio, bool) or not isinstance(ratio, (int, float)):
        abort(400, description="ratio must be a number")
    # The chained comparison also rejects NaN and infinity.
    if not 0 < ratio <= MAX_ZOOM_RATIO:
        abort(400, description=f"ratio must be above 0 and at most {MAX_ZOOM_RATIO}")
    return {"mode": mode, "ratio": float(ratio)}


def require_json_object() -> dict[str, Any]:
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        abort(400, description="A JSON object is required")
    return payload


def parse_page_number(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        abort(400, description="pageNumber must be an integer")
    if value < 1:
        abort(400, description="pageNumber must be at least 1")
    return value


def parse_quads(value: Any) -> list[list[float]]:
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_QUADS:
        abort(400, description=f"quadPoints must hold 1 to {MAX_QUADS} quads")
    for quad in value:
        if not isinstance(quad, list) or len(quad) != 8:
            abort(400, description="Each quad must hold 8 numbers")
        for number in quad:
            if isinstance(number, bool) or not isinstance(number, (int, float)):
                abort(400, description="Each quad must hold 8 numbers")
            # The chained comparison also rejects NaN and infinity.
            if not -MAX_COORDINATE <= number <= MAX_COORDINATE:
                abort(400, description="Quad coordinates are out of range")
        width = max(quad[0::2]) - min(quad[0::2])
        height = max(quad[1::2]) - min(quad[1::2])
        if min(width, height) <= 0:
            abort(400, description="Quads must have a non-empty area")
    return value


def parse_contents(value: Any) -> str:
    if not isinstance(value, str):
        abort(400, description="contents must be a string")
    if len(value) > MAX_COMMENT_LENGTH:
        abort(
            400,
            description=f"contents must be at most {MAX_COMMENT_LENGTH} characters",
        )
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        abort(400, description="contents must be valid Unicode")
    return value


def parse_version(value: Any, required: bool = True) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value:
        abort(400, description="version must be a non-empty string")
    return value


def create_app(test_config: dict[str, Any] | None = None) -> Flask:
    app = Flask(__name__, static_folder=None)
    app.config.from_mapping(
        LIBRARY_ROOT=os.environ.get("LIBRARY_ROOT", "/library"),
        DATABASE_PATH=os.environ.get("DATABASE_PATH", "/data/pdf-reader.sqlite3"),
        STATIC_ROOT=os.environ.get(
            "STATIC_ROOT", str(Path(__file__).resolve().parent.parent / "static")
        ),
    )
    if test_config:
        app.config.update(test_config)

    static_root = Path(app.config["STATIC_ROOT"])
    store = LibraryStore(
        Path(app.config["LIBRARY_ROOT"]), Path(app.config["DATABASE_PATH"])
    )
    store.set_current_document(None)
    app.extensions["library_store"] = store

    @app.after_request
    def add_response_headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        if request.path.startswith("/pdf-reader/api/"):
            response.headers["Cache-Control"] = "no-store"
        elif request.path.startswith("/pdf-reader/content/"):
            # Downloads are always revalidated, so that they include new comments.
            response.headers["Cache-Control"] = (
                "private, no-cache"
                if request.args.get("download") == "1"
                else "private, max-age=3600"
            )
        elif request.path == "/pdf-reader/":
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.errorhandler(HTTPException)
    def handle_http_error(error: HTTPException):
        if request.path.startswith("/pdf-reader/api/"):
            return jsonify({"error": error.description}), error.code
        return error

    @app.get("/pdf-reader/api/health")
    def health():
        return jsonify({"status": "ok"})

    @app.get("/pdf-reader/api/library")
    def library():
        documents = store.list_documents()
        application_state = store.get_application_state()
        return jsonify({"documents": documents, **application_state})

    @app.get("/pdf-reader/api/state")
    def application_state():
        return jsonify(store.get_application_state())

    @app.put("/pdf-reader/api/current-document")
    def update_current_document():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            abort(400, description="A JSON object is required")
        document_id = payload.get("documentId")
        if document_id is not None and not isinstance(document_id, str):
            abort(400, description="documentId must be a string or null")
        store.set_current_document(document_id)
        return jsonify({"currentDocumentId": document_id})

    @app.put("/pdf-reader/api/settings/mobile-zoom")
    def update_mobile_zoom():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            abort(400, description="A JSON object is required")
        percent = payload.get("percent")
        if isinstance(percent, bool) or not isinstance(percent, int):
            abort(400, description="percent must be an integer")
        if not MIN_MOBILE_ZOOM_PERCENT <= percent <= MAX_MOBILE_ZOOM_PERCENT:
            abort(
                400,
                description=(
                    "percent must be between "
                    f"{MIN_MOBILE_ZOOM_PERCENT} and {MAX_MOBILE_ZOOM_PERCENT}"
                ),
            )
        store.set_mobile_zoom_percent(percent)
        return jsonify({"mobileZoomPercent": percent})

    @app.get("/pdf-reader/api/documents/<document_id>/state")
    def document_state(document_id: str):
        document = store.require_document(document_id)
        return jsonify(
            {
                "state": store.get_reading_state(document_id),
                "documentVersion": store.current_version(document),
            }
        )

    @app.put("/pdf-reader/api/documents/<document_id>/state")
    def update_document_state(document_id: str):
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            abort(400, description="A JSON object is required")

        page_number = payload.get("pageNumber")
        anchor_x = payload.get("anchorX")
        anchor_y = payload.get("anchorY")
        if isinstance(page_number, bool) or not isinstance(page_number, int):
            abort(400, description="pageNumber must be an integer")
        if page_number < 1:
            abort(400, description="pageNumber must be at least 1")
        if isinstance(anchor_x, bool) or not isinstance(anchor_x, (int, float)):
            abort(400, description="anchorX must be a number")
        if isinstance(anchor_y, bool) or not isinstance(anchor_y, (int, float)):
            abort(400, description="anchorY must be a number")
        if not 0 <= float(anchor_x) <= 1 or not 0 <= float(anchor_y) <= 1:
            abort(400, description="Reading anchors must be between 0 and 1")

        platform = payload.get("platform")
        if platform is not None and platform not in PLATFORMS:
            abort(400, description="platform must be desktop or mobile")
        zoom = payload.get("zoom")
        if zoom is not None:
            if platform is None:
                abort(400, description="zoom requires a platform")
            zoom = parse_zoom(zoom)

        state = store.save_reading_state(
            document_id,
            page_number,
            float(anchor_x),
            float(anchor_y),
            platform,
            zoom,
        )
        document = store.require_document(document_id)
        return jsonify(
            {"state": state, "documentVersion": store.current_version(document)}
        )

    def change_annotations(
        document_id: str,
        version: str | None,
        operation: Callable[[Path], Any],
    ) -> tuple[dict[str, Any], Any]:
        try:
            return store.mutate_document(document_id, version, operation)
        except AnnotationError as error:
            abort(error.status, description=str(error))
        except OSError as error:
            app.logger.warning("Annotation write failed", exc_info=True)
            abort(503, description=f"The PDF could not be written: {error.strerror}")

    @app.post("/pdf-reader/api/documents/<document_id>/annotations")
    def create_annotation(document_id: str):
        payload = require_json_object()
        page_number = parse_page_number(payload.get("pageNumber"))
        quads = parse_quads(payload.get("quadPoints"))
        contents = parse_contents(payload.get("contents"))
        document, annotation_id = change_annotations(
            document_id,
            parse_version(payload.get("version"), required=False),
            lambda path: add_highlight(path, page_number, quads, contents),
        )
        return jsonify({"annotation": {"id": annotation_id}, "document": document}), 201

    @app.patch(
        "/pdf-reader/api/documents/<document_id>/annotations/<annotation_id>"
    )
    def edit_annotation(document_id: str, annotation_id: str):
        payload = require_json_object()
        page_number = parse_page_number(payload.get("pageNumber"))
        contents = parse_contents(payload.get("contents"))
        document, _result = change_annotations(
            document_id,
            parse_version(payload.get("version")),
            lambda path: update_highlight(path, page_number, annotation_id, contents),
        )
        return jsonify({"document": document})

    @app.delete(
        "/pdf-reader/api/documents/<document_id>/annotations/<annotation_id>"
    )
    def remove_annotation(document_id: str, annotation_id: str):
        page_number = parse_page_number(request.args.get("pageNumber", type=int))
        document, _result = change_annotations(
            document_id,
            parse_version(request.args.get("version")),
            lambda path: delete_highlight(path, page_number, annotation_id),
        )
        return jsonify({"document": document})

    @app.get("/pdf-reader/content/<document_id>")
    def document_content(document_id: str):
        document = store.require_document(document_id)
        path = store.document_path(document)
        stat = path.stat()
        return send_file(
            path,
            mimetype="application/pdf",
            as_attachment=request.args.get("download") == "1",
            download_name=document["name"],
            conditional=True,
            etag=f"{document['id']}-{document_version(stat.st_size, stat.st_mtime_ns)}",
            last_modified=stat.st_mtime,
        )

    @app.get("/pdf-reader/")
    def index():
        return send_from_directory(static_root, "index.html")

    @app.get("/pdf-reader/<path:asset_path>")
    def static_asset(asset_path: str):
        return send_from_directory(static_root, asset_path)

    return app


if __name__ == "__main__":
    create_app().run(host="0.0.0.0", port=8000)
