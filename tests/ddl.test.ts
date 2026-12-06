import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  createTable,
  alterTable,
  dropObject,
  createIndex,
  dropIndex,
  createView,
} from '../src/server/ddl.js';
import { getSchemaSnapshot, getTableSchema } from '../src/server/introspect.js';
import { HttpError } from '../src/server/db-registry.js';

describe('ddl engine', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
  });

  afterEach(() => {
    db.close();
  });

  describe('createTable', () => {
    it('creates a table with STRICT, PRIMARY KEY, AUTOINCREMENT, DEFAULT, CHECK, and FOREIGN KEY ON DELETE CASCADE', () => {
      const parentRes = createTable(db, {
        name: 'orgs',
        strict: true,
        columns: [
          { name: 'id', type: 'INTEGER', pk: true, autoincrement: true },
          { name: 'slug', type: 'TEXT', notnull: true, unique: true },
          { name: 'created_at', type: 'TEXT', notnull: true, dfltValue: 'CURRENT_TIMESTAMP' },
        ],
      });
      assert.equal(parentRes.executed, true);
      assert.match(parentRes.sql, /"id" INTEGER PRIMARY KEY AUTOINCREMENT/);
      assert.match(parentRes.sql, /"slug" TEXT NOT NULL UNIQUE/);
      assert.match(parentRes.sql, /DEFAULT CURRENT_TIMESTAMP/);
      assert.match(parentRes.sql, /STRICT/);

      const childRes = createTable(db, {
        name: 'members',
        strict: true,
        columns: [
          { name: 'id', type: 'INTEGER', pk: true, autoincrement: true },
          {
            name: 'org_id',
            type: 'INTEGER',
            notnull: true,
            references: {
              table: 'orgs',
              column: 'id',
              onDelete: 'CASCADE',
              onUpdate: 'NO ACTION',
            },
          },
          { name: 'role', type: 'TEXT', notnull: true, dfltValue: "'member'" },
          { name: 'score', type: 'INTEGER', notnull: true, dfltValue: '0', check: 'score >= 0' },
          { name: 'updated_at', type: 'TEXT', dfltValue: "datetime('now')" },
        ],
        checks: ['length(role) > 0'],
      });
      assert.equal(childRes.executed, true);
      assert.match(childRes.sql, /REFERENCES "orgs"\("id"\) ON UPDATE NO ACTION ON DELETE CASCADE/);
      assert.match(childRes.sql, /DEFAULT 'member'/);
      assert.match(childRes.sql, /DEFAULT \(datetime\('now'\)\)/);
      assert.match(childRes.sql, /CHECK \(score >= 0\)/);
      assert.match(childRes.sql, /CHECK \(length\(role\) > 0\)/);

      const schema = getTableSchema(db, 'members');
      assert.equal(schema.strict, true);
      assert.equal(schema.withoutRowid, false);
      assert.equal(schema.foreignKeys.length, 1);
      assert.equal(schema.foreignKeys[0].table, 'orgs');
      assert.equal(schema.foreignKeys[0].onDelete, 'CASCADE');

      // Verify CASCADE works
      db.exec(`
        INSERT INTO orgs (slug) VALUES ('acme');
        INSERT INTO members (org_id) VALUES (1);
      `);
      assert.equal(db.prepare('SELECT role, score FROM members').get()?.role, 'member');
      db.exec(`DELETE FROM orgs WHERE id = 1;`);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM members').get()?.cnt, 0);
    });

    it('creates a WITHOUT ROWID table with composite primary key', () => {
      const res = createTable(db, {
        name: 'kv_pairs',
        withoutRowid: true,
        strict: true,
        columns: [
          { name: 'ns', type: 'TEXT', pk: true, notnull: true },
          { name: 'k', type: 'TEXT', pk: true, notnull: true },
          { name: 'v', type: 'BLOB' },
        ],
      });
      assert.equal(res.executed, true);
      assert.match(res.sql, /PRIMARY KEY \("ns", "k"\)/);
      assert.match(res.sql, /WITHOUT ROWID/);
      assert.match(res.sql, /STRICT/);

      const schema = getTableSchema(db, 'kv_pairs');
      assert.equal(schema.withoutRowid, true);
      assert.equal(schema.strict, true);
      assert.deepEqual(
        schema.columns.filter((c) => c.pk > 0).map((c) => c.name),
        ['ns', 'k'],
      );
    });

    it('respects preview: true without mutating database', () => {
      const res = createTable(
        db,
        {
          name: 'preview_only',
          columns: [{ name: 'id', type: 'INTEGER', pk: true }],
        },
        true,
      );
      assert.equal(res.executed, false);
      assert.match(res.sql, /CREATE TABLE "preview_only"/);
      assert.equal(getSchemaSnapshot(db).tables.length, 0);
    });

    it('rejects invalid AUTOINCREMENT usage', () => {
      assert.throws(
        () =>
          createTable(db, {
            name: 'bad_auto',
            columns: [{ name: 'id', type: 'TEXT', pk: true, autoincrement: true }],
          }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );

      assert.throws(
        () =>
          createTable(db, {
            name: 'bad_auto_without_rowid',
            withoutRowid: true,
            columns: [{ name: 'id', type: 'INTEGER', pk: true, autoincrement: true }],
          }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );

      assert.throws(
        () =>
          createTable(db, {
            name: 'bad_auto_composite',
            columns: [
              { name: 'a', type: 'INTEGER', pk: true, autoincrement: true },
              { name: 'b', type: 'INTEGER', pk: true },
            ],
          }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
    });
  });

  describe('alterTable native fast path', () => {
    beforeEach(() => {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL,
          bio TEXT
        );
        INSERT INTO users (username, bio) VALUES ('alice', 'hi');
      `);
    });

    it('uses native ALTER TABLE for renameTable, addColumn, renameColumn, and simple dropColumn (rebuilt: false)', () => {
      const addRes = alterTable(db, 'users', {
        action: 'addColumn',
        column: { name: 'age', type: 'INTEGER', notnull: true, dfltValue: '18' },
      });
      assert.equal(addRes.executed, true);
      assert.equal(addRes.rebuilt, false);
      assert.match(addRes.sql, /ALTER TABLE "users" ADD COLUMN "age" INTEGER NOT NULL DEFAULT 18/);

      const renameColRes = alterTable(db, 'users', {
        action: 'renameColumn',
        oldName: 'username',
        newName: 'handle',
      });
      assert.equal(renameColRes.executed, true);
      assert.equal(renameColRes.rebuilt, false);
      assert.match(renameColRes.sql, /ALTER TABLE "users" RENAME COLUMN "username" TO "handle"/);

      const dropColRes = alterTable(db, 'users', {
        action: 'dropColumn',
        columnName: 'bio',
      });
      assert.equal(dropColRes.executed, true);
      assert.equal(dropColRes.rebuilt, false);
      assert.match(dropColRes.sql, /ALTER TABLE "users" DROP COLUMN "bio"/);

      const renameTableRes = alterTable(db, 'users', {
        action: 'renameTable',
        newName: 'accounts',
      });
      assert.equal(renameTableRes.executed, true);
      assert.equal(renameTableRes.rebuilt, false);
      assert.match(renameTableRes.sql, /ALTER TABLE "users" RENAME TO "accounts"/);

      const row = db.prepare('SELECT id, handle, age FROM accounts').get() as {
        id: number;
        handle: string;
        age: number;
      };
      assert.deepEqual({ ...row }, { id: 1, handle: 'alice', age: 18 });
    });

    it('supports preview: true on native alterTable without mutating DB', () => {
      const res = alterTable(
        db,
        'users',
        { action: 'renameTable', newName: 'accounts' },
        true,
      );
      assert.equal(res.executed, false);
      assert.equal(res.rebuilt, false);
      assert.match(res.sql, /RENAME TO "accounts"/);
      assert.equal(getTableSchema(db, 'users').name, 'users');
    });
  });

  describe('alterTable 12-step safe rebuild', () => {
    it('rebuilds table when changing column type/notnull/default/FK, preserving rows, user indexes, and triggers', () => {
      db.exec(`
        CREATE TABLE categories (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL
        );
        INSERT INTO categories (id, name) VALUES (1, 'Books'), (2, 'Music');

        CREATE TABLE audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg TEXT NOT NULL
        );

        CREATE TABLE products (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sku TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          price TEXT NOT NULL DEFAULT '0',
          category_id INTEGER REFERENCES categories(id),
          notes TEXT
        ) STRICT;

        CREATE INDEX idx_products_title ON products(title);
        CREATE INDEX idx_products_cat_price ON products(category_id, price) WHERE notes IS NOT NULL;

        CREATE TRIGGER trg_products_after_insert
        AFTER INSERT ON products
        BEGIN
          INSERT INTO audit_log (msg) VALUES ('added:' || NEW.sku);
        END;

        INSERT INTO products (sku, title, price, category_id, notes)
        VALUES ('SKU-1', 'Novel', '12', 1, 'hardcover'),
               ('SKU-2', 'Album', '9', 2, NULL);
      `);

      const res = alterTable(db, 'products', {
        action: 'rebuild',
        columns: [
          { name: 'id', type: 'INTEGER', pk: true, autoincrement: true },
          { name: 'sku', type: 'TEXT', notnull: true, unique: true },
          { name: 'title', type: 'TEXT', notnull: true },
          { name: 'price', type: 'INTEGER', notnull: true, dfltValue: '0' },
          {
            name: 'category_id',
            type: 'INTEGER',
            notnull: true,
            references: { table: 'categories', column: 'id', onDelete: 'CASCADE' },
          },
          { name: 'notes', type: 'TEXT' },
        ],
      });

      assert.equal(res.executed, true);
      assert.equal(res.rebuilt, true);
      assert.match(res.sql, /PRAGMA foreign_keys = OFF/);
      assert.match(res.sql, /__sqlite_studio_tmp_/);
      assert.match(res.sql, /PRAGMA foreign_key_check/);
      assert.match(res.sql, /PRAGMA foreign_keys = ON/);

      const schema = getTableSchema(db, 'products');
      assert.equal(schema.strict, true);
      assert.equal(schema.rowCount, 2);
      assert.equal(schema.columns.find((c) => c.name === 'price')?.type, 'INTEGER');
      assert.equal(schema.columns.find((c) => c.name === 'category_id')?.notnull, true);
      assert.equal(schema.foreignKeys[0]?.onDelete, 'CASCADE');

      // User indexes preserved (sqlite_autoindex not duplicated as manual CREATE INDEX)
      const userIndexes = schema.indexes.filter((idx) => idx.sql !== null).map((idx) => idx.name);
      assert.deepEqual(userIndexes.sort(), ['idx_products_cat_price', 'idx_products_title']);

      // Trigger preserved and still works
      assert.equal(schema.triggers.length, 1);
      assert.equal(schema.triggers[0].name, 'trg_products_after_insert');

      db.exec(`INSERT INTO products (sku, title, price, category_id) VALUES ('SKU-3', 'Poster', 5, 1)`);
      const logs = db.prepare('SELECT msg FROM audit_log ORDER BY id').all() as Array<{ msg: string }>;
      assert.deepEqual(
        logs.map((l) => l.msg),
        ['added:SKU-1', 'added:SKU-2', 'added:SKU-3'],
      );

      // Existing rows preserved with cast/data intact
      const rows = db.prepare('SELECT id, sku, price, category_id FROM products ORDER BY id').all();
      assert.equal(rows.length, 3);
      assert.equal(rows[0].price, 12);

      // PRAGMA foreign_keys restored to 1
      const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      assert.equal(Number(fkRow.foreign_keys), 1);
    });

    it('rebuilds automatically when dropping a PK or indexed column, omitting dropped-column indexes while keeping others', () => {
      db.exec(`
        CREATE TABLE events (
          tenant_id INTEGER NOT NULL,
          event_id INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload TEXT,
          PRIMARY KEY (tenant_id, event_id)
        ) WITHOUT ROWID;

        CREATE INDEX idx_events_kind ON events(kind);
        CREATE INDEX idx_events_kind_payload ON events(kind, payload);

        INSERT INTO events (tenant_id, event_id, kind, payload)
        VALUES (1, 100, 'click', 'btn'), (1, 101, 'view', 'home');
      `);

      const res = alterTable(db, 'events', {
        action: 'dropColumn',
        columnName: 'kind',
      });

      assert.equal(res.executed, true);
      assert.equal(res.rebuilt, true);

      const schema = getTableSchema(db, 'events');
      assert.equal(schema.withoutRowid, true);
      assert.deepEqual(
        schema.columns.map((c) => c.name),
        ['tenant_id', 'event_id', 'payload'],
      );
      // Both indexes referenced `kind`, so both must be omitted cleanly
      assert.equal(schema.indexes.filter((i) => i.sql !== null).length, 0);
      assert.equal(schema.rowCount, 2);

      // Also test dropping a PK column on a WITHOUT ROWID table when a remaining PK column exists
      const res2 = alterTable(db, 'events', {
        action: 'dropColumn',
        columnName: 'tenant_id',
      });
      assert.equal(res2.rebuilt, true);
      const schema2 = getTableSchema(db, 'events');
      assert.equal(schema2.withoutRowid, true);
      assert.deepEqual(
        schema2.columns.map((c) => c.name),
        ['event_id', 'payload'],
      );
      assert.equal(schema2.rowCount, 2);
    });

    it('supports preview: true on rebuild without mutating database', () => {
      db.exec(`
        CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);
        INSERT INTO t VALUES (1, 'a');
      `);

      const res = alterTable(
        db,
        't',
        {
          action: 'rebuild',
          columns: [
            { name: 'id', type: 'INTEGER', pk: true },
            { name: 'val', type: 'TEXT', notnull: true },
          ],
        },
        true,
      );

      assert.equal(res.executed, false);
      assert.equal(res.rebuilt, true);
      assert.match(res.sql, /CREATE TABLE "__sqlite_studio_tmp_/);
      const schema = getTableSchema(db, 't');
      assert.equal(schema.columns[1].notnull, false);
      assert.equal(schema.rowCount, 1);
    });

    it('rewrites table and column renames in indexes and triggers during rebuild', () => {
      db.exec(`
        CREATE TABLE log_sink (msg TEXT);
        CREATE TABLE old_docs (
          id INTEGER PRIMARY KEY,
          title TEXT NOT NULL
        );
        CREATE INDEX idx_docs_title_lower ON old_docs(lower(title));
        CREATE TRIGGER trg_docs_insert AFTER INSERT ON old_docs
        BEGIN
          INSERT INTO log_sink (msg) VALUES (NEW.title);
        END;
        INSERT INTO old_docs (id, title) VALUES (1, 'Hello');
      `);

      const res = alterTable(db, 'old_docs', {
        action: 'rebuild',
        newName: 'docs',
        columns: [
          { name: 'id', type: 'INTEGER', pk: true },
          { name: 'heading', originalName: 'title', type: 'TEXT', notnull: true },
        ],
      });
      assert.equal(res.rebuilt, true);
      assert.equal(res.executed, true);

      const schema = getTableSchema(db, 'docs');
      assert.equal(schema.indexes.filter((i) => i.sql !== null).length, 1);
      assert.equal(schema.triggers.length, 1);

      db.exec(`INSERT INTO docs (id, heading) VALUES (2, 'World')`);
      const msgs = db.prepare('SELECT msg FROM log_sink').all() as Array<{ msg: string }>;
      assert.deepEqual(
        msgs.map((m) => m.msg),
        ['Hello', 'World'],
      );
    });

    it('rewrites OLD.<col> and NEW.<col> inside trigger WHEN clauses during rebuild', () => {
      db.exec(`
        CREATE TABLE change_log (note TEXT);
        CREATE TABLE items_when (
          id INTEGER PRIMARY KEY,
          status TEXT NOT NULL
        );
        CREATE TRIGGER trg_status_change
        AFTER UPDATE ON items_when
        WHEN OLD.status != NEW.status AND NEW.status = 'active'
        BEGIN
          INSERT INTO change_log (note) VALUES (OLD.status || '->' || NEW.status);
        END;
        INSERT INTO items_when (id, status) VALUES (1, 'draft');
      `);

      const res = alterTable(db, 'items_when', {
        action: 'rebuild',
        columns: [
          { name: 'id', type: 'INTEGER', pk: true },
          { name: 'state', originalName: 'status', type: 'TEXT', notnull: true },
        ],
      });
      assert.equal(res.rebuilt, true);

      const schema = getTableSchema(db, 'items_when');
      assert.match(schema.triggers[0].sql ?? '', /WHEN OLD\."state" != NEW\."state" AND NEW\."state" = 'active'/);

      db.exec(`UPDATE items_when SET state = 'active' WHERE id = 1`);
      db.exec(`UPDATE items_when SET state = 'active' WHERE id = 1`);
      const logs = db.prepare('SELECT note FROM change_log').all() as Array<{ note: string }>;
      assert.deepEqual(
        logs.map((l) => l.note),
        ['draft->active'],
      );
    });

    it('preserves column/table CHECK constraints and generated columns during dropColumn and addColumn rebuilds', () => {
      db.exec(`
        CREATE TABLE line_items (
          id INTEGER PRIMARY KEY,
          price REAL NOT NULL CHECK (price >= 0),
          qty INTEGER NOT NULL CHECK (qty > 0),
          total REAL GENERATED ALWAYS AS (price * qty) VIRTUAL,
          obsolete TEXT,
          CONSTRAINT chk_cap CHECK (price * qty <= 10000),
          CHECK (obsolete IS NULL OR length(obsolete) > 0)
        );
        INSERT INTO line_items (id, price, qty, obsolete) VALUES (1, 10, 2, 'note');
      `);

      // Dropping `obsolete` triggers rebuild because of CHECK and generated column;
      // surviving CHECKs and `total` generated column must be preserved, while CHECK referencing `obsolete` is dropped
      const dropRes = alterTable(db, 'line_items', {
        action: 'dropColumn',
        columnName: 'obsolete',
      });
      assert.equal(dropRes.rebuilt, true);

      // Adding a UNIQUE column also triggers rebuild and must preserve CHECKs + generated column
      const addRes = alterTable(db, 'line_items', {
        action: 'addColumn',
        column: { name: 'code', type: 'TEXT', unique: true },
      });
      assert.equal(addRes.rebuilt, true);

      const schema = getTableSchema(db, 'line_items');
      const totalCol = schema.columns.find((c) => c.name === 'total');
      assert.ok(totalCol && totalCol.hidden === 2);

      const row = db.prepare('SELECT id, price, qty, total FROM line_items WHERE id = 1').get() as {
        id: number;
        price: number;
        qty: number;
        total: number;
      };
      assert.deepEqual({ ...row }, { id: 1, price: 10, qty: 2, total: 20 });

      // Column CHECK (price >= 0) still enforced
      assert.throws(() => db.exec(`INSERT INTO line_items (id, price, qty) VALUES (2, -1, 1)`));
      // Table CHECK (price * qty <= 10000) still enforced
      assert.throws(() => db.exec(`INSERT INTO line_items (id, price, qty) VALUES (3, 5000, 3)`));
    });

    it('preserves composite PRIMARY KEY column order during rebuild', () => {
      db.exec(`
        CREATE TABLE composite_pk (
          a TEXT NOT NULL,
          b TEXT NOT NULL,
          extra TEXT,
          PRIMARY KEY (b, a)
        ) WITHOUT ROWID;
        INSERT INTO composite_pk (a, b, extra) VALUES ('a1', 'b1', 'x');
      `);

      // Rebuild via addColumn (unique forces 12-step rebuild)
      const res = alterTable(db, 'composite_pk', {
        action: 'addColumn',
        column: { name: 'tag', type: 'TEXT', unique: true },
      });
      assert.equal(res.rebuilt, true);

      const schema = getTableSchema(db, 'composite_pk');
      const pkOrdered = schema.columns
        .filter((c) => c.pk > 0)
        .sort((x, y) => x.pk - y.pk)
        .map((c) => c.name);
      assert.deepEqual(pkOrdered, ['b', 'a']);
      assert.match(schema.sql ?? '', /PRIMARY KEY \("b", "a"\)/);
    });

    it('alterColumn preserves generated columns, CHECK constraints, multi-column UNIQUE, composite FKs, and composite PK order', () => {
      db.exec(`
        CREATE TABLE parents (
          org_id INTEGER NOT NULL,
          dept_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          PRIMARY KEY (org_id, dept_id)
        );
        INSERT INTO parents (org_id, dept_id, title) VALUES (1, 10, 'Eng'), (1, 20, 'Design');

        CREATE TABLE assignments (
          tenant_id INTEGER NOT NULL,
          dept_id INTEGER NOT NULL,
          emp_code TEXT NOT NULL,
          price REAL NOT NULL CHECK (price >= 0),
          qty INTEGER NOT NULL CHECK (qty > 0),
          total REAL GENERATED ALWAYS AS (price * qty) VIRTUAL,
          notes TEXT,
          UNIQUE (tenant_id, emp_code),
          CONSTRAINT chk_total_cap CHECK (price * qty <= 5000),
          FOREIGN KEY (tenant_id, dept_id) REFERENCES parents(org_id, dept_id) ON DELETE CASCADE,
          PRIMARY KEY (emp_code, tenant_id)
        );
        INSERT INTO assignments (tenant_id, dept_id, emp_code, price, qty, notes)
        VALUES (1, 10, 'E1', 25, 2, 'initial');
      `);

      // Alter `price` (which has its own column CHECK and is referenced by generated column + table CHECK)
      // while renaming it and changing type/default, omitting check & references so existing column CHECK is preserved
      const previewRes = alterTable(
        db,
        'assignments',
        {
          action: 'alterColumn',
          originalName: 'price',
          column: {
            name: 'unit_price',
            type: 'NUMERIC',
            notnull: true,
            dfltValue: '1',
          },
        },
        true,
      );
      assert.equal(previewRes.executed, false);
      assert.equal(previewRes.rebuilt, true);

      const res = alterTable(db, 'assignments', {
        action: 'alterColumn',
        originalName: 'price',
        column: {
          name: 'unit_price',
          type: 'NUMERIC',
          notnull: true,
          dfltValue: '1',
        },
      });
      assert.equal(res.executed, true);
      assert.equal(res.rebuilt, true);

      // Also alter one of the composite PK + composite FK + multi-column UNIQUE columns (`tenant_id`)
      const res2 = alterTable(db, 'assignments', {
        action: 'alterColumn',
        originalName: 'tenant_id',
        column: {
          name: 'org_ref',
          type: 'INTEGER',
          notnull: true,
          pk: true,
          references: null,
        },
      });
      assert.equal(res2.executed, true);
      assert.equal(res2.rebuilt, true);

      const schema = getTableSchema(db, 'assignments');
      assert.equal(schema.rowCount, 1);

      // Generated column `total` preserved and recomputed
      const totalCol = schema.columns.find((c) => c.name === 'total');
      assert.ok(totalCol && totalCol.hidden === 2);
      const row = db
        .prepare('SELECT org_ref, emp_code, unit_price, qty, total, notes FROM assignments')
        .get() as {
        org_ref: number;
        emp_code: string;
        unit_price: number;
        qty: number;
        total: number;
        notes: string;
      };
      assert.deepEqual(
        { ...row },
        { org_ref: 1, emp_code: 'E1', unit_price: 25, qty: 2, total: 50, notes: 'initial' },
      );

      // Composite PK order (emp_code, org_ref) preserved
      const pkOrdered = schema.columns
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      assert.deepEqual(pkOrdered, ['emp_code', 'org_ref']);
      assert.match(schema.sql ?? '', /PRIMARY KEY \("emp_code", "org_ref"\)/);

      // Multi-column UNIQUE (org_ref, emp_code) preserved
      assert.ok(
        schema.indexes.some(
          (idx) =>
            idx.origin === 'u' &&
            idx.unique &&
            idx.columns.length === 2 &&
            idx.columns[0] === 'org_ref' &&
            idx.columns[1] === 'emp_code',
        ),
      );
      assert.throws(() =>
        db.exec(
          `INSERT INTO assignments (org_ref, dept_id, emp_code, unit_price, qty) VALUES (1, 20, 'E1', 5, 1)`,
        ),
      );

      // Composite FK (org_ref, dept_id) -> parents(org_id, dept_id) ON DELETE CASCADE preserved
      const fks = [...schema.foreignKeys].sort((a, b) => a.seq - b.seq);
      assert.equal(fks.length, 2);
      assert.equal(fks[0].id, fks[1].id);
      assert.deepEqual(
        fks.map((f) => [f.from, f.table, f.to, f.onDelete]),
        [
          ['org_ref', 'parents', 'org_id', 'CASCADE'],
          ['dept_id', 'parents', 'dept_id', 'CASCADE'],
        ],
      );
      assert.throws(() =>
        db.exec(
          `INSERT INTO assignments (org_ref, dept_id, emp_code, unit_price, qty) VALUES (1, 999, 'E2', 5, 1)`,
        ),
      );

      // Column-level and table-level CHECK constraints preserved and enforced
      assert.throws(() =>
        db.exec(
          `INSERT INTO assignments (org_ref, dept_id, emp_code, unit_price, qty) VALUES (1, 10, 'E2', -1, 1)`,
        ),
      );
      assert.throws(() =>
        db.exec(
          `INSERT INTO assignments (org_ref, dept_id, emp_code, unit_price, qty) VALUES (1, 10, 'E3', 10, 0)`,
        ),
      );
      assert.throws(() =>
        db.exec(
          `INSERT INTO assignments (org_ref, dept_id, emp_code, unit_price, qty) VALUES (1, 10, 'E4', 2000, 3)`,
        ),
      );

      // Deleting parent cascades via preserved composite FK
      db.exec(`DELETE FROM parents WHERE org_id = 1 AND dept_id = 10`);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM assignments').get()?.cnt, 0);
    });

    it('alterColumn preserves single-column FK when references is undefined and removes it when references is null', () => {
      db.exec(`
        CREATE TABLE depts (id INTEGER PRIMARY KEY);
        CREATE TABLE staff (
          id INTEGER PRIMARY KEY,
          dept_id INTEGER REFERENCES depts(id) ON DELETE SET NULL
        );
        INSERT INTO depts VALUES (1);
        INSERT INTO staff VALUES (10, 1);
      `);

      // Omit references -> preserve single-column FK
      alterTable(db, 'staff', {
        action: 'alterColumn',
        originalName: 'dept_id',
        column: { name: 'dept_id', type: 'INTEGER', notnull: true },
      });
      let schema = getTableSchema(db, 'staff');
      assert.equal(schema.columns[1].notnull, true);
      assert.equal(schema.foreignKeys.length, 1);
      assert.equal(schema.foreignKeys[0].onDelete, 'SET NULL');

      // Explicit references: null -> remove single-column FK
      alterTable(db, 'staff', {
        action: 'alterColumn',
        originalName: 'dept_id',
        column: { name: 'dept_id', type: 'INTEGER', notnull: false, references: null },
      });
      schema = getTableSchema(db, 'staff');
      assert.equal(schema.columns[1].notnull, false);
      assert.equal(schema.foreignKeys.length, 0);
    });

    it('rolls back completely when setting NOT NULL on a column containing NULL and restores PRAGMA foreign_keys = 1', () => {
      db.exec(`
        CREATE TABLE contacts (
          id INTEGER PRIMARY KEY,
          email TEXT
        );
        INSERT INTO contacts (id, email) VALUES (1, 'a@b.com'), (2, NULL);
      `);

      assert.throws(() =>
        alterTable(db, 'contacts', {
          action: 'rebuild',
          columns: [
            { name: 'id', type: 'INTEGER', pk: true },
            { name: 'email', type: 'TEXT', notnull: true },
          ],
        }),
      );

      // Original table, data, and PRAGMA foreign_keys = 1 must be intact
      const schema = getTableSchema(db, 'contacts');
      assert.equal(schema.columns[1].notnull, false);
      assert.equal(schema.rowCount, 2);
      const rows = db.prepare('SELECT id, email FROM contacts ORDER BY id').all();
      assert.equal(rows.length, 2);
      assert.equal(rows[1].email, null);

      const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      assert.equal(Number(fkRow.foreign_keys), 1);
      // No leftover temp tables
      assert.equal(getSchemaSnapshot(db).tables.map((t) => t.name).length, 1);
    });

    it('rolls back completely when PRAGMA foreign_key_check detects a violation and restores PRAGMA foreign_keys = 1', () => {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE parents (id INTEGER PRIMARY KEY);
        CREATE TABLE children (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER REFERENCES parents(id)
        );
        INSERT INTO parents (id) VALUES (1);
        INSERT INTO children (id, parent_id) VALUES (10, 999);
        PRAGMA foreign_keys = ON;
      `);

      assert.throws(
        () =>
          alterTable(db, 'children', {
            action: 'rebuild',
            columns: [
              { name: 'id', type: 'INTEGER', pk: true },
              {
                name: 'parent_id',
                type: 'INTEGER',
                notnull: true,
                references: { table: 'parents', column: 'id' },
              },
            ],
          }),
        (err: unknown) => err instanceof HttpError && err.code === 'FOREIGN_KEY_VIOLATION',
      );

      const schema = getTableSchema(db, 'children');
      assert.equal(schema.columns[1].notnull, false);
      assert.equal(schema.rowCount, 1);

      const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      assert.equal(Number(fkRow.foreign_keys), 1);
    });
  });

  describe('indexes, views, and dropObject', () => {
    beforeEach(() => {
      db.exec(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO items (id, name, active) VALUES (1, 'Alpha', 1), (2, 'Beta', 0);
      `);
    });

    it('creates and drops indexes including UNIQUE and WHERE partial indexes', () => {
      const idxRes = createIndex(db, {
        name: 'idx_items_active_name',
        table: 'items',
        columns: ['name'],
        unique: true,
        where: 'active = 1',
      });
      assert.match(
        idxRes.sql,
        /CREATE UNIQUE INDEX "idx_items_active_name" ON "items" \("name"\) WHERE active = 1/,
      );

      let schema = getTableSchema(db, 'items');
      assert.ok(schema.indexes.some((i) => i.name === 'idx_items_active_name' && i.unique && i.partial));

      const dropRes = dropIndex(db, 'idx_items_active_name');
      assert.match(dropRes.sql, /DROP INDEX "idx_items_active_name"/);

      schema = getTableSchema(db, 'items');
      assert.ok(!schema.indexes.some((i) => i.name === 'idx_items_active_name'));
    });

    it('creates, replaces, and drops views and tables via createView and dropObject', () => {
      const v1 = createView(db, {
        name: 'active_items',
        selectSql: 'SELECT id, name FROM items WHERE active = 1;',
      });
      assert.match(v1.sql, /CREATE VIEW "active_items" AS SELECT id, name FROM items WHERE active = 1/);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM active_items').get()?.cnt, 1);

      const v2 = createView(db, {
        name: 'active_items',
        selectSql: 'SELECT id, name FROM items',
        replace: true,
      });
      assert.match(v2.sql, /DROP VIEW IF EXISTS "active_items"/);
      assert.match(v2.sql, /CREATE VIEW "active_items" AS SELECT id, name FROM items/);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM active_items').get()?.cnt, 2);

      // Failed replace preserves existing view
      assert.throws(() =>
        createView(db, {
          name: 'active_items',
          selectSql: 'SELECT * FROM (',
          replace: true,
        }),
      );
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM active_items').get()?.cnt, 2);

      const dropViewRes = dropObject(db, 'view', 'active_items');
      assert.match(dropViewRes.sql, /DROP VIEW "active_items"/);
      assert.equal(getSchemaSnapshot(db).views.length, 0);

      const dropTableRes = dropObject(db, 'table', 'items');
      assert.match(dropTableRes.sql, /DROP TABLE "items"/);
      assert.equal(getSchemaSnapshot(db).tables.length, 0);
    });

    it('throws HttpError 400 INVALID_DDL for malformed nested DDL fields', () => {
      const invalidCreateInputs: unknown[] = [
        { name: 'bad_null_col', columns: [null] },
        { name: 'bad_type', columns: [{ name: 'a', type: 123 }] },
        { name: 'bad_dflt', columns: [{ name: 'a', type: 'TEXT', dfltValue: 42 }] },
        { name: 'bad_check', columns: [{ name: 'a', type: 'TEXT', check: { expr: '1' } }] },
        {
          name: 'bad_ref_col',
          columns: [{ name: 'a', type: 'INTEGER', references: { table: 'items', column: 99 } }],
        },
        { name: 'bad_table_checks', columns: [{ name: 'a', type: 'INTEGER' }], checks: [123] },
      ];

      for (const payload of invalidCreateInputs) {
        assert.throws(
          () => createTable(db, payload as Parameters<typeof createTable>[1]),
          (err: unknown) =>
            err instanceof HttpError && err.status === 400 && err.code === 'INVALID_DDL',
        );
      }

      const invalidAlterInputs: unknown[] = [
        { action: 'addColumn', column: null },
        { action: 'addColumn', column: { name: 'x', type: 123 } },
        { action: 'alterColumn', originalName: 'name', column: null },
        {
          action: 'alterColumn',
          originalName: 'name',
          column: { name: 'name', type: 'TEXT', dfltValue: 10 },
        },
        {
          action: 'alterColumn',
          originalName: 'name',
          column: { name: 'name', type: 'TEXT', check: 5 },
        },
        {
          action: 'rebuild',
          columns: [null],
        },
      ];

      for (const payload of invalidAlterInputs) {
        assert.throws(
          () => alterTable(db, 'items', payload as Parameters<typeof alterTable>[2]),
          (err: unknown) =>
            err instanceof HttpError && err.status === 400 && err.code === 'INVALID_DDL',
        );
      }
    });
  });
});
