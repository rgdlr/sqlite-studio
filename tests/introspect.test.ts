import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  getSchemaSnapshot,
  getTableSchema,
  getDbDiagnostics,
  runMaintenance,
} from '../src/server/introspect.js';
import { HttpError, ForbiddenError } from '../src/server/db-registry.js';

function createTempDir(prefix = 'sqlite-studio-introspect-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildRichSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE parents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT 'anon',
      note TEXT DEFAULT 'WITHOUT ROWID STRICT'
    );

    CREATE TABLE items (
      tenant_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE ON UPDATE NO ACTION,
      price REAL NOT NULL DEFAULT 0,
      qty INTEGER NOT NULL DEFAULT 1,
      total REAL GENERATED ALWAYS AS (price * qty) VIRTUAL,
      PRIMARY KEY (tenant_id, item_id)
    ) WITHOUT ROWID;

    CREATE TABLE strict_logs (
      id INTEGER PRIMARY KEY,
      strict TEXT NOT NULL,
      payload TEXT NOT NULL
    ) STRICT;

    CREATE INDEX idx_items_active_price ON items(price) WHERE price > 0;

    CREATE VIEW v_item_totals AS
      SELECT tenant_id, item_id, total FROM items;

    CREATE TRIGGER trg_items_after_insert
      AFTER INSERT ON items
      BEGIN
        INSERT INTO strict_logs (strict, payload) VALUES ('ok', 'inserted');
      END;

    INSERT INTO parents (name) VALUES ('Alpha'), ('Beta');
    INSERT INTO items (tenant_id, item_id, parent_id, price, qty)
      VALUES (1, 10, 1, 5.5, 3), (1, 11, 2, 0, 2);
  `);
}

describe('introspect', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseSync;

  beforeEach(() => {
    tmpDir = createTempDir();
    dbPath = path.join(tmpDir, 'test.sqlite');
    db = new DatabaseSync(dbPath);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // ignore if already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('getSchemaSnapshot and getTableSchema', () => {
    it('introspects standard, WITHOUT ROWID, STRICT, generated columns, composite PKs, FKs, partial indexes, views, and triggers', () => {
      buildRichSchema(db);

      const snapshot = getSchemaSnapshot(db);
      const tableNames = snapshot.tables.map((t) => t.name);
      assert.deepEqual(tableNames, ['items', 'parents', 'strict_logs']);

      const parents = snapshot.tables.find((t) => t.name === 'parents')!;
      assert.equal(parents.type, 'table');
      assert.equal(parents.withoutRowid, false);
      assert.equal(parents.strict, false);
      assert.equal(parents.rowCount, 2);

      const items = snapshot.tables.find((t) => t.name === 'items')!;
      assert.equal(items.withoutRowid, true);
      assert.equal(items.strict, false);
      assert.equal(items.rowCount, 2);

      const tenantCol = items.columns.find((c) => c.name === 'tenant_id')!;
      const itemCol = items.columns.find((c) => c.name === 'item_id')!;
      const totalCol = items.columns.find((c) => c.name === 'total')!;
      assert.equal(tenantCol.pk, 1);
      assert.equal(itemCol.pk, 2);
      assert.equal(totalCol.hidden, 2);
      assert.equal(totalCol.type, 'REAL');

      assert.equal(items.foreignKeys.length, 1);
      assert.equal(items.foreignKeys[0].table, 'parents');
      assert.equal(items.foreignKeys[0].from, 'parent_id');
      assert.equal(items.foreignKeys[0].to, 'id');
      assert.equal(items.foreignKeys[0].onDelete, 'CASCADE');
      assert.equal(items.foreignKeys[0].onUpdate, 'NO ACTION');

      const partialIdx = items.indexes.find((idx) => idx.name === 'idx_items_active_price')!;
      assert.ok(partialIdx);
      assert.equal(partialIdx.partial, true);
      assert.equal(partialIdx.unique, false);
      assert.equal(partialIdx.origin, 'c');
      assert.deepEqual(partialIdx.columns, ['price']);
      assert.ok(partialIdx.sql && partialIdx.sql.includes('WHERE price > 0'));

      assert.equal(items.triggers.length, 1);
      assert.equal(items.triggers[0].name, 'trg_items_after_insert');
      assert.equal(items.triggers[0].tableName, 'items');

      const strictLogs = snapshot.tables.find((t) => t.name === 'strict_logs')!;
      assert.equal(strictLogs.strict, true);
      assert.equal(strictLogs.withoutRowid, false);
      assert.equal(strictLogs.rowCount, 2);

      assert.equal(snapshot.views.length, 1);
      assert.equal(snapshot.views[0].name, 'v_item_totals');
      assert.equal(snapshot.views[0].type, 'view');
      assert.deepEqual(
        snapshot.views[0].columns.map((c) => c.name),
        ['tenant_id', 'item_id', 'total'],
      );

      assert.equal(snapshot.triggers.length, 1);
      assert.equal(snapshot.triggers[0].name, 'trg_items_after_insert');

      const directItems = getTableSchema(db, 'items');
      assert.deepEqual(directItems, items);
    });

    it('ignores WITHOUT ROWID and STRICT keywords inside quotes, comments, or column definitions', () => {
      db.exec(`
        CREATE TABLE "without rowid" (
          "strict" TEXT,
          strict_flag INTEGER DEFAULT 0 -- WITHOUT ROWID STRICT
          /* STRICT WITHOUT ROWID */
        );
      `);
      const schema = getTableSchema(db, 'without rowid');
      assert.equal(schema.withoutRowid, false);
      assert.equal(schema.strict, false);
    });

    it('detects both WITHOUT ROWID and STRICT when combined', () => {
      db.exec(`
        CREATE TABLE combo (
          id INTEGER PRIMARY KEY
        ) STRICT, WITHOUT ROWID;
      `);
      const schema = getTableSchema(db, 'combo');
      assert.equal(schema.withoutRowid, true);
      assert.equal(schema.strict, true);
    });

    it('excludes sqlite_sequence unless includeInternal is true', () => {
      buildRichSchema(db);

      const withoutInternal = getSchemaSnapshot(db);
      assert.equal(
        withoutInternal.tables.some((t) => t.name === 'sqlite_sequence'),
        false,
      );

      const withInternal = getSchemaSnapshot(db, true);
      const seq = withInternal.tables.find((t) => t.name === 'sqlite_sequence');
      assert.ok(seq, 'Expected sqlite_sequence when includeInternal is true');
      assert.equal(seq.rowCount, 1);
    });

    it('throws HttpError 404 TABLE_NOT_FOUND when table does not exist', () => {
      assert.throws(
        () => getTableSchema(db, 'nonexistent_table'),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 404 &&
          err.code === 'TABLE_NOT_FOUND',
      );
    });
  });

  describe('getDbDiagnostics', () => {
    it('returns file size, wal size when present, and PRAGMA metrics', () => {
      buildRichSchema(db);

      const initial = getDbDiagnostics(db, dbPath);
      assert.equal(initial.path, dbPath);
      assert.ok(initial.fileSize > 0);
      assert.equal(initial.walSize, null);
      assert.equal(initial.journalMode.toLowerCase(), 'delete');
      assert.ok(initial.pageSize > 0);
      assert.ok(initial.pageCount > 0);
      assert.equal(typeof initial.freelistCount, 'number');
      assert.equal(initial.encoding, 'UTF-8');
      assert.equal(initial.foreignKeys, true);
      assert.equal(typeof initial.autoVacuum, 'number');

      runMaintenance(db, 'journal_wal', false);
      db.exec("INSERT INTO parents (name) VALUES ('WalRow');");

      const walDiag = getDbDiagnostics(db, dbPath);
      assert.equal(walDiag.journalMode.toLowerCase(), 'wal');
      assert.ok(walDiag.walSize !== null && walDiag.walSize > 0);
    });
  });

  describe('runMaintenance', () => {
    it('executes integrity_check, vacuum, analyze, journal_wal, wal_checkpoint, and journal_delete', () => {
      buildRichSchema(db);

      const integrity = runMaintenance(db, 'integrity_check', false);
      assert.equal(integrity.ok, true);
      assert.equal(integrity.detail, 'ok');

      const readonlyIntegrity = runMaintenance(db, 'integrity_check', true);
      assert.equal(readonlyIntegrity.ok, true);
      assert.equal(readonlyIntegrity.detail, 'ok');

      const analyzed = runMaintenance(db, 'analyze', false);
      assert.equal(analyzed.ok, true);

      const vacuumed = runMaintenance(db, 'vacuum', false);
      assert.equal(vacuumed.ok, true);

      const walResult = runMaintenance(db, 'journal_wal', false);
      assert.equal(walResult.ok, true);
      assert.equal(walResult.detail.toLowerCase(), 'wal');

      db.exec("INSERT INTO parents (name) VALUES ('CheckpointRow');");
      const checkpointResult = runMaintenance(db, 'wal_checkpoint', false);
      assert.equal(checkpointResult.ok, true);

      const deleteResult = runMaintenance(db, 'journal_delete', false);
      assert.equal(deleteResult.ok, true);
      assert.equal(deleteResult.detail.toLowerCase(), 'delete');
    });

    it('rejects mutating maintenance actions with ForbiddenError when readonly is true', () => {
      buildRichSchema(db);

      for (const action of [
        'vacuum',
        'analyze',
        'wal_checkpoint',
        'journal_wal',
        'journal_delete',
      ] as const) {
        assert.throws(
          () => runMaintenance(db, action, true),
          (err: unknown) => err instanceof ForbiddenError && err.status === 403,
        );
      }
    });
  });
});
