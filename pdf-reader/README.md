# PDF Reader developer reference

The PDF Reader is a small, shared-state web application for browsing, reading,
and annotating PDF files stored by FileBrowser. It consists of a framework-free PDF.js client and
a Flask API backed by SQLite. All routes live under the fixed `/pdf-reader/`
prefix.

## System at a glance

```text
Browser
  |  /pdf-reader/*
  v
Nginx reverse proxy
  |  public mode: Authelia auth_request
  |  LAN mode: no authentication
  v
Gunicorn, 1 worker and 4 threads
  |
  +-- Flask static routes ------> HTML, CSS, app.js, vendored PDF.js
  +-- Flask content route ------> /library/**/*.pdf
  +-- Flask annotation API -----> /library/**/*.pdf, incremental writes
  +-- Flask JSON API -----------> /data/pdf-reader.sqlite3
```

The backend is both the application server and the file server. There is no
frontend build step after the image has been assembled. The Docker build copies
the browser distribution of PDF.js into the static tree, then Gunicorn serves the
whole application.

State is shared across every browser using the instance. There are no accounts,
per-user libraries, or per-user reading positions inside the application.

## Source map

| Path | Responsibility |
| --- | --- |
| [`backend/app.py`](backend/app.py) | Flask application factory, SQLite schema, library scanning, document identity, state persistence, content, annotation and static routes |
| [`backend/annotations.py`](backend/annotations.py) | Writing, editing and deleting highlight annotations in PDF files |
| [`backend/test_app.py`](backend/test_app.py) | Backend unit and API tests using temporary library and database directories |
| [`backend/test_annotations.py`](backend/test_annotations.py) | Annotation API and file safety tests on generated PDFs |
| [`frontend/index.html`](frontend/index.html) | Library and reader DOM structure |
| [`frontend/app.js`](frontend/app.js) | All client state, API calls, PDF.js integration, navigation, search, thumbnails, outline, zoom, comments, and synchronization |
| [`frontend/annotations.js`](frontend/annotations.js) | Selection geometry, PDF coordinates, and highlight extraction |
| [`frontend/styles.css`](frontend/styles.css) | Desktop, tablet, and mobile layouts plus PDF.js viewer overrides |
| [`Dockerfile`](Dockerfile) | Multi-stage PDF.js asset assembly and Python runtime image |
| [`package.json`](package.json), [`package-lock.json`](package-lock.json) | Pinned PDF.js browser dependency |
| [`requirements.txt`](requirements.txt) | Pinned Flask, Gunicorn, and pypdf dependencies |
| [`../docker-compose.yml`](../docker-compose.yml#L128-L144) | Runtime configuration, mounts, UID, network, and persistence |
| [`../nginx/nginx-lan.conf`](../nginx/nginx-lan.conf#L61-L75) | Unauthenticated LAN proxy and Range forwarding |
| [`../nginx/nginx-open.conf`](../nginx/nginx-open.conf#L158-L173) | Authelia-protected public proxy and Range forwarding |

## Runtime flow

### 1. Server startup

[`create_app()`](backend/app.py#L541-L754) reads configuration, creates the
SQLite schema, enables WAL mode, and constructs one `LibraryStore`. It then clears
only `settings.current_document_id`. Per-document reading positions remain in the
database.

The production command is:

```text
gunicorn --bind 0.0.0.0:8000 --workers 1 --threads 4 \
  --access-logfile - backend.app:create_app()
```

Keeping one worker matters. The library lock is process-local, and every application
factory invocation clears the current-document setting.

### 2. Library discovery and identity

Opening or refreshing the library calls `GET /pdf-reader/api/library`.
[`scan_library()`](backend/app.py#L127-L231) recursively finds regular,
non-symlinked files whose suffix is `.pdf`, case-insensitively.

For unchanged path, size, and nanosecond modification time, the cached identity is
reused without opening the file. Otherwise a SHA-256 fingerprint is calculated:

- Files up to 3 MiB are hashed in full.
- Larger files hash their size plus 1 MiB samples from the start, middle, and end.
- A new document ID hashes the fingerprint together with its first observed path.
- A missing old path with the same fingerprint is treated as a rename, preserving
  the ID and reading state.
- Simultaneously present identical files receive distinct IDs because their paths
  differ.
- Removed files are deleted from `documents`; the foreign key cascade deletes
  their `reading_states` rows.
- Replacing a path with different content normally produces a new ID and resets
  its reading state.

The scan runs synchronously during the request. The current `/library` handler
scans twice because both `list_documents()` and `get_application_state()` request
a scan.

### 3. Opening and rendering a document

[`openDocument()`](frontend/app.js#L553-L660) records the document as current and
fetches its state, then loads the PDF with the version returned with that state:

```js
PUT /current-document { "documentId": "..." }
GET /documents/:id/state
pdfjsLib.getDocument({ url: "/pdf-reader/content/:id?v=<version>", ... })
```

The content response uses Flask conditional file serving with an ETag, last
modified time, and byte-range support. Nginx forwards `Range` and `If-Range`,
disables proxy buffering, and permits a 300 second upstream read. PDF.js can
therefore request large files incrementally.

After loading, `PDFViewer` renders the main document. Thumbnails are created
lazily with `IntersectionObserver`; the PDF outline is rendered as a nested list;
`PDFFindController` drives text search; and `PDFLinkService` resolves outline and
document destinations. See the [PDF.js setup](frontend/app.js#L1-L101),
[thumbnail path](frontend/app.js#L1382-L1452), [outline path](frontend/app.js#L1468-L1508),
and [find path](frontend/app.js#L1511-L1528).

The library page exposes one global mobile opening zoom from 100 to 500 percent.
It defaults to 200 percent of PDF.js Page Width and is stored in the shared
`settings` table. Android and Apple mobile clients first calculate Page Width,
then multiply that scale by the configured percentage. Desktop clients open at
Page Width. These are the platform defaults, used until a document is zoomed
manually on that platform (toolbar, scale selector, pinch, or trackpad).

### 4. Saving and restoring reading position

The persisted state is a page number plus a normalized point on that page:

```json
{
  "pageNumber": 37,
  "anchorX": 0.5,
  "anchorY": 0.62
}
```

The anchor corresponds to the horizontal center and 25 percent of the viewer
height.

Each document also has one saved zoom per platform (`desktop` and `mobile`),
sent along with the position once the zoom has been changed manually:

```json
{
  "pageNumber": 37,
  "anchorX": 0.5,
  "anchorY": 0.62,
  "platform": "desktop",
  "zoom": { "mode": "custom", "ratio": 1.5 }
}
```

`mode` is `page-width`, `page-fit`, `auto`, or `custom`. A custom zoom is stored
as a `ratio` to the Page Width of the first page, so that it follows the window or
screen size. A platform without a saved zoom uses its default, whatever was
saved on the other one. The position is shared by both platforms.

[`capturePosition()`](frontend/app.js#L816-L865) selects the page crossing
that viewport point, or the nearest page, and converts the point into page-relative
coordinates between 0 and 1. [`restorePosition()`](frontend/app.js#L771-L808)
applies the saved zoom of the platform (or the platform default), selects the
saved page, waits for rendering, then scrolls the normalized point
back under the viewport anchor.

Writes are debounced for 900 ms. A single-slot save queue coalesces rapid scroll
updates, while leaving an in-flight request to finish. Navigation back to the
library flushes the queue. Tab hiding and `pagehide` use a best-effort `fetch()`
with `keepalive: true`. See [the save path](frontend/app.js#L876-L951).

Synchronization is visibility-based, not real-time. When a tab becomes visible,
it fetches the current document state. If `documentVersion` differs, because
annotations or the file have changed, the PDF is reloaded. Otherwise the position
is restored if `updatedAt` differs from the last observed write and no save is
queued or in flight. There is no polling or push channel, and reading positions
have no conflict resolution: the latest successful write wins. See
[`synchronizeVisibleTab()`](frontend/app.js#L954-L980).

### 5. Highlights and comments

Selecting text in one page shows a `Comment` button. It opens a form with the
quoted text and an optional comment; saving an empty comment creates a plain
highlight. The `Comments` tab of the `Contents` sidebar lists all highlights of
the PDF, jumps to them, and edits or deletes them. Deletion takes a second click.

The PDF file is the only store of annotations. Nothing about them is kept in
SQLite.

- The client turns the selection into one rectangle per line, as fractions of the
  page box, and converts the corners to PDF user space with the PDF.js page
  viewport. Rotated pages and offset page boxes are handled by that conversion.
- The server adds a standard `/Highlight` annotation: yellow, printable, with
  `/QuadPoints`, an appearance stream, and the comment in `/Contents`. No author
  (`/T`) is written.
- [`backend/annotations.py`](backend/annotations.py) writes an incremental update
  with pypdf: the previous bytes are kept unchanged and the new objects are
  appended. The result goes to a temporary file in the same directory, is read
  back, and then replaces the original atomically. A failure leaves the original
  untouched.
- The document keeps its ID, reading position, and zooms. Its `version` (size and
  modification time) changes.
- The client reloads the PDF at the same position. Another tab or device reloads
  it on becoming visible.

Since annotations are standard PDF objects, they also appear in other PDF
readers, and highlights made elsewhere are listed and editable here. Because
updates are incremental, the text of edited or deleted comments remains
recoverable from the file bytes.

PDF.js renders the highlights and shows each comment in a popup on hover or tap.

### 6. Closing and restarting

`Library` flushes the current position and returns to the library while retaining
the globally active document. `Close PDF` also clears `current_document_id`, but
keeps the document's reading state. A backend restart performs the same active
document clear during application creation.

## Persistent data

SQLite is stored at `pdf-reader/data/pdf-reader.sqlite3` on the host and
`/data/pdf-reader.sqlite3` in the container. WAL and shared-memory sidecar files
can exist while the service is running.

| Table | Purpose | Important columns |
| --- | --- | --- |
| `documents` | Current library index | `id`, `fingerprint`, unique `relative_path`, `size`, `modified_ns`, timestamps |
| `reading_states` | One position per document | `document_id`, `page_number`, `anchor_x`, `anchor_y`, `updated_at` |
| `document_zooms` | At most one zoom per PDF and platform | `document_id`, `platform`, `mode`, `ratio`, `updated_at` |
| `settings` | Global application state | key/value rows for `current_document_id` and `mobile_zoom_percent` |

Connections enable foreign keys, wait up to 30 seconds for locks, and use WAL
journaling. Schema creation is idempotent. The only explicit legacy migration adds
and populates `documents.fingerprint`.

## HTTP API

All JSON API responses set `Cache-Control: no-store`. API `HTTPException`s become
`{"error": "..."}` responses.

| Method and path | Purpose |
| --- | --- |
| `GET /pdf-reader/api/health` | Process-level liveness check; does not inspect the library or database |
| `GET /pdf-reader/api/library` | Rescan and return documents, current document ID, reading state, and mobile zoom |
| `GET /pdf-reader/api/state` | Rescan and return the global current document ID, reading state, and mobile zoom |
| `PUT /pdf-reader/api/current-document` | Set a valid document ID or `null` |
| `PUT /pdf-reader/api/settings/mobile-zoom` | Validate and store the global `percent` from 100 through 500 |
| `GET /pdf-reader/api/documents/:id/state` | Return the saved state or `null`, including `zooms.desktop` and `zooms.mobile`, and the `documentVersion` of the file |
| `PUT /pdf-reader/api/documents/:id/state` | Validate and upsert `pageNumber`, `anchorX`, `anchorY`, and optionally the `zoom` of one `platform` |
| `POST /pdf-reader/api/documents/:id/annotations` | Add a highlight from `pageNumber`, `quadPoints`, `contents`, and optionally `version` |
| `PATCH /pdf-reader/api/documents/:id/annotations/:annotationId` | Replace the comment of a highlight from `pageNumber`, `contents`, and `version` |
| `DELETE /pdf-reader/api/documents/:id/annotations/:annotationId` | Delete a highlight, its popup and replies; query `pageNumber` and `version` |
| `GET /pdf-reader/content/:id` | Serve a validated in-library PDF with conditional and Range support; `?download=1` serves it as an attachment, always revalidated |
| `GET /pdf-reader/` | Serve `index.html` |
| `GET /pdf-reader/:asset` | Serve frontend and vendored PDF.js assets |

The backend validates `pageNumber >= 1`, both anchors in `[0, 1]`, a known
`platform` and zoom `mode`, a custom `ratio` in `(0, 20]`, and an integer
mobile zoom from 100 through 500. Reading states are saved without parsing the
PDF, so their upper page bound is not validated. The client clamps a saved page to
the loaded PDF's actual page count.

Annotation requests accept 1 to 500 quads of eight finite numbers and a comment of
at most 10000 characters. `annotationId` is the PDF.js id (`57R`). Errors are:

| Status | Meaning |
| --- | --- |
| `400` | Invalid field, or page beyond the last page |
| `404` | Unknown document or annotation |
| `409` | `version` no longer matches the file, or the target is not an editable highlight |
| `422` | Encrypted or damaged PDF |
| `503` | The library file or directory is not writable |

The content ETag combines the document ID and version, and the client adds
`?v=<version>` to content URLs, so that cached bytes are not reused after a change.

## Dependencies and build

| Dependency | Version or source | Role |
| --- | --- | --- |
| Python | `python:3.12-slim` | Runtime image |
| Flask | `3.1.2` | Routing, JSON API, static and conditional file serving |
| Gunicorn | `23.0.0` | Production WSGI server |
| SQLite | Python standard library | Library index and shared state |
| pypdf | `7.4.0` | Incremental annotation writes |
| Node | `node:22-alpine` | Build stage only |
| PDF.js | `pdfjs-dist` `6.2.108` | Browser renderer, viewer, worker, search, links, fonts, color maps, and WASM assets |
| Nginx | Root Compose service | Prefix routing, authentication hook, and Range proxying |
| FileBrowser | Root Compose service | File management for the mounted `Magazines` directory |
| Authelia | Root Compose `open` profile | Public-mode authentication outside Flask |

`npm ci` omits development and optional packages. Only PDF.js browser assets are
copied into the final image; Node is absent from runtime. The frontend uses native
ES modules and modern browser APIs without transpilation or polyfills.

The base images and root Compose images use moving tags such as `python:3.12-slim`,
`node:22-alpine`, and `latest`. Application packages are pinned, but image rebuilds
are not fully reproducible over time.

## Configuration and deployment

| Variable | Application default | Compose value | Meaning |
| --- | --- | --- | --- |
| `LIBRARY_ROOT` | `/library` | `/library` | Recursively scanned PDF root |
| `DATABASE_PATH` | `/data/pdf-reader.sqlite3` | `/data/pdf-reader.sqlite3` | SQLite database file |
| `STATIC_ROOT` | `<pdf-reader>/static` | `/app/static` | Served frontend and vendored PDF.js tree |

Compose mounts `filebrowser/data/Magazines` at `/library` and `pdf-reader/data`
at `/data`, both read-write. The container runs as UID and GID 1000, so that
identity needs write permission on the host data directory, and on the library
directories for annotations. Files are added, renamed, and removed through
FileBrowser; this service only changes the annotations of existing PDFs. A
rewritten PDF keeps its permissions and is owned by UID 1000.

### Open-mode request path

The public surface confirms the proxy and authentication boundary; container,
mount, and database details remain repository-derived. Open mode routes requests
as follows:

1. Port 80 redirects to HTTPS, except for the ACME challenge path.
2. Nginx terminates TLS and HTTP/2 for `PUBLIC_DOMAIN` (`pbruneau.fr`), and
   redirects `www.` to it.
3. `/pdf-reader` redirects to `/pdf-reader/`.
4. Every `/pdf-reader/` request runs the internal `/authelia-verify` subrequest.
   Nginx supplies the original absolute URL through `X-Original-URL`.
5. Authelia uses a domain cookie, a default-deny policy, and a one-factor rule for
   `PUBLIC_DOMAIN`.
6. An authentication failure becomes a `302` to
   `/authelia/login?redirect=<original request URI>`.
7. An accepted request is proxied, with its `/pdf-reader/` prefix intact, to
   `pdf-reader:8000`. Content requests also forward `Range` and `If-Range`.

Unauthenticated live requests to both `/pdf-reader/` and
`/pdf-reader/api/health` currently follow that `302` login flow. The external
health URL is therefore not a public liveness probe. The Docker health check
bypasses Nginx and calls the backend directly on `127.0.0.1:8000`.

From the repository root:

```bash
# Full deployments
./deploy.sh lan --build
./deploy.sh open --build

# Rebuild only this image
docker compose build pdf-reader

# Backend test suite in an isolated container
docker compose run --rm pdf-reader \
  python -m unittest backend.test_app backend.test_annotations

# Runtime checks
curl -fsS http://localhost:6080/pdf-reader/api/health
docker compose logs -f pdf-reader
```

The LAN URL is `http://HOST:6080/pdf-reader/`. The configured public URL is
`https://pbruneau.fr/pdf-reader/` and is protected at Nginx by Authelia.
Flask itself performs no authentication or authorization.

## Tests

[`backend/test_app.py`](backend/test_app.py) currently covers:

- Library discovery in nested folders and the reading-state round trip.
- Closing the active document without deleting its saved position.
- Clearing only the active document during application startup.
- Preserving document identity across a rename.
- Keeping simultaneously present identical files as separate documents.
- HTTP byte-range support for PDF content.
- Basic reading-state validation.
- Global mobile zoom defaults, validation, update, and restart persistence.
- Per-platform document zoom round trip, validation, rename, and restart
  persistence.

[`backend/test_annotations.py`](backend/test_annotations.py) covers:

- Highlight creation, original bytes kept, identity, reading state, version, and
  ETag.
- Quad normalization, existing annotation arrays, and non-ASCII comments.
- Editing and deleting, including rich text, popups, and replies.
- Request validation, unknown or unsuitable targets, and stale versions.
- Damaged, encrypted, and read-only files left untouched.

Not covered:

- Frontend behavior, browser history, rendering, zoom, search, outline, or touch
  gestures.
- Multi-tab synchronization and write conflicts.
- Corrupt, encrypted, partially uploaded, deleted-during-scan, or very large PDFs.
- SQLite contention, permission failures, schema upgrades, and backup or recovery.
- Nginx, Authelia, FileBrowser, Compose, and end-to-end Range behavior.
- Accessibility and cross-browser testing.

## Known limitations and failure modes

| Symptom or area | Cause and behavior |
| --- | --- |
| Shared state changes unexpectedly | The database has one global current document and one position per PDF. Concurrent readers are last-writer-wins. |
| Updates from another tab appear late | Synchronization only runs when a tab becomes visible, and only when no save is queued or in flight. |
| A final position is missing | The 900 ms autosave normally catches scrolling, but `pagehide` persistence is best-effort and network or process loss can drop the last update. A toast reports ordinary save failures while the page remains active. |
| A PDF fails to open | Corrupt, unsupported, or password-protected files can make PDF.js reject loading. The parallel current-document update may already have succeeded, leaving that file as the Continue target. |
| Library refresh fails | A file disappearing or changing while scanned, unreadable files, SQLite errors, or data-directory permissions can fail the whole request. Scan exceptions are not isolated per file. |
| Large libraries refresh slowly | Scanning is synchronous, changed files require hashing, and `/api/library` currently scans twice. Requests serialize scans only within one process. |
| Rename state attaches unexpectedly | Rename matching uses sampled content fingerprints. Multiple identical missing files can make rename association ambiguous. |
| Replaced content is stale or keeps identity | Unchanged path, size, and `mtime_ns` bypass fingerprinting and keep the same version, so cached bytes can be reused for one hour. Large-file fingerprints sample only three regions. |
| Direct `?document=<id>` navigation opens an unexpected view | Initial loading ignores the query parameter and follows the server's current document, or opens the library when none is current. The query parameter is only consumed during `popstate`, so stable deep links are not implemented. |
| Changing the mobile zoom setting has no effect on a PDF | The PDF has a saved mobile zoom, which takes precedence over the global default. |
| Search misses visible words | Search uses the PDF text layer. Image-only scans have no OCR. |
| Database startup fails or stalls | UID 1000 needs write access to the data directory. SQLite waits up to 30 seconds for a lock. WAL sidecar handling matters during manual backups. |
| A public health probe receives `302` | Open mode authenticates the API as well as the UI. Use the container health status, a direct internal request, or an authenticated external monitor. |
| A comment cannot be saved | The library directory is not writable by UID 1000 (`503`), or the PDF is encrypted or damaged (`422`). |
| Saving a comment is slow | pypdf reads the whole file, and the client downloads the changed PDF again. Both grow with the file size. |
| Some annotations are not listed | Only highlights are listed and editable. Underlines, notes, and ink are displayed by PDF.js but managed with other tools. |
| A selection gets no `Comment` button | A highlight covers one page only. Image-only scans have no selectable text. |
| A comment is lost after replacing a file | A PDF overwritten through FileBrowser during an annotation write is last-writer-wins. |
| A highlight is missing from a macOS thumbnail | Quick Look thumbnails can omit annotations on pages whose box does not start at the origin. Preview shows them. |
| Additional Gunicorn workers behave oddly | Startup clearing and library locking are not designed for multiple worker processes. Keep the configured single worker unless those semantics are redesigned. |
| A custom URL prefix fails | `/pdf-reader/` is hard-coded in backend routes, frontend asset URLs, API URLs, history URLs, Nginx, and the health check. |

Other scope limits include no upload endpoint, no print controls, no annotation
types besides highlights, no form-state persistence, no OCR, and no background
library watcher.
New files become visible on the next library load or manual refresh.

## Change guide

| Change | Primary code |
| --- | --- |
| Library inclusion, fingerprints, rename semantics | [`LibraryStore.scan_library()`](backend/app.py#L127-L231) and [`_document_fingerprint()`](backend/app.py#L109-L125) |
| Database schema or persisted fields | [`_initialize_database()`](backend/app.py#L58-L107), state serializers, API validation, and matching frontend payloads |
| API routes, cache headers, or static serving | [`create_app()`](backend/app.py#L541-L754) |
| Open and close lifecycle | [`openDocument()`](frontend/app.js#L553-L660), [`disposeCurrentDocument()`](frontend/app.js#L516-L550), and [`closeCurrentDocument()`](frontend/app.js#L491-L513) |
| Reading-position semantics | [`restorePosition()`](frontend/app.js#L771-L808), [`capturePosition()`](frontend/app.js#L816-L865), and the save queue |
| PDF.js viewer options and assets | [`frontend/app.js`](frontend/app.js#L1-L101), [`Dockerfile`](Dockerfile#L1-L25), and [`package.json`](package.json) |
| Annotation format and file writing | [`backend/annotations.py`](backend/annotations.py) and `LibraryStore.mutate_document()` |
| Selection, comment form, and comment list | [`frontend/annotations.js`](frontend/annotations.js) and [`frontend/app.js`](frontend/app.js) |
| Library or reader markup | [`frontend/index.html`](frontend/index.html) plus the DOM lookup table at [`frontend/app.js`](frontend/app.js#L32-L87) |
| Responsive layout and PDF.js overrides | [`frontend/styles.css`](frontend/styles.css) |
| Public versus LAN access | [`../deploy.sh`](../deploy.sh), Compose, and the two Nginx configurations |

Any state-contract change needs coordinated backend validation, SQLite migration,
frontend serialization and restore logic, plus round-trip and restart tests.
