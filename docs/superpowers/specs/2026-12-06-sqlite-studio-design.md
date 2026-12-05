# sqlite-studio — Design Specification

**Date:** 2026-12-06
**Status:** Ready for user approval

## 1. Intent & Why

Build an ultra-lightweight, zero-runtime-dependency npm package (`sqlite-studio`) runnable via `npx sqlite-studio` that starts a local web server with a modern studio UI (in the spirit of Prisma Studio and Drizzle Studio) for **complete SQLite database management**.

### Goals
- **Instant, zero-friction CLI:** Run `npx sqlite-studio` with optional path/flags; auto-detect local `.db`, `.sqlite`, and `.sqlite3` files when no path is given.
- **Zero npm runtime dependencies (`"dependencies": {}`):** Rely exclusively on modern built-in Node.js APIs (`node:sqlite`, `node:http`, `node:util` `parseArgs`, `node:fs`, `node:path`, `node:child_process`) so `npx` downloads and runs in ~1 second with no native compilation.
- **Minimal frontend bundle:** Ship a pre-built static SPA in `dist/client/` targeting a minimal total footprint (~35–50 KB gzipped JS+CSS soft target, 65 KB hard ceiling) by using Svelte 5 + Tailwind CSS v4 without heavy third-party editors (CodeMirror/Monaco) or icon libraries.
- **Complete SQLite management:** Data browsing & inline editing, FK navigation, multi-tab SQL console, full schema management (tables, columns, indexes, views, safe table rebuilds), CSV/JSON/SQL import & export, and `PRAGMA`/maintenance diagnostics.

### Non-Goals
- Supporting databases other than SQLite (no Postgres/MySQL).
- Multi-user authentication, remote cloud hosting, or collaborative real-time editing.
- Supporting Node.js versions older than `22.13.0` (where `node:sqlite` requires `--experimental-sqlite` or is absent).
- Visual drag-and-drop ER diagram canvas in v1 (relationships are navigated inline via FK links and inspected in the Structure view).

### Anti-Goals
- Requiring native C++ toolchains (`node-gyp`, `better-sqlite3`) or loading entire databases into memory via WASM (`sql.js`).
- Bloating the client bundle with large dependencies when lightweight purpose-built modules suffice.
- Exposing a write-capable database server to the LAN (`0.0.0.0`) by default or running destructive DDL without explicit SQL preview/confirmation.

---

## 2. Constraints & Runtime Environment

- **Node.js:** `>=22.13.0` (`engines.node: ">=22.13.0"`, *architect call*: unflagged `node:sqlite` support without `--experimental-sqlite` or child-process re-exec), ESM-only (`"type": "module"`).
- **Production dependencies:** None (`"dependencies": {}`).
- **Build & devDependencies only:** TypeScript, Vite, Svelte 5 (`@sveltejs/vite-plugin-svelte`), Tailwind CSS v4 (`@tailwindcss/vite`), and bundler/test tooling.
- **Published package contents (`files`):** `dist/` (compiled CLI/server ESM + pre-built `dist/client/`), `README.md`, `LICENSE`.

---

## 3. Approaches Considered

1. **Pure Node (`node:sqlite` + `node:http`) + Pre-built Svelte 5 & Tailwind CSS v4 SPA *(Chosen)***
   - **Trade-offs:** 0 production npm dependencies, no native compilation, tiny compiled client bundle with no Virtual DOM, and modern reactivity (`$state`/`$derived`). Requires Node `>=22.13.0`.
2. **Legacy Node Compatibility (`better-sqlite3` or `sql.js`)**
   - **Trade-offs:** Works on Node 18/20, but `better-sqlite3` introduces native binary/build risks in `npx`, while `sql.js` loads the entire database into memory and breaks normal WAL workflows on large files.
3. **Zero-Build Vanilla HTML/JS Frontend**
   - **Trade-offs:** Eliminates frontend build tooling, but building and maintaining a reactive editable data grid, multi-tab SQL console, and visual schema builder with raw DOM manipulation becomes brittle and verbose.

---

## 4. Architecture Overview

```text
npx sqlite-studio [path] [flags]
        │
        ▼
[dist/cli.js] ──(Node >=22.13 check, parseArgs, DB discovery, open browser)
        │
        ▼
[dist/server/http.js] (node:http on 127.0.0.1:4983)
  ├── Static assets from dist/client/ (Svelte 5 + Tailwind v4 SPA)
  └── JSON / Stream API (/api/*) ──► [dist/server/db.js] (node:sqlite DatabaseSync)
```

---

## 5. CLI & Database Discovery

### Invocation & Flags
```text
sqlite-studio [path] [options]
```
- `[path]` (optional positional) or `--db <path>` (repeatable): SQLite database file(s) to open.
  - If explicit path(s) do not exist: fail with a clear error unless `--create` is passed (which creates an empty SQLite database file).
- `-p, --port <number>`: Port to listen on (default `4983`). If the default port is busy and `--port` was not explicitly provided, automatically try the next available port up to `+20`; if `--port` was explicitly specified and is busy, exit with a clear error.
- `-H, --host <address>`: Bind address (default `127.0.0.1`). If bound to a non-loopback address without `--readonly`, print a prominent security warning in the terminal.
- `-r, --readonly`: Open database(s) with `{ readOnly: true }`, reject all mutating API/SQL endpoints, and show a `READ-ONLY` badge/lock in the UI.
- `--create`: Allow creating a missing database file specified via `[path]`/`--db`.
- `--no-open`: Do not automatically open the default browser on startup.
- `-h, --help`, `-v, --version`: Print help / package version from `package.json`.

### Auto-Discovery (when no path is provided)
- Scan `process.cwd()` and common shallow project folders (`./data`, `./db`, `./database`, `./prisma`, `./drizzle`, max depth 2, ignoring `node_modules`, `.git`, `dist`) for files ending in `.db`, `.sqlite`, `.sqlite3`.
- If one or more files are found, select the first as active and register all discovered files in the UI database switcher.
- If none are found, still start the server and open the UI in a clean "Open or Create Database" welcome state (allowing the user to enter a file path or create a new `.db` file in `cwd`, unless `--readonly`).

### Startup & Shutdown Safety
- `dist/cli.js` checks `process.versions.node >= 22.13.0` (and dynamically imports `node:sqlite`) *before* referencing `node:sqlite` so users on older Node versions get a friendly upgrade message instead of an unhandled module error.
- On `SIGINT` / `SIGTERM`, close active `DatabaseSync` connections and shut down the HTTP server cleanly.

---

## 6. Backend Server & API Design

### Security & Transport
- **Local CSRF / DNS-Rebinding Guard:** Reject `/api/*` requests whose `Host` header does not match the bound host/port, and if an `Origin` header is present, require it to match `http://<bound-host>:<port>` (treating `localhost` and `127.0.0.1` consistently).
- **SQL Safety:**
  - Quote all SQLite identifiers safely (`"name"` with internal `"` escaped as `""`).
  - Use parameterized `?` placeholders for all cell values and filter predicates in generated queries.
  - Open `DatabaseSync` and execute `PRAGMA busy_timeout = 5000` and `PRAGMA foreign_keys = ON` immediately on connection initialization (*architect call*: avoids relying on `DatabaseSync` constructor options added after `22.13.0`).
- **Data Fidelity:**
  - JavaScript `Number` loses precision on 64-bit integers beyond `Number.MAX_SAFE_INTEGER`. Call `stmt.setReadBigInts(true)` on `StatementSync` read queries (*architect call*: supported uniformly from Node 22.5+ through 24.x) and serialize `bigint` values cleanly (as numbers if within safe integer range, or exact string representation with type metadata when outside safe range) so 64-bit IDs are never silently corrupted.
  - Handle `Uint8Array` (BLOB) values without breaking JSON serialization: return `{ __type: "blob", byteLength, hexPreview, base64 }` (truncating inline preview for large blobs, with a dedicated endpoint `GET /api/tables/:name/blob` for full binary download).

### REST API Endpoints
- `GET /api/meta`: Active DB info, registered/discovered DB list, `readonly` flag, `cwd`, SQLite version, Node version.
- `POST /api/databases/select`: Switch active DB among registered paths, or register a new path (`open` / `create`), subject to strict filesystem boundary rules (*architect call*):
  - **`--readonly` mode:** Only switching among already-registered databases (CLI args + startup auto-discovery) is permitted; `open` of unregistered paths and `create` return `403 Forbidden` (making `--host 0.0.0.0 --readonly` safe against arbitrary filesystem probing).
  - **Read-write on loopback (`127.0.0.1` / `localhost` / `::1`):** `open` allows any valid readable SQLite file on the local machine; `create` is restricted to paths resolving inside `cwd` (verified via canonical `fs.realpathSync` containment on the parent directory).
  - **Read-write on non-loopback `--host`:** Both `open` and `create` are restricted to paths resolving inside `cwd` via canonical `realpath` containment.
- `GET /api/schema`: Full schema introspection:
  - Tables and views from `sqlite_master` (excluding internal `sqlite_*` tables from the primary user list, or showing them in an optional toggle).
  - Columns via `PRAGMA table_xinfo("...")` (capturing `cid`, `name`, `type`, `notnull`, `dflt_value`, `pk`, and `hidden` for generated/virtual columns).
  - Foreign keys via `PRAGMA foreign_key_list("...")`.
  - Indexes via `PRAGMA index_list("...")` + `PRAGMA index_info("...")`.
  - Triggers and raw DDL (`sql` from `sqlite_master`).
  - Row counts per table (exact `COUNT(*)` for normal tables, with fast fallback/timeout protection if needed).
- **Data CRUD (`/api/tables/:name/rows`):**
  - `GET`: Supports `page`, `pageSize` (default `50`, max `500`), `sortBy`, `sortDir` (`asc`|`desc`), quick `search` across columns, and structured `filters` (`=`, `!=`, `<`, `<=`, `>`, `>=`, `LIKE`, `NOT LIKE`, `IS NULL`, `IS NOT NULL`, `IN`).
    - Row identification: prefers `rowid` when the table is not `WITHOUT ROWID`, or uses the primary key columns when `WITHOUT ROWID` (or no `rowid` exists).
    - Also includes FK display hints / lookup capability (`GET /api/tables/:name/fk-lookup?column=...&q=...`).
  - `POST`: Insert row (supports explicit `NULL`, `DEFAULT` omission, numbers, strings, JSON text, base64/hex BLOB).
  - `PATCH`: Update specific cell(s) using the exact row key (`rowid` or PK tuple); rejects ambiguous updates if a table has neither `rowid` nor PK.
  - `DELETE`: Delete one or more rows by exact row key(s) inside a transaction.
- **SQL Console (`POST /api/query`):**
  - Accepts `{ sql, wrapInTransaction?: boolean }`.
  - In `--readonly` mode, relies on SQLite's `readOnly: true` connection flag (guaranteeing SQLite itself rejects writes/DDL/PRAGMA mutations).
  - Supports multi-statement execution (splitting statements safely respecting strings, `--` line comments, `/* ... */` block comments, and `BEGIN...END` trigger bodies) and returns per-statement or final statement results (`columns`, `rows`, `changes`, `lastInsertRowid`, `durationMs`).
- **Schema / DDL Management (`/api/schema/*`, disabled in `--readonly`):**
  - `POST /api/schema/tables`: Create table from structured column/PK/FK/check/options (`STRICT`, `WITHOUT ROWID`) payload. Supports `?preview=true` to return generated SQL without executing.
  - `PATCH /api/schema/tables/:name`:
    - Native fast path (`ALTER TABLE ... RENAME TO`, `ADD COLUMN`, `RENAME COLUMN`, `DROP COLUMN` when valid in SQLite).
    - **Safe Table Rebuild** (`?preview=true` supported): When modifying column type, `NOT NULL`, `DEFAULT`, `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY`, or dropping constrained columns, builds the SQLite 12-step rebuild script (`PRAGMA foreign_keys = OFF`, `BEGIN`, `CREATE TABLE __sqlite_studio_tmp_...`, copy matching columns, `DROP TABLE`, `ALTER TABLE RENAME`, recreate indexes/triggers, `PRAGMA foreign_key_check`, `COMMIT`, restore `PRAGMA foreign_keys = ON`). Aborts and rolls back on any error.
  - `DELETE /api/schema/tables/:name`: Drop table or view.
  - `POST /api/schema/indexes` & `DELETE /api/schema/indexes/:name`: Create (`UNIQUE` optional, multi-column, `WHERE` partial index optional) and drop indexes.
  - `POST /api/schema/views` & `DELETE /api/schema/views/:name`: Create and drop views.
- **Import / Export & Diagnostics:**
  - `GET /api/export/:name?format=csv|json|sql` & `POST /api/export/query`: Stream/download RFC 4180 CSV, formatted JSON, or `CREATE` + `INSERT` SQL statements.
  - `POST /api/import/:name`: Import CSV or JSON payload into an existing table (with explicit column mapping) or create a new table inferred from headers/keys, wrapped in a single transaction.
  - `GET /api/info`: Database file size, `-wal` / `-shm` file sizes, and `PRAGMA` diagnostics (`journal_mode`, `page_size`, `page_count`, `freelist_count`, `encoding`, `foreign_keys`, `auto_vacuum`).
  - `POST /api/maintenance`: Run `VACUUM`, `ANALYZE`, `PRAGMA integrity_check`, `PRAGMA wal_checkpoint(TRUNCATE)`, or switch `PRAGMA journal_mode` (`WAL` / `DELETE`).

---

## 7. Frontend Architecture & UX (Minimal Bundle)

### Stack & Bundle Discipline
- **Svelte 5 + TypeScript + Tailwind CSS v4 + Vite.**
- **Target bundle size (*architect call*):** Ship a single clean Vite bundle (no lazy-chunk complexity or stripped features) with a **soft target of ~35–50 KB gzipped** total JS + CSS in `dist/client/` and a **hard ceiling of 65 KB gzipped** enforced in the build verification step.
- **Zero heavy client libraries:**
  - Hand-written inline SVG icon component with only the studio icons needed.
  - Custom lightweight SQL editor: layered monospace `<textarea>` + synchronized syntax-highlighted `<pre>` (SQL keywords, strings, numbers, comments) with `Ctrl/Cmd+Enter` execution, `Tab` indent, and a lightweight table/column autocomplete dropdown triggered from the live schema.

### UI Layout & Core Flows
- **Theme:** Modern dark and light themes (`prefers-color-scheme` default, persisted in `localStorage`).
- **Top Bar:** Brand, Database switcher dropdown (+ Open/Create DB modal), `RW` / `READ-ONLY` badge, DB Info / Maintenance button, Theme toggle.
- **Left Sidebar:** Filter input for schema objects, **Tables** (with row counts & `+` New Table button), **Views** (with `+` New View button), expandable column tree (PK/FK/type indicators).
- **Main Tabs:**
  1. **Data:** Filter bar (add/remove column filter chips + quick search), pagination controls (`Page X of Y`, page size selector), `+ Add Row` drawer/modal, bulk-select checkboxes + `Delete Selected`, Export dropdown. Sticky-header data grid supporting column resize/sort, distinct `NULL` badges, inline cell editing (double-click / Enter, `Esc` to cancel), JSON/long-text popover editor, BLOB preview/upload/download, and clickable FK badges to inspect/jump to the referenced parent row.
  2. **Structure:** Visual column table (add/edit/reorder/drop column) with live **SQL Preview** modal before executing table rebuilds; Indexes panel (create/drop); Foreign Keys panel; Raw DDL view.
  3. **SQL:** Multi-tab editor (`localStorage` persisted), run whole query or highlighted selection (`Ctrl/Cmd+Enter`), execution summary (duration, rows returned or rows affected), result grid (with CSV/JSON export), and searchable query history.
  4. **Import / Export & Info:** Guided CSV/JSON importer (upload file, preview parsed rows, map/rename columns, target existing or new table), full table/DB export, and `PRAGMA`/maintenance controls (`WAL` toggle, `VACUUM`, `integrity_check`).

---

## 8. Testing & Verification Strategy

- **Backend & SQLite Engine Tests (`node:test`):**
  - CLI `parseArgs` behavior, `--port`, `--readonly`, `--create`, and auto-discovery in temp directories.
  - HTTP security checks (`Host` / `Origin` local guard) and `--readonly` enforcement.
  - Introspection & CRUD across standard tables, `WITHOUT ROWID`, composite primary keys, generated columns, `bigint` 64-bit integers, `NULL` vs `""`, and `BLOB`s.
  - Safe table rebuild preserving rows, indexes, and foreign-key integrity (including rollback on invalid constraint).
  - Multi-statement SQL parsing/execution and CSV/JSON/SQL import & export round-trips.
- **Frontend Unit Tests & Build Verification:**
  - Unit tests for pure TypeScript client utilities (CSV parser/serializer, SQL tokenizer/splitter, filter builder).
  - `vite build` check verifying clean compilation, reporting exact gzipped JS + CSS asset sizes, and failing if total gzipped JS + CSS exceeds the 65 KB ceiling.
- **End-to-End Smoke Test:**
  - Run the built `dist/cli.js` against a temp SQLite database, verify HTTP static serving (`GET /`) and API CRUD/schema round-trips, then shut down cleanly.

---

## 9. Left to the Builder

- Exact visual palette tokens, spacing, and typography details within Tailwind CSS v4.
- Internal module layout inside `src/cli/`, `src/server/`, and `src/client/`.
- Exact keyboard shortcut mappings beyond `Ctrl/Cmd+Enter`, `Enter`, and `Escape`.
- Test file naming and organization.
