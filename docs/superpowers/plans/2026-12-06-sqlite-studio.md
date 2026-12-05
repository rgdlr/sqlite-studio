# sqlite-studio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `sqlite-studio`, a zero-runtime-dependency npm package runnable via `npx sqlite-studio` that launches a local web server and modern studio UI for complete SQLite database management.

**Architecture:** Pure Node.js (`>=22.13.0`) backend using built-in `node:sqlite`, `node:http`, and `node:util` `parseArgs` with zero production dependencies (`"dependencies": {}`), paired with a single-bundle Svelte 5 + Tailwind CSS v4 SPA compiled to `dist/client/` and served statically. All database writes, DDL table rebuilds, SQL console execution, and CSV/JSON/SQL transfers run through modular server services with strict `Host`/`Origin` CSRF guards and filesystem containment rules.

**Tech Stack:** TypeScript, Node.js `>=22.13.0` (`node:sqlite`, `node:http`, `node:test`), Vite, Svelte 5, Tailwind CSS v4.

**Spec:** [2026-12-06-sqlite-studio-design.md](file:///home/rgdlr/ws/dev/sqlite-studio/docs/superpowers/specs/2026-12-06-sqlite-studio-design.md)

## Global Constraints

- `engines.node: ">=22.13.0"`, ESM-only (`"type": "module"`).
- `"dependencies": {}` (zero production npm dependencies; only `devDependencies`).
- Published `files`: `["dist", "README.md", "LICENSE"]`.
- `dist/cli.js` must verify Node `>=22.13.0` before importing `node:sqlite`.
- Open `DatabaseSync` and immediately run `PRAGMA busy_timeout = 5000` and `PRAGMA foreign_keys = ON`; call `stmt.setReadBigInts(true)` on read queries.
- Default bind address `127.0.0.1`, default port `4983` (auto-increment up to `+20` when default is busy; fail fast if explicit `--port` is busy).
- `--readonly` opens DBs with `{ readOnly: true }`, rejects mutating API/SQL requests, and restricts `POST /api/databases/select` to already-registered DBs (`403` otherwise).
- Frontend single bundle in `dist/client/`: no heavy libraries (CodeMirror/Monaco/icon packs), ~35–50 KB gzipped soft target, **65 KB gzipped hard ceiling** enforced at build time.

## Review Focus

- **SQLite identifier/string quoting & multi-statement splitting:** Quoted identifiers (`"a""b"`), string literals containing `;`, `--`/`/* */` comments, and `CREATE TRIGGER ... BEGIN ... END;` bodies must not break `splitSqlStatements` (Task 2).
- **64-bit `bigint` & binary `BLOB` JSON round-trip:** Integers beyond `Number.MAX_SAFE_INTEGER` (e.g. `9007199254740993n`) and `Uint8Array` BLOBs (`0x00 0xff`, 0-byte BLOBs) must serialize without precision loss or crash and round-trip through CRUD (Tasks 2, 5).
- **12-step safe table rebuild & rollback:** Rebuilding a table with `WITHOUT ROWID`, indexes, triggers, or FK references must preserve rows/indexes/triggers and roll back cleanly on `PRAGMA foreign_key_check` failures (Task 6).
- **CSRF `Host`/`Origin` guard & `realpath` symlink containment:** Foreign `Origin` or mismatched `Host` must return `403`; `--readonly` `open`/`create` must return `403`; RW `create` escaping `cwd` via `../` or symlinks must return `403` (Tasks 3, 8).
- **RFC 4180 CSV & empty-string vs NULL fidelity:** Quoted fields with commas, doubled quotes `""`, embedded newlines, and UTF-8 BOM must parse and export cleanly without collapsing empty strings into `NULL` unintentionally (Task 7).

---

## File Structure

- `package.json`, `tsconfig.json`, `tsconfig.server.json`, `vite.config.ts`, `scripts/check-bundle.mjs` — Package manifest, TS/Vite build configs, 65 KB gzipped bundle verifier.
- `src/shared/types.ts` — Shared DTOs for meta, schema, rows, filters, query results, DDL payloads, transfer, diagnostics.
- `src/server/sql-utils.ts` — `quoteIdent`, `quoteLiteral`, `splitSqlStatements`, `serializeCell`, `decodeCellInput`.
- `src/server/db-registry.ts` — Shallow DB auto-discovery, `DatabaseManager` (lifecycle, active DB, `realpath` boundary checks).
- `src/server/introspect.ts` — Schema introspection (`sqlite_master`, `table_xinfo`, FKs, indexes, triggers, row counts) and `PRAGMA` info/maintenance.
- `src/server/crud.ts` — Paginated/filtered row queries, FK lookup, BLOB read, row insert/update/delete, multi-statement SQL runner.
- `src/server/ddl.ts` — `createTable`, native `alterTable` + 12-step safe rebuild (`preview` + execute), index & view DDL.
- `src/server/transfer.ts` — RFC 4180 CSV parser/formatter, CSV/JSON/SQL export, transactional CSV/JSON import.
- `src/server/http.ts` — Pure `node:http` router, static asset server, `Host`/`Origin` guard, `--readonly` guard, API endpoints.
- `src/cli/args.ts`, `src/cli/index.ts` — `parseArgs`, Node version check, port binding, security warning, browser open, shutdown.
- `src/client/*` — Svelte 5 + Tailwind v4 SPA (`index.html`, `app.css`, `main.ts`, `App.svelte`, `lib/`, `components/`).
- `tests/*.test.ts` — `node:test` suites covering every module plus E2E CLI smoke test.

---

### Task 1: Package Scaffolding, Shared Types, and Bundle Checker

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `tsconfig.server.json`
- Create: `vite.config.ts`
- Create: `scripts/check-bundle.mjs`
- Create: `src/shared/types.ts`
- Create: `LICENSE`, `README.md` (minimal placeholder, expanded later if needed)

**Interfaces:**
- Produces: `src/shared/types.ts` exporting `SerializedBlob`, `CellValue`, `ColumnInfo`, `ForeignKeyInfo`, `IndexInfo`, `TableSchema`, `ViewInfo`, `TriggerInfo`, `SchemaSnapshot`, `FilterOperator`, `RowFilter`, `RowsQuery`, `RowsPage`, `SqlStatementResult`, `ColumnDraft`, `TableCreateInput`, `TableAlterInput`, `DbMeta`, `DbDiagnostics`.

- [ ] **Step 1: Initialize git repository and install devDependencies**

Run in `/home/rgdlr/ws/dev/sqlite-studio`:
```bash
git init && npm init -y
npm install -D typescript @types/node vite svelte @sveltejs/vite-plugin-svelte tailwindcss @tailwindcss/vite tsx
```
Expected: `node_modules/` created with only `devDependencies` (`"dependencies"` absent or `{}`).

- [ ] **Step 2: Configure `package.json`, `tsconfig.json`, `tsconfig.server.json`, and `vite.config.ts`**

Configure `package.json`:
- `"name": "sqlite-studio"`, `"version": "0.1.0"`, `"type": "module"`, `"engines": { "node": ">=22.13.0" }`, `"bin": { "sqlite-studio": "./dist/cli/index.js" }`, `"files": ["dist", "README.md", "LICENSE"]`, `"dependencies": {}`.
- Scripts:
  - `"build:server": "tsc -p tsconfig.server.json"`
  - `"build:client": "vite build && node scripts/check-bundle.mjs"`
  - `"build": "npm run build:server && npm run build:client"`
  - `"test": "node --experimental-strip-types --test tests/*.test.ts"` (or `tsx --test tests/*.test.ts` if needed for `.svelte`/TS resolution; use `node --test` via `tsx --test` consistently).
Configure `tsconfig.server.json` targeting `ES2023`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `outDir: "dist"`, `rootDir: "src"`, `include: ["src/cli/**/*", "src/server/**/*", "src/shared/**/*"]`, `strict: true`.
Configure `vite.config.ts` with `root: "src/client"`, `plugins: [svelte(), tailwindcss()]`, `build.outDir: "../../dist/client"`, `build.emptyOutDir: true`.

- [ ] **Step 3: Write `scripts/check-bundle.mjs` and `src/shared/types.ts`**

`scripts/check-bundle.mjs` walks `dist/client/assets` (and `dist/client/index.html`), computes `zlib.gzipSync(buf).length` for all `.js` and `.css` files, prints per-asset and total KB, and exits `1` if total gzipped JS + CSS exceeds `65 * 1024` bytes (`66560`).

`src/shared/types.ts` defines all shared request/response types:
- `SerializedBlob`: `{ __type: 'blob'; byteLength: number; hexPreview: string; base64?: string }`
- `SerializedBigInt`: `{ __type: 'bigint'; value: string }`
- `CellValue`: `string | number | boolean | null | SerializedBlob | SerializedBigInt`
- `ColumnInfo`: `{ cid: number; name: string; type: string; notnull: boolean; dfltValue: string | null; pk: number; hidden: number }`
- `ForeignKeyInfo`: `{ id: number; seq: number; table: string; from: string; to: string; onUpdate: string; onDelete: string }`
- `IndexInfo`: `{ name: string; unique: boolean; origin: string; partial: boolean; columns: string[]; sql: string | null }`
- `TableSchema`: `{ name: string; type: 'table'; sql: string | null; withoutRowid: boolean; strict: boolean; rowCount: number; columns: ColumnInfo[]; foreignKeys: ForeignKeyInfo[]; indexes: IndexInfo[]; triggers: TriggerInfo[] }`
- `FilterOperator`: `'=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'NOT LIKE' | 'IS NULL' | 'IS NOT NULL' | 'IN'`
- `RowFilter`: `{ column: string; op: FilterOperator; value?: string | string[] }`
- `RowsPage`: `{ columns: ColumnInfo[]; rows: Array<{ __rowKey: Record<string, CellValue>; cells: Record<string, CellValue> }>; total: number; page: number; pageSize: number; rowIdMode: 'rowid' | 'pk' | 'none' }`
- `DbMeta`, `SqlStatementResult`, `ColumnDraft`, `TableCreateInput`, `TableAlterInput`, `DbDiagnostics`.

- [ ] **Step 4: Verify TypeScript compilation of `src/shared/types.ts`**

Run: `npx tsc -p tsconfig.server.json --noEmit`
Expected: PASS (exit 0).

- [ ] **Step 5: Commit**

```bash
git add package.json tsconfig.json tsconfig.server.json vite.config.ts scripts/check-bundle.mjs src/shared/types.ts
git commit -m "chore: scaffold package, build configs, bundle check, and shared types"
```

---

### Task 2: SQL Quoting, Statement Splitting, and Cell Serialization (`src/server/sql-utils.ts`)

**Files:**
- Create: `src/server/sql-utils.ts`
- Test: `tests/sql-utils.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts` (`CellValue`, `SerializedBlob`, `SerializedBigInt`).
- Produces:
  - `quoteIdent(name: string): string`
  - `quoteLiteral(value: string): string`
  - `splitSqlStatements(sql: string): string[]`
  - `serializeValue(raw: unknown): CellValue`
  - `decodeInputValue(input: unknown): null | string | number | bigint | Uint8Array`

- [ ] **Step 1: Write failing tests in `tests/sql-utils.test.ts`**

Test:
1. `quoteIdent('user"data') === '"user""data"'`, rejects `\0` bytes.
2. `splitSqlStatements` splits `SELECT 1; SELECT 'a;b'; -- comment;\n/* ; */ CREATE TRIGGER t AFTER INSERT ON u BEGIN INSERT INTO log VALUES (1); UPDATE u SET x=2; END; SELECT 2;` into exact 4 statements without splitting inside quotes, comments, or `BEGIN...END` blocks.
3. `serializeValue(9007199254740993n)` returns `{ __type: 'bigint', value: '9007199254740993' }`, while `serializeValue(42n)` returns `42`.
4. `serializeValue(new Uint8Array([0, 255]))` returns `{ __type: 'blob', byteLength: 2, hexPreview: '00ff', base64: 'AP8=' }`, and `serializeValue(new Uint8Array([]))` returns `byteLength: 0`.
5. `decodeInputValue({ __type: 'bigint', value: '9007199254740993' }) === 9007199254740993n` and `decodeInputValue({ __type: 'blob', base64: 'AP8=' })` returns `Uint8Array([0, 255])`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/sql-utils.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `src/server/sql-utils.ts`**

Implement `quoteIdent`, `quoteLiteral`, state-machine `splitSqlStatements` (tracking single/double/backtick/bracket quotes, `--` and `/* */` comments, and `BEGIN...END` depth for `CREATE TRIGGER`), `serializeValue`, and `decodeInputValue`. Truncate inline `base64` on `serializeValue` only when `byteLength > 65536` (keeping `hexPreview` to first 32 bytes).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/sql-utils.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/sql-utils.ts tests/sql-utils.test.ts
git commit -m "feat: add SQL quoting, statement splitter, and bigint/blob serialization"
```

---

### Task 3: Database Discovery & Connection Registry (`src/server/db-registry.ts`)

**Files:**
- Create: `src/server/db-registry.ts`
- Test: `tests/db-registry.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts` (`DbMeta`).
- Produces:
  - `discoverDatabases(cwd: string): string[]`
  - `isLoopbackHost(host: string): boolean`
  - `class DatabaseManager`:
    - `constructor(opts: { cwd: string; initialPaths: string[]; readonly: boolean; create: boolean; host: string })`
    - `init(): void`
    - `getActiveDb(): { path: string; db: DatabaseSync } | null`
    - `getMeta(): DbMeta`
    - `selectDatabase(req: { action: 'switch' | 'open' | 'create'; path: string }): DbMeta`
    - `closeAll(): void`

- [ ] **Step 1: Write failing tests in `tests/db-registry.test.ts`**

Test:
1. `discoverDatabases` finds `.db`/`.sqlite`/`.sqlite3` in `cwd` and `./data`, `./db`, `./prisma`, `./drizzle` (depth <= 2), ignores `node_modules/` and `.git/`.
2. `DatabaseManager` starts cleanly with 0 discovered DBs (`getActiveDb() === null`) and allows `create` inside `cwd` when RW.
3. In `--readonly` mode, `selectDatabase({ action: 'open', path: otherPath })` and `create` throw `ForbiddenError` (`403`), while `switch` among pre-registered paths succeeds.
4. In RW mode on loopback, `create` outside `cwd` (via `../escape.db` or a symlink pointing outside `cwd`) throws `ForbiddenError` (`403`) via `realpathSync` check, while `open` of an existing local `.db` outside `cwd` succeeds; on non-loopback `--host` (`0.0.0.0`), both `open` and `create` outside `cwd` throw `403`.
5. `PRAGMA busy_timeout` returns `5000` and `PRAGMA foreign_keys` returns `1` on opened connections.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/db-registry.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/db-registry.ts`**

Implement `discoverDatabases`, `isLoopbackHost`, custom `HttpError(status, code, message)`, and `DatabaseManager` using `node:sqlite` `DatabaseSync`. Verify SQLite file header (`SQLite format 3\0` or empty 0-byte file) when opening existing files. Verify parent directory `fs.realpathSync` containment against `fs.realpathSync(cwd)` before `create` (or `open` when non-loopback).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/db-registry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/db-registry.ts tests/db-registry.test.ts
git commit -m "feat: add database auto-discovery, connection manager, and path security"
```

---

### Task 4: Schema Introspection & PRAGMA Diagnostics (`src/server/introspect.ts`)

**Files:**
- Create: `src/server/introspect.ts`
- Test: `tests/introspect.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`, `src/server/sql-utils.ts` (`quoteIdent`).
- Produces:
  - `getSchemaSnapshot(db: DatabaseSync, includeInternal?: boolean): SchemaSnapshot`
  - `getTableSchema(db: DatabaseSync, tableName: string): TableSchema`
  - `getDbDiagnostics(db: DatabaseSync, dbPath: string): DbDiagnostics`
  - `runMaintenance(db: DatabaseSync, action: 'vacuum' | 'analyze' | 'integrity_check' | 'wal_checkpoint' | 'journal_wal' | 'journal_delete', readonly: boolean): { ok: boolean; detail: string }`

- [ ] **Step 1: Write failing tests in `tests/introspect.test.ts`**

Test:
1. Introspects standard table, `WITHOUT ROWID` table, `STRICT` table, generated column (`GENERATED ALWAYS AS (...) VIRTUAL` -> `hidden: 2`), composite primary key (`pk: 1, 2`), foreign key (`onDelete: 'CASCADE'`), partial index, view, and trigger.
2. Returns accurate `rowCount` per table and excludes `sqlite_sequence` unless `includeInternal: true`.
3. `getDbDiagnostics` returns file size, `-wal` size if present, `journalMode`, `pageSize`, `pageCount`, `freelistCount`, `encoding`, `foreignKeys`.
4. `runMaintenance` executes `integrity_check` (returns `'ok'`), `vacuum`, `analyze`, `journal_wal`, and rejects mutating maintenance when `readonly === true`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/introspect.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/introspect.ts`**

Query `sqlite_master`, `PRAGMA table_xinfo(...)`, `PRAGMA foreign_key_list(...)`, `PRAGMA index_list(...)`, `PRAGMA index_info(...)`, and `SELECT COUNT(*)`. Parse `WITHOUT ROWID` / `STRICT` from `sqlite_master.sql` (case-insensitive outside quotes).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/introspect.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/introspect.ts tests/introspect.test.ts
git commit -m "feat: add full SQLite schema introspection and PRAGMA maintenance"
```

---

### Task 5: Data CRUD, FK Lookup, BLOB Read, and SQL Runner (`src/server/crud.ts`)

**Files:**
- Create: `src/server/crud.ts`
- Test: `tests/crud.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`, `src/server/sql-utils.ts`, `src/server/introspect.ts` (`getTableSchema`).
- Produces:
  - `queryRows(db: DatabaseSync, tableName: string, query: RowsQuery): RowsPage`
  - `insertRow(db: DatabaseSync, tableName: string, values: Record<string, unknown>): { rowKey: Record<string, CellValue> }`
  - `updateRow(db: DatabaseSync, tableName: string, rowKey: Record<string, unknown>, changes: Record<string, unknown>): void`
  - `deleteRows(db: DatabaseSync, tableName: string, rowKeys: Array<Record<string, unknown>>): { deleted: number }`
  - `readBlobCell(db: DatabaseSync, tableName: string, column: string, rowKey: Record<string, unknown>): Uint8Array`
  - `lookupFkRows(db: DatabaseSync, tableName: string, column: string, q: string): Array<{ value: CellValue; label: string }>`
  - `executeSql(db: DatabaseSync, sql: string, opts?: { wrapInTransaction?: boolean }): SqlStatementResult[]`

- [ ] **Step 1: Write failing tests in `tests/crud.test.ts`**

Test:
1. Pagination, `sortBy`/`sortDir`, quick `search`, and structured filters (`=`, `LIKE`, `IS NULL`, `IS NOT NULL`, `IN`) on standard tables.
2. Insert, update, and delete on: (a) standard `rowid` table without PK, (b) `WITHOUT ROWID` table with composite PK, (c) 64-bit `bigint` IDs (`9007199254740993n`), (d) `Uint8Array` BLOB round-trip + `readBlobCell`, (e) empty string `""` vs `null`.
3. `lookupFkRows` returns parent values & preview labels for an FK column.
4. `executeSql` runs multi-statement script, reports `columns`/`rows` for `SELECT` and `changes`/`lastInsertRowid` for DML, measures `durationMs`, and on a `readOnly: true` DB rejects `INSERT`/`CREATE` with a SQLite error.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/crud.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/crud.ts`**

Use `stmt.setReadBigInts(true)` on read statements. Detect `rowIdMode`: `'rowid'` if `!table.withoutRowid` (and check `rowid` selectable), `'pk'` if `pkColumns.length > 0`, else `'none'` (reject `updateRow`/`deleteRows` cleanly if `'none'`). Validate all column names against `table.columns` before constructing SQL.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/crud.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/crud.ts tests/crud.test.ts
git commit -m "feat: add row CRUD, FK lookup, BLOB reader, and multi-statement SQL runner"
```

---

### Task 6: Schema & DDL Engine with Safe 12-Step Rebuild (`src/server/ddl.ts`)

**Files:**
- Create: `src/server/ddl.ts`
- Test: `tests/ddl.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`, `src/server/sql-utils.ts`, `src/server/introspect.ts` (`getTableSchema`).
- Produces:
  - `createTable(db: DatabaseSync, input: TableCreateInput, preview?: boolean): { sql: string; executed: boolean }`
  - `alterTable(db: DatabaseSync, tableName: string, input: TableAlterInput, preview?: boolean): { sql: string; executed: boolean; rebuilt: boolean }`
  - `dropObject(db: DatabaseSync, type: 'table' | 'view', name: string): { sql: string }`
  - `createIndex(db: DatabaseSync, input: { name: string; table: string; columns: string[]; unique?: boolean; where?: string }): { sql: string }`
  - `dropIndex(db: DatabaseSync, name: string): { sql: string }`
  - `createView(db: DatabaseSync, input: { name: string; selectSql: string; replace?: boolean }): { sql: string }`

- [ ] **Step 1: Write failing tests in `tests/ddl.test.ts`**

Test:
1. `createTable` generates valid SQL with `STRICT`, `WITHOUT ROWID`, `PRIMARY KEY`, `AUTOINCREMENT`, `DEFAULT`, `CHECK`, and `FOREIGN KEY ... ON DELETE CASCADE`, and respects `preview: true` without mutating DB.
2. `alterTable` uses native `ALTER TABLE` for `renameTable`, `addColumn`, `renameColumn`, and simple `dropColumn` (`rebuilt: false`).
3. `alterTable` performs the 12-step safe rebuild (`rebuilt: true`) when changing column type/notnull/default/FK or dropping a PK/indexed column, preserving all rows, user indexes, and triggers, and supporting `WITHOUT ROWID` tables.
4. When a rebuild sets `NOT NULL` on a column containing `NULL` or violates `PRAGMA foreign_key_check`, the transaction rolls back completely leaving original table, data, and `PRAGMA foreign_keys = 1` intact.
5. `createIndex` / `dropIndex`, `createView` / `dropObject`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/ddl.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/ddl.ts`**

For safe rebuild: capture existing `sql` of indexes and triggers on the target table (excluding `sqlite_autoindex_*`), build temp table `__sqlite_studio_tmp_<uuid>` with updated column definitions, copy intersecting columns, drop old table, rename temp table, recreate indexes & triggers, run `PRAGMA foreign_key_check`, commit, and always restore `PRAGMA foreign_keys = ON` in a `finally` block (with `PRAGMA foreign_keys = OFF` executed outside the transaction as SQLite requires).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/ddl.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/ddl.ts tests/ddl.test.ts
git commit -m "feat: add schema DDL builder and safe 12-step table rebuild engine"
```

---

### Task 7: CSV / JSON / SQL Import & Export (`src/server/transfer.ts`)

**Files:**
- Create: `src/server/transfer.ts`
- Test: `tests/transfer.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`, `src/server/sql-utils.ts`, `src/server/introspect.ts`.
- Produces:
  - `parseCsv(text: string): { headers: string[]; rows: string[][] }`
  - `formatCsv(columns: string[], rows: Array<Record<string, CellValue>>): string`
  - `exportTable(db: DatabaseSync, tableName: string, format: 'csv' | 'json' | 'sql'): { contentType: string; filename: string; body: string }`
  - `exportQueryResult(columns: string[], rows: Array<Record<string, CellValue>>, format: 'csv' | 'json'): { contentType: string; body: string }`
  - `importData(db: DatabaseSync, opts: { targetTable: string; format: 'csv' | 'json'; content: string; createTable?: boolean; columnMap?: Record<string, string>; emptyStringAsNull?: boolean }): { inserted: number; table: string }`

- [ ] **Step 1: Write failing tests in `tests/transfer.test.ts`**

Test:
1. `parseCsv` handles UTF-8 BOM (`\uFEFF`), CRLF & LF, quoted fields with commas, doubled quotes `""`, and embedded newlines inside quotes.
2. `formatCsv` escapes quotes/commas/newlines per RFC 4180 and formats `NULL` as empty field while preserving `""` vs `NULL` distinction in JSON/SQL exports.
3. `exportTable(..., 'sql')` produces valid `CREATE TABLE` + `INSERT INTO` statements (including `X'...'` hex literals for BLOBs and unquoted bigints/numbers) that re-execute cleanly in a fresh `:memory:` SQLite DB.
4. `importData` inserts CSV/JSON into an existing table with `columnMap` inside a transaction (rolling back all rows if row 3 fails a constraint), and creates a new table when `createTable: true`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/transfer.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/transfer.ts`**

Implement RFC 4180 streaming/state-machine `parseCsv`, `formatCsv`, `exportTable`, `exportQueryResult`, and transactional `importData`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/transfer.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/transfer.ts tests/transfer.test.ts
git commit -m "feat: add RFC 4180 CSV, JSON, and SQL import/export engine"
```

---

### Task 8: HTTP Server, Security Guards, and REST Router (`src/server/http.ts`)

**Files:**
- Create: `src/server/http.ts`
- Test: `tests/http-api.test.ts`

**Interfaces:**
- Consumes: `src/server/db-registry.ts`, `src/server/introspect.ts`, `src/server/crud.ts`, `src/server/ddl.ts`, `src/server/transfer.ts`.
- Produces:
  - `createStudioServer(opts: { manager: DatabaseManager; clientDir: string; boundHost: string; boundPort: number }): http.Server`

- [ ] **Step 1: Write failing tests in `tests/http-api.test.ts`**

Test against a live ephemeral port (`port: 0`) `createStudioServer`:
1. `GET /` serves `index.html` from a temp `clientDir` and blocks `/../../../etc/passwd` traversal with `403`/`404`.
2. CSRF guard rejects `/api/meta` when `Origin: http://evil.example` (`403`) or mismatched `Host` (`403`), and allows matching `Host`/`Origin` (`127.0.0.1:<port>` or `localhost:<port>`).
3. `--readonly` server allows `GET /api/schema`, `GET /api/tables/:name/rows`, `POST /api/query` (`SELECT`), and rejects `POST/PATCH/DELETE /api/tables/:name/rows`, `/api/schema/*`, `/api/import/*`, mutating `/api/maintenance`, and `POST /api/databases/select` (`open`/`create`) with `403`.
4. Full API round-trip: `GET /api/meta`, `POST /api/schema/tables`, `POST /api/tables/:name/rows`, `GET /api/tables/:name/rows`, `PATCH /api/tables/:name/rows`, `DELETE /api/tables/:name/rows`, `POST /api/query`, `GET /api/export/:name?format=csv`, `GET /api/info`.
5. Oversized request body (> 25 MB default cap) returns `413`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/http-api.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/http.ts`**

Use `node:http` and `URL` routing. Enforce `Host` and `Origin` checks on all `/api/*` routes, enforce `--readonly` before mutating handlers, handle JSON body parsing with size limits, serve static files from `clientDir` with MIME map (`.html`, `.js`, `.css`, `.svg`, `.json`), and map `HttpError` & SQLite errors to clean JSON `{ error, code }`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/http-api.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/http.ts tests/http-api.test.ts
git commit -m "feat: add pure node:http studio server, REST API, and CSRF/readonly guards"
```

---

### Task 9: CLI Entry Point, Port Binding, and Browser Launcher (`src/cli/args.ts`, `src/cli/index.ts`)

**Files:**
- Create: `src/cli/args.ts`
- Create: `src/cli/index.ts`
- Test: `tests/cli.test.ts`

**Interfaces:**
- Consumes: `src/server/db-registry.ts`, `src/server/http.ts`.
- Produces:
  - `parseCliArgs(argv: string[]): CliOptions`
  - `checkNodeVersion(versionStr: string): { ok: boolean; message?: string }`
  - `startStudio(argv?: string[]): Promise<{ url: string; close: () => Promise<void> }>`
  - Executable bin `#!/usr/bin/env node` in `src/cli/index.ts` (must check Node `>=22.13.0` *before* dynamically importing `db-registry.js` / `node:sqlite`).

- [ ] **Step 1: Write failing tests in `tests/cli.test.ts`**

Test:
1. `parseCliArgs(['./app.db', '--port', '4000', '--readonly', '--no-open'])` and repeatable `--db a.db --db b.db`, `--host 0.0.0.0`, `--create`, `--help`, `--version`.
2. `parseCliArgs(['--port', 'abc'])` throws validation error.
3. `checkNodeVersion('22.12.0')` returns `{ ok: false, ... }` while `checkNodeVersion('22.13.0')` and `'24.22.2'` return `{ ok: true }`.
4. Port auto-increment: occupies port `P`, calls `startStudio(['--no-open'])` with default-port fallback starting at `P`, verifies server binds to `P + 1`; with explicit `--port P`, fails with clear error.
5. `SIGINT` / `close()` shuts down server and closes DB handles cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/cli.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/cli/args.ts` and `src/cli/index.ts`**

Use `node:util` `parseArgs` in `src/cli/args.ts`. In `src/cli/index.ts`, guard `checkNodeVersion(process.versions.node)` at top level *before* dynamic `import('../server/db-registry.js')` and `import('../server/http.js')` so Node < 22.13 never crashes on `ERR_UNKNOWN_BUILTIN_MODULE`. Open browser via `xdg-open` (Linux), `open` (macOS), or `cmd /c start` (Windows) unless `--no-open` or headless CI.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/cli.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/cli/args.ts src/cli/index.ts tests/cli.test.ts
git commit -m "feat: add CLI parser, Node version guard, port auto-fallback, and launcher"
```

---

### Task 10: Client Foundation, Utilities, App Shell, and Data Browser (`src/client/*`)

**Files:**
- Create: `src/client/index.html`
- Create: `src/client/app.css`
- Create: `src/client/main.ts`
- Create: `src/client/lib/api.ts`
- Create: `src/client/lib/sql-highlight.ts`
- Create: `src/client/lib/csv.ts`
- Create: `src/client/lib/state.svelte.ts`
- Create: `src/client/components/Icon.svelte`
- Create: `src/client/components/TopBar.svelte`
- Create: `src/client/components/Sidebar.svelte`
- Create: `src/client/components/DataView.svelte`
- Create: `src/client/App.svelte`
- Test: `tests/client-utils.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts` and REST API `/api/*`.
- Produces: Pure client utilities (`tokenizeSql`, `parseCsvPreview`, `formatFilterSummary`) tested via `node:test`, plus working Svelte 5 shell (`TopBar`, `Sidebar`, `DataView`) with inline editing, filters, sorting, pagination, BLOB/JSON/NULL handling, FK jump/popover, Add Row, and bulk delete.

- [ ] **Step 1: Write failing tests in `tests/client-utils.test.ts`**

Test:
1. `tokenizeSql("SELECT 'hi' -- note\nFROM users WHERE id = 1")` emits token spans preserving exact source characters (keywords, strings, comments, numbers, identifiers) for the syntax-highlight overlay.
2. `parseCsvPreview` extracts headers and preview rows cleanly from pasted/uploaded CSV text.
3. `formatFilterSummary` and cell display/edit parsers convert `"NULL"` toggle vs `""` string vs `bigint` string accurately.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/client-utils.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement client utilities, CSS theme, API client, and shell + DataView components**

- `app.css`: Tailwind CSS v4 (`@import "tailwindcss";`) + light/dark CSS custom properties (`--bg`, `--surface`, `--border`, `--text`, `--muted`, `--accent`).
- `Icon.svelte`: Minimal `<svg viewBox="0 0 16 16">` paths for table, view, key, link, sql, plus, trash, refresh, download, upload, sun/moon, database, lock, warning, search.
- `TopBar.svelte`: Brand, DB switcher dropdown + Open/Create DB trigger, `RW` / `READ-ONLY` badge, Info tab shortcut, Theme toggle (`localStorage`).
- `Sidebar.svelte`: Filter input, Tables list with row counts + `+`, Views list + `+`, expandable column tree (PK/FK/type badges).
- `DataView.svelte`: Filter chip builder + quick search, pagination (`page`/`pageSize`), `+ Add Row` modal/drawer, bulk select + Delete, Export dropdown, sticky grid with inline cell editing (Enter/double-click/Escape), JSON/text popover, BLOB hex preview + download/upload, clickable FK badge to jump to parent row.

- [ ] **Step 4: Run utility tests and `vite build` to verify**

Run: `npx tsx --test tests/client-utils.test.ts && npm run build:client`
Expected: Tests PASS, `vite build` compiles cleanly, and bundle size stays well below 65 KB gzipped.

- [ ] **Step 5: Commit**

```bash
git add src/client/ tests/client-utils.test.ts
git commit -m "feat: add client utilities, theme shell, sidebar, and data browser"
```

---

### Task 11: Structure Editor, SQL Console, Import/Export & Info, Bundle Check, and E2E Smoke Test

**Files:**
- Create: `src/client/components/StructureView.svelte`
- Create: `src/client/components/SqlView.svelte`
- Create: `src/client/components/TransferInfoView.svelte`
- Create: `src/client/components/Modals.svelte`
- Modify: `src/client/App.svelte`
- Test: `tests/e2e.test.ts`

**Interfaces:**
- Consumes: `src/client/lib/api.ts`, `src/client/lib/sql-highlight.ts`, `src/client/lib/csv.ts`, `src/client/lib/state.svelte.ts`, `dist/cli/index.js`.
- Produces: Complete Studio SPA within the 65 KB gzipped hard ceiling and full compiled `dist/` package verified end-to-end.

- [ ] **Step 1: Write failing E2E smoke test in `tests/e2e.test.ts`**

Test:
1. Spawns built `node dist/cli/index.js <temp.db> --port <ephemeral> --no-open` as a child process against a temp SQLite DB seeded with tables & rows.
2. Fetches `GET /` (verifying `200`, HTML containing mounted script/styles) and `GET /api/meta`, `GET /api/schema`, `POST /api/tables/:name/rows`, `PATCH /api/schema/tables/:name` (safe rebuild), `POST /api/query`, `GET /api/export/:name?format=csv`.
3. Sends `SIGTERM` and verifies clean exit code `0`.

- [ ] **Step 2: Run E2E test to verify it fails (before full build & remaining UI)**

Run: `npx tsx --test tests/e2e.test.ts`
Expected: FAIL (`dist/cli/index.js` or views missing).

- [ ] **Step 3: Implement `StructureView.svelte`, `SqlView.svelte`, `TransferInfoView.svelte`, `Modals.svelte`, and wire into `App.svelte`**

- `StructureView.svelte`: Columns grid with Add / Edit / Drop column + live SQL Preview modal (via `?preview=true`), Indexes panel (create/drop), Foreign Keys panel, Raw DDL viewer.
- `SqlView.svelte`: Multi-tab SQL console persisted in `localStorage`, lightweight layered syntax-highlighted `<textarea>` + `<pre>` editor, schema table/column autocomplete popover, `Ctrl/Cmd+Enter` run (or run selection), execution summary, result table with CSV/JSON export, searchable query history drawer.
- `TransferInfoView.svelte`: Guided CSV/JSON importer (file upload, preview, column mapping, existing vs new table), CSV/JSON/SQL export buttons, DB Info (`PRAGMA` stats, WAL/file sizes) & maintenance buttons (`VACUUM`, `ANALYZE`, `integrity_check`, `WAL` toggle).
- `Modals.svelte`: Create Table builder, Create View modal, Open/Create DB modal (including welcome state when 0 DBs exist), Destructive Action confirmation modal with SQL preview.

- [ ] **Step 4: Full build, bundle size verification, and full test suite**

Run:
```bash
npm run build
npx tsx --test tests/*.test.ts
```
Expected: `npm run build` succeeds with `scripts/check-bundle.mjs` passing (< 65 KB gzipped JS+CSS), and all unit, integration, and E2E tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/client/ tests/e2e.test.ts
git commit -m "feat: add structure editor, SQL console, import/export, and E2E verification"
```
