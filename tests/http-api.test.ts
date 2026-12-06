import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DatabaseManager } from '../src/server/db-registry.js';
import { createStudioServer } from '../src/server/http.js';

function createTempDir(prefix = 'sqlite-studio-http-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedTestDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      dept_id INTEGER REFERENCES departments(id),
      avatar BLOB
    );
    INSERT INTO departments (name) VALUES ('Engineering'), ('Design');
    INSERT INTO users (name, email, dept_id, avatar)
      VALUES ('Alice', 'alice@example.com', 1, X'89504E470D0A1A0A');
  `);
  db.close();
}

async function startTestServer(opts: {
  cwd: string;
  dbPaths: string[];
  clientDir: string;
  readonly?: boolean;
  host?: string;
  port?: number;
}): Promise<{
  server: http.Server;
  manager: DatabaseManager;
  port: number;
  baseUrl: string;
}> {
  const host = opts.host ?? '127.0.0.1';
  const manager = new DatabaseManager({
    cwd: opts.cwd,
    initialPaths: opts.dbPaths,
    readonly: opts.readonly ?? false,
    create: false,
    host,
  });
  manager.init();

  const server = createStudioServer({
    manager,
    clientDir: opts.clientDir,
    boundHost: host,
    boundPort: opts.port ?? 0,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    server,
    manager,
    port: addr.port,
    baseUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}`,
  };
}

async function closeTestServer(server: http.Server, manager: DatabaseManager): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  manager.closeAll();
}

function rawHttpRequest(opts: {
  host: string;
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: opts.host,
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe('createStudioServer HTTP API & Security Guards', () => {
  let tmpRoot: string;
  let clientDir: string;
  let dbPath: string;
  let secondDbPath: string;

  beforeEach(() => {
    tmpRoot = createTempDir();
    clientDir = path.join(tmpRoot, 'client');
    fs.mkdirSync(path.join(clientDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<!doctype html><html><body>Studio</body></html>');
    fs.writeFileSync(path.join(clientDir, 'assets', 'app.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(clientDir, 'assets', 'style.css'), 'body { color: #000; }');
    fs.writeFileSync(path.join(clientDir, 'icon.svg'), '<svg></svg>');
    fs.writeFileSync(path.join(clientDir, 'manifest.json'), '{"name":"studio"}');

    dbPath = path.join(tmpRoot, 'main.db');
    secondDbPath = path.join(tmpRoot, 'other.db');
    seedTestDb(dbPath);
    seedTestDb(secondDbPath);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('static serving & path traversal protection', () => {
    it('serves index.html on / and static assets with proper MIME types, and blocks traversal', async () => {
      const { server, manager, port, baseUrl } = await startTestServer({
        cwd: tmpRoot,
        dbPaths: [dbPath],
        clientDir,
      });
      try {
        const indexRes = await fetch(`${baseUrl}/`);
        assert.equal(indexRes.status, 200);
        assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/);
        assert.match(await indexRes.text(), /Studio/);

        const jsRes = await fetch(`${baseUrl}/assets/app.js`);
        assert.equal(jsRes.status, 200);
        assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

        const cssRes = await fetch(`${baseUrl}/assets/style.css`);
        assert.equal(cssRes.status, 200);
        assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);

        const svgRes = await fetch(`${baseUrl}/icon.svg`);
        assert.equal(svgRes.status, 200);
        assert.match(svgRes.headers.get('content-type') ?? '', /image\/svg\+xml/);

        const jsonRes = await fetch(`${baseUrl}/manifest.json`);
        assert.equal(jsonRes.status, 200);
        assert.match(jsonRes.headers.get('content-type') ?? '', /application\/json/);

        // Raw request with literal .. traversal segments
        const traversalRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/../../../etc/passwd',
        });
        assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

        const encodedTraversalRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/%2e%2e/%2e%2e/etc/passwd',
        });
        assert.ok(encodedTraversalRes.status === 403 || encodedTraversalRes.status === 404);

        const missingApiRes = await fetch(`${baseUrl}/api/does-not-exist`);
        assert.equal(missingApiRes.status, 404);
      } finally {
        await closeTestServer(server, manager);
      }
    });
  });

  describe('Host / Origin CSRF guards', () => {
    it('rejects evil Origin and mismatched Host with 403, and allows loopback equivalents on matching port', async () => {
      const { server, manager, port, baseUrl } = await startTestServer({
        cwd: tmpRoot,
        dbPaths: [dbPath],
        clientDir,
        host: '127.0.0.1',
      });
      try {
        const evilOriginRes = await fetch(`${baseUrl}/api/meta`, {
          headers: { Origin: 'http://evil.example' },
        });
        assert.equal(evilOriginRes.status, 403);

        const evilPortOriginRes = await fetch(`${baseUrl}/api/meta`, {
          headers: { Origin: `http://127.0.0.1:${port + 1}` },
        });
        assert.equal(evilPortOriginRes.status, 403);

        const mismatchedHostRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: { Host: `evil.example:${port}` },
        });
        assert.equal(mismatchedHostRes.status, 403);

        const wrongHostPortRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: { Host: `127.0.0.1:${port + 1}` },
        });
        assert.equal(wrongHostPortRes.status, 403);

        const matchingIpRes = await fetch(`${baseUrl}/api/meta`, {
          headers: { Origin: `http://127.0.0.1:${port}` },
        });
        assert.equal(matchingIpRes.status, 200);

        const matchingLocalhostRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: {
            Host: `localhost:${port}`,
            Origin: `http://localhost:${port}`,
          },
        });
        assert.equal(matchingLocalhostRes.status, 200);
      } finally {
        await closeTestServer(server, manager);
      }
    });

    it('enforces port matching when boundHost is 0.0.0.0', async () => {
      const { server, manager, port } = await startTestServer({
        cwd: tmpRoot,
        dbPaths: [dbPath],
        clientDir,
        host: '0.0.0.0',
      });
      try {
        const okRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: `http://127.0.0.1:${port}`,
          },
        });
        assert.equal(okRes.status, 200);

        const badPortRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: {
            Host: `127.0.0.1:${port + 1}`,
          },
        });
        assert.equal(badPortRes.status, 403);

        const evilOriginOnWildcardRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: `http://evil.example:${port}`,
          },
        });
        assert.equal(evilOriginOnWildcardRes.status, 403);

        const nullOriginRes = await rawHttpRequest({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/meta',
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: 'null',
          },
        });
        assert.equal(nullOriginRes.status, 403);
      } finally {
        await closeTestServer(server, manager);
      }
    });
  });

  describe('--readonly guard', () => {
    it('allows read operations and read-only SQL, and rejects mutations with 403', async () => {
      const { server, manager, baseUrl } = await startTestServer({
        cwd: tmpRoot,
        dbPaths: [dbPath, secondDbPath],
        clientDir,
        readonly: true,
      });
      try {
        assert.equal((await fetch(`${baseUrl}/api/schema`)).status, 200);
        assert.equal((await fetch(`${baseUrl}/api/tables/users/rows`)).status, 200);
        assert.equal((await fetch(`${baseUrl}/api/info`)).status, 200);

        const selectQueryRes = await fetch(`${baseUrl}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT id, name FROM users' }),
        });
        assert.equal(selectQueryRes.status, 200);

        const writeQueryRes = await fetch(`${baseUrl}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: "INSERT INTO users (name) VALUES ('Evil')" }),
        });
        assert.equal(writeQueryRes.status, 400);

        const attachRes = await fetch(`${baseUrl}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: `ATTACH DATABASE '${secondDbPath.replace(/'/g, "''")}' AS ext;` }),
        });
        assert.equal(attachRes.status, 403);
        const attachJson = (await attachRes.json()) as { code: string };
        assert.equal(attachJson.code, 'READONLY_MODE');

        const explainAttachRes = await fetch(`${baseUrl}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: "EXPLAIN ATTACH DATABASE ':memory:' AS ext;" }),
        });
        assert.equal(explainAttachRes.status, 403);

        const exportQueryRes = await fetch(`${baseUrl}/api/export/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            columns: ['id', 'name'],
            rows: [{ id: 1, name: 'Alice' }],
            format: 'csv',
          }),
        });
        assert.equal(exportQueryRes.status, 200);

        const integrityRes = await fetch(`${baseUrl}/api/maintenance`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'integrity_check' }),
        });
        assert.equal(integrityRes.status, 200);

        // Mutating endpoints must return 403
        const insertRes = await fetch(`${baseUrl}/api/tables/users/rows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ values: { name: 'Bob' } }),
        });
        assert.equal(insertRes.status, 403);

        const updateRes = await fetch(`${baseUrl}/api/tables/users/rows`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowKey: { rowid: 1 }, changes: { name: 'Bob' } }),
        });
        assert.equal(updateRes.status, 403);

        const deleteRes = await fetch(`${baseUrl}/api/tables/users/rows`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowKeys: [{ rowid: 1 }] }),
        });
        assert.equal(deleteRes.status, 403);

        const createTableRes = await fetch(`${baseUrl}/api/schema/tables`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 't2', columns: [{ name: 'id', type: 'INTEGER', pk: true }] }),
        });
        assert.equal(createTableRes.status, 403);

        const alterTableRes = await fetch(`${baseUrl}/api/schema/tables/users`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'renameTable', newName: 'users2' }),
        });
        assert.equal(alterTableRes.status, 403);

        const dropTableRes = await fetch(`${baseUrl}/api/schema/tables/users`, {
          method: 'DELETE',
        });
        assert.equal(dropTableRes.status, 403);

        const createIndexRes = await fetch(`${baseUrl}/api/schema/indexes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'idx_users_name', table: 'users', columns: ['name'] }),
        });
        assert.equal(createIndexRes.status, 403);

        const dropIndexRes = await fetch(`${baseUrl}/api/schema/indexes/idx_users_name`, {
          method: 'DELETE',
        });
        assert.equal(dropIndexRes.status, 403);

        const createViewRes = await fetch(`${baseUrl}/api/schema/views`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'v_users', selectSql: 'SELECT * FROM users' }),
        });
        assert.equal(createViewRes.status, 403);

        const dropViewRes = await fetch(`${baseUrl}/api/schema/views/v_users`, {
          method: 'DELETE',
        });
        assert.equal(dropViewRes.status, 403);

        const importRes = await fetch(`${baseUrl}/api/import/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ format: 'csv', content: 'name\nBob' }),
        });
        assert.equal(importRes.status, 403);

        const vacuumRes = await fetch(`${baseUrl}/api/maintenance`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'vacuum' }),
        });
        assert.equal(vacuumRes.status, 403);

        const openUnregRes = await fetch(`${baseUrl}/api/databases/select`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'open', path: path.join(tmpRoot, 'unregistered.db') }),
        });
        assert.equal(openUnregRes.status, 403);

        const createDbRes = await fetch(`${baseUrl}/api/databases/select`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'create', path: path.join(tmpRoot, 'new.db') }),
        });
        assert.equal(createDbRes.status, 403);

        // Switching between registered DBs IS allowed
        const switchRes = await fetch(`${baseUrl}/api/databases/select`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'switch', path: secondDbPath }),
        });
        assert.equal(switchRes.status, 200);
      } finally {
        await closeTestServer(server, manager);
      }
    });
  });

  describe('full API round-trip & edge cases', () => {
    it('handles full CRUD, DDL, SQL query, blob, fk-lookup, import/export, info, maintenance', async () => {
      const { server, manager, baseUrl } = await startTestServer({
        cwd: tmpRoot,
        dbPaths: [dbPath],
        clientDir,
      });
      try {
        // GET /api/meta
        const metaRes = await fetch(`${baseUrl}/api/meta`);
        assert.equal(metaRes.status, 200);
        const meta = (await metaRes.json()) as { activePath: string; readonly: boolean };
        assert.equal(meta.activePath, dbPath);
        assert.equal(meta.readonly, false);

        // GET /api/schema
        const schemaRes = await fetch(`${baseUrl}/api/schema`);
        assert.equal(schemaRes.status, 200);
        const schemaJson = (await schemaRes.json()) as { tables: Array<{ name: string }> };
        assert.ok(schemaJson.tables.some((t) => t.name === 'users'));

        // SQLite error maps to 400
        const badSqlRes = await fetch(`${baseUrl}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT * FROM table_does_not_exist' }),
        });
        assert.equal(badSqlRes.status, 400);
        const badSqlJson = (await badSqlRes.json()) as { code: string };
        assert.equal(badSqlJson.code, 'SQLITE_ERROR');

        // Malformed nested DDL payloads return 400 INVALID_DDL (never 500)
        const malformedCreateRes = await fetch(`${baseUrl}/api/schema/tables`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'malformed_tbl', columns: [null] }),
        });
        assert.equal(malformedCreateRes.status, 400);
        assert.equal(((await malformedCreateRes.json()) as { code: string }).code, 'INVALID_DDL');

        const malformedAddColRes = await fetch(`${baseUrl}/api/schema/tables/users`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'addColumn', column: null }),
        });
        assert.equal(malformedAddColRes.status, 400);
        assert.equal(((await malformedAddColRes.json()) as { code: string }).code, 'INVALID_DDL');

        const malformedAlterColRes = await fetch(`${baseUrl}/api/schema/tables/users`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'alterColumn',
            originalName: 'name',
            column: { name: 'name', type: 'TEXT', references: { table: 'users', column: 123 } },
          }),
        });
        assert.equal(malformedAlterColRes.status, 400);
        assert.equal(((await malformedAlterColRes.json()) as { code: string }).code, 'INVALID_DDL');

        // POST /api/schema/tables (preview + create)
        const previewRes = await fetch(`${baseUrl}/api/schema/tables?preview=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'notes',
            columns: [
              { name: 'id', type: 'INTEGER', pk: true, autoincrement: true },
              { name: 'body', type: 'TEXT', notnull: true },
            ],
            strict: true,
          }),
        });
        assert.equal(previewRes.status, 200);
        const previewJson = (await previewRes.json()) as { sql: string; executed: boolean };
        assert.equal(previewJson.executed, false);
        assert.match(previewJson.sql, /CREATE TABLE "notes"/);

        const createTableRes = await fetch(`${baseUrl}/api/schema/tables`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'notes',
            columns: [
              { name: 'id', type: 'INTEGER', pk: true, autoincrement: true },
              { name: 'body', type: 'TEXT', notnull: true },
            ],
            strict: true,
          }),
        });
        assert.equal(createTableRes.status, 200);
        const createTableJson = (await createTableRes.json()) as { executed: boolean };
        assert.equal(createTableJson.executed, true);

        // POST /api/tables/:name/rows
        const insertRes = await fetch(`${baseUrl}/api/tables/notes/rows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ values: { body: 'hello world' } }),
        });
        assert.equal(insertRes.status, 200);
        const { rowKey } = (await insertRes.json()) as { rowKey: Record<string, unknown> };
        assert.equal(rowKey.rowid, 1);

        // GET /api/tables/:name/rows
        const rowsRes = await fetch(`${baseUrl}/api/tables/notes/rows?page=1&pageSize=10&sortBy=id&sortDir=desc`);
        assert.equal(rowsRes.status, 200);
        const rowsPage = (await rowsRes.json()) as {
          total: number;
          rows: Array<{ __rowKey: Record<string, unknown>; cells: Record<string, unknown> }>;
        };
        assert.equal(rowsPage.total, 1);
        assert.equal(rowsPage.rows[0].cells.body, 'hello world');

        // PATCH /api/tables/:name/rows
        const patchRes = await fetch(`${baseUrl}/api/tables/notes/rows`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowKey, changes: { body: 'updated world' } }),
        });
        assert.equal(patchRes.status, 200);

        // DELETE /api/tables/:name/rows
        const delRes = await fetch(`${baseUrl}/api/tables/notes/rows`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowKeys: [rowKey] }),
        });
        assert.equal(delRes.status, 200);
        assert.deepEqual(await delRes.json(), { deleted: 1 });

        // GET /api/tables/:name/blob
        const blobKey = encodeURIComponent(JSON.stringify({ rowid: 1 }));
        const blobRes = await fetch(`${baseUrl}/api/tables/users/blob?column=avatar&rowKey=${blobKey}`);
        assert.equal(blobRes.status, 200);
        assert.equal(blobRes.headers.get('content-type'), 'application/octet-stream');
        const blobBuf = Buffer.from(await blobRes.arrayBuffer());
        assert.deepEqual(blobBuf, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

        // GET /api/tables/:name/fk-lookup
        const fkRes = await fetch(`${baseUrl}/api/tables/users/fk-lookup?column=dept_id&q=Eng`);
        assert.equal(fkRes.status, 200);
        const fkJson = (await fkRes.json()) as { items: Array<{ value: number; label: string }> };
        assert.equal(fkJson.items.length, 1);
        assert.equal(fkJson.items[0].value, 1);

        // POST /api/query
        const queryRes = await fetch(`${baseUrl}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT name FROM users ORDER BY id', wrapInTransaction: true }),
        });
        assert.equal(queryRes.status, 200);
        const queryJson = (await queryRes.json()) as {
          results: Array<{ columns: string[]; rows: Array<Record<string, unknown>> }>;
        };
        assert.equal(queryJson.results[0].rows[0].name, 'Alice');

        // GET /api/export/:name?format=csv
        const exportRes = await fetch(`${baseUrl}/api/export/users?format=csv`);
        assert.equal(exportRes.status, 200);
        assert.match(exportRes.headers.get('content-type') ?? '', /text\/csv/);
        assert.match(exportRes.headers.get('content-disposition') ?? '', /attachment; filename="users\.csv"/);
        const csvText = await exportRes.text();
        assert.match(csvText, /Alice/);

        // POST /api/import/:name
        const importRes = await fetch(`${baseUrl}/api/import/notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ format: 'csv', content: 'body\nImported note' }),
        });
        assert.equal(importRes.status, 200);
        assert.deepEqual(await importRes.json(), { inserted: 1, table: 'notes' });

        // POST /api/schema/indexes & DELETE /api/schema/indexes/:name
        const idxRes = await fetch(`${baseUrl}/api/schema/indexes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'idx_notes_body', table: 'notes', columns: ['body'] }),
        });
        assert.equal(idxRes.status, 200);
        assert.equal((await fetch(`${baseUrl}/api/schema/indexes/idx_notes_body`, { method: 'DELETE' })).status, 200);

        // POST /api/schema/views & DELETE /api/schema/views/:name
        const viewRes = await fetch(`${baseUrl}/api/schema/views`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'v_notes', selectSql: 'SELECT * FROM notes' }),
        });
        assert.equal(viewRes.status, 200);
        assert.equal((await fetch(`${baseUrl}/api/schema/views/v_notes`, { method: 'DELETE' })).status, 200);

        // PATCH /api/schema/tables/:name & DELETE /api/schema/tables/:name
        const patchTableRes = await fetch(`${baseUrl}/api/schema/tables/notes`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'renameTable', newName: 'notes_renamed' }),
        });
        assert.equal(patchTableRes.status, 200);
        assert.equal((await fetch(`${baseUrl}/api/schema/tables/notes_renamed`, { method: 'DELETE' })).status, 200);

        // GET /api/info
        const infoRes = await fetch(`${baseUrl}/api/info`);
        assert.equal(infoRes.status, 200);
        const info = (await infoRes.json()) as { path: string; pageSize: number };
        assert.equal(info.path, dbPath);
        assert.ok(info.pageSize > 0);

        // POST /api/maintenance
        const maintRes = await fetch(`${baseUrl}/api/maintenance`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'analyze' }),
        });
        assert.equal(maintRes.status, 200);
        assert.deepEqual(await maintRes.json(), { ok: true, detail: 'ANALYZE completed' });
      } finally {
        await closeTestServer(server, manager);
      }
    });

    it('returns 400 NO_ACTIVE_DB when no database is active and maps invalid JSON / SQLite errors to 400', async () => {
      const emptyDir = createTempDir('sqlite-studio-empty-');
      try {
        const { server, manager, baseUrl } = await startTestServer({
          cwd: emptyDir,
          dbPaths: [],
          clientDir,
        });
        try {
          const metaRes = await fetch(`${baseUrl}/api/meta`);
          assert.equal(metaRes.status, 200);
          const meta = (await metaRes.json()) as { activePath: string | null };
          assert.equal(meta.activePath, null);

          const schemaRes = await fetch(`${baseUrl}/api/schema`);
          assert.equal(schemaRes.status, 400);
          const errBody = (await schemaRes.json()) as { code: string };
          assert.equal(errBody.code, 'NO_ACTIVE_DB');

          const badJsonRes = await fetch(`${baseUrl}/api/databases/select`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{not-valid-json',
          });
          assert.equal(badJsonRes.status, 400);
        } finally {
          await closeTestServer(server, manager);
        }
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });
  });

  describe('body size limit (25 MB)', () => {
    it('returns 413 Payload Too Large when request body exceeds 25 MB', async () => {
      const { server, manager, port } = await startTestServer({
        cwd: tmpRoot,
        dbPaths: [dbPath],
        clientDir,
      });
      try {
        const oversizedBytes = 25 * 1024 * 1024 + 1024;
        const chunk = Buffer.alloc(64 * 1024, 'a');

        const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              method: 'POST',
              path: '/api/query',
              headers: {
                Host: `127.0.0.1:${port}`,
                'Content-Type': 'application/json',
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8'),
                });
              });
            },
          );
          req.on('error', (err) => {
            // If server closes socket after sending 413 while client is still writing, ignore EPIPE if response already arrived
            if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
              reject(err);
            }
          });

          let sent = 0;
          function writeMore(): void {
            while (sent < oversizedBytes) {
              const ok = req.write(chunk);
              sent += chunk.length;
              if (!ok) {
                req.once('drain', writeMore);
                return;
              }
            }
            req.end();
          }
          writeMore();
        });

        assert.equal(res.status, 413);
        const parsed = JSON.parse(res.body) as { code: string };
        assert.equal(parsed.code, 'PAYLOAD_TOO_LARGE');
      } finally {
        await closeTestServer(server, manager);
      }
    });
  });
});
