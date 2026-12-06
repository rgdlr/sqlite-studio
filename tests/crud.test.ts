import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  queryRows,
  insertRow,
  updateRow,
  deleteRows,
  readBlobCell,
  lookupFkRows,
  executeSql,
} from '../src/server/crud.js';
import { ForbiddenError, HttpError } from '../src/server/db-registry.js';

function createTempDir(prefix = 'sqlite-studio-crud-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('crud', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseSync;

  beforeEach(() => {
    tmpDir = createTempDir();
    dbPath = path.join(tmpDir, 'test.sqlite');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON;');
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // ignore if already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('queryRows', () => {
    beforeEach(() => {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT,
          age INTEGER,
          tag TEXT
        );
        INSERT INTO users (name, email, age, tag) VALUES
          ('Alice', 'alice@example.com', 30, 'admin'),
          ('Bob', NULL, 25, 'member'),
          ('Charlie', 'charlie@example.com', 35, 'member'),
          ('Dave_50%', 'dave@example.com', 40, 'guest'),
          ('Eve', 'eve@test.org', NULL, 'admin'),
          ('Frank', '', 28, 'guest');

        CREATE VIEW v_user_emails AS
          SELECT id, name, email FROM users WHERE email IS NOT NULL;
      `);
    });

    it('supports pagination, clamping, and sortBy/sortDir', () => {
      const page1 = queryRows(db, 'users', {
        page: 1,
        pageSize: 2,
        sortBy: 'age',
        sortDir: 'desc',
      });

      assert.equal(page1.total, 6);
      assert.equal(page1.page, 1);
      assert.equal(page1.pageSize, 2);
      assert.equal(page1.rowIdMode, 'rowid');
      assert.deepEqual(
        page1.rows.map((r) => r.cells.name),
        ['Dave_50%', 'Charlie'],
      );
      assert.deepEqual(page1.rows[0].__rowKey, { rowid: 4 });

      const page2 = queryRows(db, 'users', {
        page: 2,
        pageSize: 2,
        sortBy: 'age',
        sortDir: 'desc',
      });
      assert.deepEqual(
        page2.rows.map((r) => r.cells.name),
        ['Alice', 'Frank'],
      );

      // Default pageSize is 50; clamping checks
      const defaults = queryRows(db, 'users', {});
      assert.equal(defaults.page, 1);
      assert.equal(defaults.pageSize, 50);

      const clampedLow = queryRows(db, 'users', { page: -3, pageSize: 0 });
      assert.equal(clampedLow.page, 1);
      assert.equal(clampedLow.pageSize, 1);
      assert.equal(clampedLow.rows.length, 1);

      const clampedHigh = queryRows(db, 'users', { page: 1, pageSize: 5000 });
      assert.equal(clampedHigh.pageSize, 500);
    });

    it('supports quick search across columns including literal % and _', () => {
      const res1 = queryRows(db, 'users', { search: 'example.com' });
      assert.equal(res1.total, 3);
      assert.deepEqual(
        res1.rows.map((r) => r.cells.name).sort(),
        ['Alice', 'Charlie', 'Dave_50%'],
      );

      const res2 = queryRows(db, 'users', { search: '50%' });
      assert.equal(res2.total, 1);
      assert.equal(res2.rows[0].cells.name, 'Dave_50%');

      const res3 = queryRows(db, 'users', { search: '28' });
      assert.equal(res3.total, 1);
      assert.equal(res3.rows[0].cells.name, 'Frank');
    });

    it('supports structured filters (=, !=, <, <=, >, >=, LIKE, NOT LIKE, IS NULL, IS NOT NULL, IN)', () => {
      const eqRes = queryRows(db, 'users', {
        filters: [{ column: 'name', op: '=', value: 'Alice' }],
      });
      assert.equal(eqRes.total, 1);
      assert.equal(eqRes.rows[0].cells.age, 30);

      const likeRes = queryRows(db, 'users', {
        filters: [{ column: 'email', op: 'LIKE', value: '%@example.com' }],
      });
      assert.equal(likeRes.total, 3);

      const notLikeRes = queryRows(db, 'users', {
        filters: [{ column: 'email', op: 'NOT LIKE', value: '%@example.com' }],
      });
      assert.equal(notLikeRes.total, 2); // eve@test.org and ''

      const isNullRes = queryRows(db, 'users', {
        filters: [{ column: 'email', op: 'IS NULL' }],
      });
      assert.equal(isNullRes.total, 1);
      assert.equal(isNullRes.rows[0].cells.name, 'Bob');

      const isNotNullRes = queryRows(db, 'users', {
        filters: [{ column: 'age', op: 'IS NOT NULL' }],
      });
      assert.equal(isNotNullRes.total, 5);

      const gtRes = queryRows(db, 'users', {
        filters: [{ column: 'age', op: '>', value: '30' }],
      });
      assert.deepEqual(
        gtRes.rows.map((r) => r.cells.name).sort(),
        ['Charlie', 'Dave_50%'],
      );

      const inArrayRes = queryRows(db, 'users', {
        filters: [{ column: 'tag', op: 'IN', value: ['admin', 'guest'] }],
        sortBy: 'id',
        sortDir: 'asc',
      });
      assert.deepEqual(
        inArrayRes.rows.map((r) => r.cells.name),
        ['Alice', 'Dave_50%', 'Eve', 'Frank'],
      );

      const inEmptyRes = queryRows(db, 'users', {
        filters: [{ column: 'tag', op: 'IN', value: [] }],
      });
      assert.equal(inEmptyRes.total, 0);
      assert.deepEqual(inEmptyRes.rows, []);

      const neqCombo = queryRows(db, 'users', {
        filters: [
          { column: 'tag', op: '!=', value: 'guest' },
          { column: 'age', op: '<=', value: '30' },
        ],
      });
      assert.deepEqual(
        neqCombo.rows.map((r) => r.cells.name).sort(),
        ['Alice', 'Bob'],
      );
    });

    it('rejects unknown sortBy or filter columns and queries views read-only', () => {
      assert.throws(
        () => queryRows(db, 'users', { sortBy: 'nonexistent' }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
      assert.throws(
        () =>
          queryRows(db, 'users', {
            filters: [{ column: 'nonexistent', op: '=', value: 'x' }],
          }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );

      const viewPage = queryRows(db, 'v_user_emails', { sortBy: 'id', sortDir: 'asc' });
      assert.equal(viewPage.rowIdMode, 'none');
      assert.equal(viewPage.total, 5);
      assert.deepEqual(viewPage.rows[0].__rowKey, {});
      assert.equal(viewPage.rows[0].cells.name, 'Alice');
    });
  });

  describe('insert, update, delete, bigint, BLOB, and rowIdMode edge cases', () => {
    it('supports insert, update, delete on standard rowid table without PK', () => {
      db.exec(`
        CREATE TABLE notes (
          title TEXT NOT NULL DEFAULT 'Untitled',
          body TEXT
        );
      `);

      // Empty string "" vs null vs omitted DEFAULT
      const ins1 = insertRow(db, 'notes', { title: '', body: null });
      const ins2 = insertRow(db, 'notes', { body: 'second' });
      assert.deepEqual(ins1.rowKey, { rowid: 1 });
      assert.deepEqual(ins2.rowKey, { rowid: 2 });

      const page = queryRows(db, 'notes', { sortBy: 'title', sortDir: 'asc' });
      assert.equal(page.rowIdMode, 'rowid');
      assert.equal(page.rows[0].cells.title, '');
      assert.equal(page.rows[0].cells.body, null);
      assert.equal(page.rows[1].cells.title, 'Untitled');
      assert.equal(page.rows[1].cells.body, 'second');

      updateRow(db, 'notes', ins1.rowKey, { title: 'Updated', body: '' });
      const afterUpdate = queryRows(db, 'notes', {
        filters: [{ column: 'title', op: '=', value: 'Updated' }],
      });
      assert.equal(afterUpdate.total, 1);
      assert.equal(afterUpdate.rows[0].cells.body, '');

      const del = deleteRows(db, 'notes', [ins1.rowKey, ins2.rowKey]);
      assert.equal(del.deleted, 2);
      assert.equal(queryRows(db, 'notes', {}).total, 0);
    });

    it('supports WITHOUT ROWID table with composite primary key', () => {
      db.exec(`
        CREATE TABLE memberships (
          org_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          role TEXT NOT NULL,
          PRIMARY KEY (org_id, user_id)
        ) WITHOUT ROWID;
      `);

      const k1 = insertRow(db, 'memberships', { org_id: 10, user_id: 1, role: 'owner' });
      const k2 = insertRow(db, 'memberships', { org_id: 10, user_id: 2, role: 'member' });
      assert.deepEqual(k1.rowKey, { org_id: 10, user_id: 1 });
      assert.deepEqual(k2.rowKey, { org_id: 10, user_id: 2 });

      const page = queryRows(db, 'memberships', {});
      assert.equal(page.rowIdMode, 'pk');
      assert.equal(page.total, 2);
      assert.deepEqual(page.rows[0].__rowKey, { org_id: 10, user_id: 1 });

      updateRow(db, 'memberships', k2.rowKey, { role: 'admin' });
      const updated = queryRows(db, 'memberships', {
        filters: [{ column: 'user_id', op: '=', value: '2' }],
      });
      assert.equal(updated.rows[0].cells.role, 'admin');

      const del = deleteRows(db, 'memberships', [k1.rowKey]);
      assert.equal(del.deleted, 1);
      assert.equal(queryRows(db, 'memberships', {}).total, 1);
    });

    it('preserves 64-bit bigint IDs beyond MAX_SAFE_INTEGER across CRUD', () => {
      db.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY,
          label TEXT NOT NULL
        );
      `);
      const bigId = 9007199254740993n;
      const inserted = insertRow(db, 'events', { id: bigId, label: 'big' });
      assert.deepEqual(inserted.rowKey, {
        rowid: { __type: 'bigint', value: '9007199254740993' },
      });

      const page = queryRows(db, 'events', {});
      assert.equal(page.total, 1);
      assert.deepEqual(page.rows[0].cells.id, {
        __type: 'bigint',
        value: '9007199254740993',
      });
      assert.deepEqual(page.rows[0].__rowKey, {
        rowid: { __type: 'bigint', value: '9007199254740993' },
      });

      updateRow(db, 'events', inserted.rowKey, { label: 'bigger' });
      const afterUpdate = queryRows(db, 'events', {});
      assert.equal(afterUpdate.rows[0].cells.label, 'bigger');

      const del = deleteRows(db, 'events', [inserted.rowKey]);
      assert.equal(del.deleted, 1);
    });

    it('round-trips Uint8Array BLOBs and reads raw bytes via readBlobCell', () => {
      db.exec(`
        CREATE TABLE files (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          data BLOB
        );
      `);
      const payload = new Uint8Array([0x00, 0x01, 0xfe, 0xff, 0x42]);
      const inserted = insertRow(db, 'files', { name: 'bin.dat', data: payload });

      const page = queryRows(db, 'files', {});
      assert.equal(page.total, 1);
      const cell = page.rows[0].cells.data;
      assert.ok(cell && typeof cell === 'object' && '__type' in cell && cell.__type === 'blob');
      assert.equal(cell.byteLength, 5);
      assert.equal(cell.hexPreview, '0001feff42');

      const fetched = readBlobCell(db, 'files', 'data', inserted.rowKey);
      assert.ok(fetched instanceof Uint8Array);
      assert.deepEqual(Array.from(fetched), [0x00, 0x01, 0xfe, 0xff, 0x42]);

      const updatedBytes = new Uint8Array([0xaa, 0xbb]);
      updateRow(db, 'files', inserted.rowKey, {
        data: { __type: 'blob', base64: Buffer.from(updatedBytes).toString('base64') },
      });
      const fetchedAfter = readBlobCell(db, 'files', 'data', inserted.rowKey);
      assert.deepEqual(Array.from(fetchedAfter), [0xaa, 0xbb]);
    });

    it('handles rowid column shadowing, rejects writes to generated columns, and rejects update/delete when rowIdMode is none', () => {
      // Shadowing `rowid` user column falls back to `_rowid_`
      db.exec(`
        CREATE TABLE shadow_rowid (rowid TEXT, val INTEGER);
      `);
      const sIns = insertRow(db, 'shadow_rowid', { rowid: 'custom-str', val: 1 });
      assert.deepEqual(sIns.rowKey, { rowid: 1 });
      const sPage = queryRows(db, 'shadow_rowid', {});
      assert.equal(sPage.rowIdMode, 'rowid');
      assert.equal(sPage.rows[0].cells.rowid, 'custom-str');
      updateRow(db, 'shadow_rowid', sIns.rowKey, { val: 2 });
      assert.equal(queryRows(db, 'shadow_rowid', {}).rows[0].cells.val, 2);

      // Generated columns excluded/rejected in insert/update
      db.exec(`
        CREATE TABLE calc (
          id INTEGER PRIMARY KEY,
          price REAL NOT NULL,
          qty INTEGER NOT NULL,
          total REAL GENERATED ALWAYS AS (price * qty) VIRTUAL
        );
      `);
      assert.throws(
        () => insertRow(db, 'calc', { price: 5, qty: 2, total: 99 }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
      const calcIns = insertRow(db, 'calc', { price: 5, qty: 2 });
      assert.throws(
        () => updateRow(db, 'calc', calcIns.rowKey, { total: 99 }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );

      // All three rowid aliases shadowed and no PK -> rowIdMode 'none'
      db.exec(`
        CREATE TABLE no_key (rowid TEXT, _rowid_ TEXT, oid TEXT, x INTEGER);
        INSERT INTO no_key VALUES ('a', 'b', 'c', 10);
      `);
      const noKeyPage = queryRows(db, 'no_key', {});
      assert.equal(noKeyPage.rowIdMode, 'none');
      assert.throws(
        () => updateRow(db, 'no_key', { rowid: 1 }, { x: 20 }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
      assert.throws(
        () => deleteRows(db, 'no_key', [{ rowid: 1 }]),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
    });
  });

  describe('lookupFkRows', () => {
    beforeEach(() => {
      db.exec(`
        CREATE TABLE departments (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          code TEXT
        );
        CREATE TABLE employees (
          id INTEGER PRIMARY KEY,
          dept_id INTEGER REFERENCES departments(id),
          full_name TEXT NOT NULL
        );
        INSERT INTO departments (id, name, code) VALUES
          (1, 'Engineering', 'ENG'),
          (2, 'Design', 'DES'),
          (3, 'Operations', 'OPS');
      `);
    });

    it('returns parent values and preview labels, filtering by query q', () => {
      const all = lookupFkRows(db, 'employees', 'dept_id', '');
      assert.equal(all.length, 3);
      assert.equal(all[0].value, 1);
      assert.ok(all[0].label.includes('Engineering'));

      const filtered = lookupFkRows(db, 'employees', 'dept_id', 'Des');
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].value, 2);
      assert.ok(filtered[0].label.includes('Design'));

      const byId = lookupFkRows(db, 'employees', 'dept_id', '3');
      assert.equal(byId.length, 1);
      assert.equal(byId[0].value, 3);
      assert.ok(byId[0].label.includes('Operations'));
    });

    it('rejects columns that are not foreign keys', () => {
      assert.throws(
        () => lookupFkRows(db, 'employees', 'full_name', ''),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
    });
  });

  describe('executeSql', () => {
    it('runs multi-statement scripts, reports columns/rows for SELECT and changes/lastInsertRowid for DML, and measures durationMs', () => {
      const results = executeSql(
        db,
        `
        CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT);
        INSERT INTO logs (msg) VALUES ('hello');
        INSERT INTO logs (id, msg) VALUES (9007199254740993, 'big');
        UPDATE logs SET msg = 'updated' WHERE id = 1;
        SELECT id, msg FROM logs ORDER BY id ASC;
        `,
      );

      assert.equal(results.length, 5);

      assert.equal(results[0].columns.length, 0);
      assert.equal(results[0].changes, 0);
      assert.equal(results[0].lastInsertRowid, null);
      assert.equal(typeof results[0].durationMs, 'number');
      assert.ok(results[0].durationMs >= 0);

      assert.equal(results[1].changes, 1);
      assert.equal(results[1].lastInsertRowid, 1);

      assert.equal(results[2].changes, 1);
      assert.deepEqual(results[2].lastInsertRowid, {
        __type: 'bigint',
        value: '9007199254740993',
      });

      assert.equal(results[3].changes, 1);
      assert.equal(results[3].lastInsertRowid, null);

      assert.deepEqual(results[4].columns, ['id', 'msg']);
      assert.deepEqual(results[4].rows, [
        { id: 1, msg: 'updated' },
        { id: { __type: 'bigint', value: '9007199254740993' }, msg: 'big' },
      ]);
      assert.equal(results[4].changes, 0);
      assert.equal(results[4].lastInsertRowid, null);
    });

    it('supports wrapInTransaction and rolls back all statements on error', () => {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);');

      assert.throws(() =>
        executeSql(
          db,
          `
          INSERT INTO items (id, name) VALUES (1, 'ok');
          INSERT INTO items (id, name) VALUES (2, 'ok');
          `,
          { wrapInTransaction: true },
        ),
      );

      const check = executeSql(db, 'SELECT COUNT(*) AS cnt FROM items;');
      assert.equal(check[0].rows[0].cnt, 0);

      const okRes = executeSql(
        db,
        `
        INSERT INTO items (id, name) VALUES (1, 'a');
        INSERT INTO items (id, name) VALUES (2, 'b');
        `,
        { wrapInTransaction: true },
      );
      assert.equal(okRes.length, 2);
      assert.equal(executeSql(db, 'SELECT COUNT(*) AS cnt FROM items;')[0].rows[0].cnt, 2);
    });

    it('rejects INSERT and CREATE on a readOnly database with a SQLite error', () => {
      db.exec('CREATE TABLE ro_test (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO ro_test VALUES (1, \'init\');');
      db.close();

      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const readRes = executeSql(roDb, 'SELECT * FROM ro_test;');
        assert.equal(readRes[0].rows.length, 1);

        assert.throws(
          () => executeSql(roDb, "INSERT INTO ro_test (name) VALUES ('nope');"),
          (err: unknown) =>
            err instanceof Error &&
            'code' in err &&
            (err as { code?: string }).code === 'ERR_SQLITE_ERROR',
        );

        assert.throws(
          () => executeSql(roDb, 'CREATE TABLE forbidden (id INT);'),
          (err: unknown) =>
            err instanceof Error &&
            'code' in err &&
            (err as { code?: string }).code === 'ERR_SQLITE_ERROR',
        );

        for (const stmt of [
          "ATTACH DATABASE ':memory:' AS extra;",
          'DETACH DATABASE main;',
          "EXPLAIN ATTACH DATABASE ':memory:' AS extra;",
          "/* c */ EXPLAIN QUERY PLAN ATTACH DATABASE ':memory:' AS extra;",
          "SELECT 1; ATTACH DATABASE ':memory:' AS extra;",
        ]) {
          assert.throws(
            () => executeSql(roDb, stmt, { readonly: true }),
            (err: unknown) =>
              err instanceof ForbiddenError &&
              err.status === 403 &&
              err.code === 'READONLY_MODE',
          );
        }
      } finally {
        roDb.close();
      }
    });
  });
});
