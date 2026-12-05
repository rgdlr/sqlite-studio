import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  discoverDatabases,
  isLoopbackHost,
  DatabaseManager,
  HttpError,
  ForbiddenError,
} from '../src/server/db-registry.js';

function createTempDir(prefix = 'sqlite-studio-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createValidSqliteFile(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE IF NOT EXISTS _init (id INTEGER PRIMARY KEY);');
  db.close();
}

describe('discoverDatabases', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = createTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('finds .db/.sqlite/.sqlite3 in cwd and shallow subdirectories (depth <= 2) while ignoring node_modules and .git', () => {
    const rootDb = path.join(tmpRoot, 'app.db');
    const dataDb = path.join(tmpRoot, 'data', 'main.sqlite');
    const dbDirDb = path.join(tmpRoot, 'db', 'dev.sqlite3');
    const prismaDb = path.join(tmpRoot, 'prisma', 'dev.db');
    const drizzleDb = path.join(tmpRoot, 'drizzle', 'local.db');
    const depth2Db = path.join(tmpRoot, 'data', 'nested', 'sub.db');
    const tooDeepDb = path.join(tmpRoot, 'a', 'b', 'c', 'deep.db');
    const nmDb = path.join(tmpRoot, 'node_modules', 'pkg', 'fixture.db');
    const gitDb = path.join(tmpRoot, '.git', 'objects', 'internal.db');
    const distDb = path.join(tmpRoot, 'dist', 'bundle.db');
    const txtFile = path.join(tmpRoot, 'notes.txt');
    const dirNamedDb = path.join(tmpRoot, 'folder.db');

    for (const p of [
      rootDb,
      dataDb,
      dbDirDb,
      prismaDb,
      drizzleDb,
      depth2Db,
      tooDeepDb,
      nmDb,
      gitDb,
      distDb,
    ]) {
      createValidSqliteFile(p);
    }
    fs.writeFileSync(txtFile, 'hello');
    fs.mkdirSync(dirNamedDb);

    const found = discoverDatabases(tmpRoot);
    const expected = [rootDb, dataDb, dbDirDb, prismaDb, drizzleDb, depth2Db];
    for (const p of expected) {
      assert.ok(found.includes(p), `Expected ${p} to be discovered`);
    }
    assert.ok(!found.includes(tooDeepDb), 'Should ignore depth > 2');
    assert.ok(!found.includes(nmDb), 'Should ignore node_modules/');
    assert.ok(!found.includes(gitDb), 'Should ignore .git/');
    assert.ok(!found.includes(distDb), 'Should ignore dist/');
    assert.ok(!found.includes(txtFile), 'Should ignore non-SQLite extensions');
    assert.ok(!found.includes(dirNamedDb), 'Should ignore directories ending in .db');
  });
});

describe('isLoopbackHost', () => {
  it('recognizes loopback addresses and rejects non-loopback hosts', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('127.0.1.1'), true);
    assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);

    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(isLoopbackHost('::'), false);
    assert.equal(isLoopbackHost('192.168.1.10'), false);
    assert.equal(isLoopbackHost('example.com'), false);
  });
});

describe('DatabaseManager', () => {
  let tmpRoot: string;
  let cwd: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = createTempDir();
    cwd = path.join(tmpRoot, 'project');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('starts cleanly with 0 discovered DBs and allows create inside cwd when RW', () => {
    const manager = new DatabaseManager({
      cwd,
      initialPaths: [],
      readonly: false,
      create: false,
      host: '127.0.0.1',
    });
    manager.init();

    assert.equal(manager.getActiveDb(), null);
    const initialMeta = manager.getMeta();
    assert.equal(initialMeta.activePath, null);
    assert.deepEqual(initialMeta.databases, []);
    assert.equal(initialMeta.sqliteVersion, null);
    assert.equal(initialMeta.readonly, false);

    const createdPath = path.join(cwd, 'fresh.db');
    const meta = manager.selectDatabase({ action: 'create', path: 'fresh.db' });
    assert.equal(meta.activePath, createdPath);
    assert.equal(meta.databases.length, 1);
    assert.equal(meta.databases[0].name, 'fresh.db');
    assert.ok(meta.sqliteVersion && meta.sqliteVersion.length > 0);
    assert.ok(fs.existsSync(createdPath));

    const active = manager.getActiveDb();
    assert.ok(active !== null);
    assert.equal(active.path, createdPath);

    manager.closeAll();
    assert.equal(manager.getActiveDb(), null);
  });

  it('sets PRAGMA busy_timeout = 5000 and PRAGMA foreign_keys = ON on opened connections', () => {
    const dbPath = path.join(cwd, 'pragmas.db');
    createValidSqliteFile(dbPath);

    const manager = new DatabaseManager({
      cwd,
      initialPaths: [dbPath],
      readonly: false,
      create: false,
      host: '127.0.0.1',
    });
    manager.init();

    const active = manager.getActiveDb();
    assert.ok(active);
    const timeoutRow = active.db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
    const fkRow = active.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    assert.equal(timeoutRow.timeout, 5000);
    assert.equal(fkRow.foreign_keys, 1);

    manager.closeAll();
  });

  it('in --readonly mode, forbids open and create with 403 while allowing switch among pre-registered paths', () => {
    const db1 = path.join(cwd, 'one.db');
    const db2 = path.join(cwd, 'two.db');
    const unregistered = path.join(cwd, 'three.db');
    createValidSqliteFile(db1);
    createValidSqliteFile(db2);
    createValidSqliteFile(unregistered);

    const manager = new DatabaseManager({
      cwd,
      initialPaths: [db1, db2],
      readonly: true,
      create: false,
      host: '127.0.0.1',
    });
    manager.init();

    const active1 = manager.getActiveDb();
    assert.ok(active1);
    assert.equal(active1.path, db1);
    // Verify connection itself is readOnly
    assert.throws(() => {
      active1.db.exec('CREATE TABLE should_fail (id INT);');
    });

    // Switch among pre-registered paths succeeds
    const switchedMeta = manager.selectDatabase({ action: 'switch', path: db2 });
    assert.equal(switchedMeta.activePath, db2);
    assert.equal(manager.getActiveDb()?.path, db2);

    // Open unregistered path throws ForbiddenError (403)
    assert.throws(
      () => manager.selectDatabase({ action: 'open', path: unregistered }),
      (err: unknown) => err instanceof ForbiddenError && err instanceof HttpError && err.status === 403,
    );

    // Create throws ForbiddenError (403)
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: 'new.db' }),
      (err: unknown) => err instanceof ForbiddenError && err instanceof HttpError && err.status === 403,
    );

    manager.closeAll();
  });

  it('enforces realpath containment on loopback create while allowing loopback open outside cwd', () => {
    const outsideDb = path.join(outsideDir, 'ext.db');
    createValidSqliteFile(outsideDb);

    // Symlink inside cwd pointing outside cwd
    const symlinkDir = path.join(cwd, 'link-out');
    fs.symlinkSync(outsideDir, symlinkDir);

    // Dangling symlink inside cwd pointing outside cwd
    const danglingLink = path.join(cwd, 'dangling.db');
    fs.symlinkSync(path.join(outsideDir, 'dangling-target.db'), danglingLink);

    // Prefix-similar sibling directory: <tmpRoot>/project-evil
    const prefixSibling = path.join(tmpRoot, 'project-evil');
    fs.mkdirSync(prefixSibling, { recursive: true });

    const manager = new DatabaseManager({
      cwd,
      initialPaths: [],
      readonly: false,
      create: false,
      host: '127.0.0.1',
    });
    manager.init();

    // ../escape.db blocked
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: '../escape.db' }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Symlink dir escape blocked
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: 'link-out/escape.db' }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Dangling file symlink escape blocked
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: 'dangling.db' }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Prefix-similar sibling dir blocked
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: '../project-evil/escape.db' }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Loopback open of existing outside DB succeeds
    const meta = manager.selectDatabase({ action: 'open', path: outsideDb });
    assert.equal(meta.activePath, outsideDb);

    manager.closeAll();
  });

  it('forbids both open and create outside cwd on non-loopback host (0.0.0.0)', () => {
    const outsideDb = path.join(outsideDir, 'ext.db');
    const insideDb = path.join(cwd, 'inside.db');
    createValidSqliteFile(outsideDb);
    createValidSqliteFile(insideDb);

    const symlinkFile = path.join(cwd, 'sym-ext.db');
    fs.symlinkSync(outsideDb, symlinkFile);

    const manager = new DatabaseManager({
      cwd,
      initialPaths: [],
      readonly: false,
      create: false,
      host: '0.0.0.0',
    });
    manager.init();

    // Open outside cwd directly throws 403
    assert.throws(
      () => manager.selectDatabase({ action: 'open', path: outsideDb }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Open via symlink pointing outside cwd throws 403
    assert.throws(
      () => manager.selectDatabase({ action: 'open', path: symlinkFile }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Create outside cwd throws 403
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: '../escape.db' }),
      (err: unknown) => err instanceof ForbiddenError && err.status === 403,
    );

    // Open inside cwd succeeds
    const meta = manager.selectDatabase({ action: 'open', path: insideDb });
    assert.equal(meta.activePath, insideDb);

    manager.closeAll();
  });

  it('validates SQLite header (accepts 0-byte files, rejects non-SQLite files) and reports missing/existing conflicts', () => {
    const emptyDb = path.join(cwd, 'empty.db');
    const corruptDb = path.join(cwd, 'corrupt.db');
    fs.writeFileSync(emptyDb, '');
    fs.writeFileSync(corruptDb, 'not a sqlite database file at all');

    const manager = new DatabaseManager({
      cwd,
      initialPaths: [],
      readonly: false,
      create: false,
      host: '127.0.0.1',
    });
    manager.init();

    // Rejects corrupt non-SQLite file
    assert.throws(
      () => manager.selectDatabase({ action: 'open', path: corruptDb }),
      (err: unknown) => err instanceof HttpError && err.status === 400,
    );

    // Accepts 0-byte empty file
    const meta = manager.selectDatabase({ action: 'open', path: emptyDb });
    assert.equal(meta.activePath, emptyDb);

    // Rejects create when file already exists
    assert.throws(
      () => manager.selectDatabase({ action: 'create', path: emptyDb }),
      (err: unknown) => err instanceof HttpError && err.status === 409,
    );

    // Rejects open when file does not exist
    assert.throws(
      () => manager.selectDatabase({ action: 'open', path: 'missing.db' }),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );

    manager.closeAll();
  });

  it('handles explicit initialPaths with --create and rejects missing or corrupt explicit paths', () => {
    const missingPath = path.join(cwd, 'init-created.db');
    const corruptExplicit = path.join(cwd, 'bad-explicit.db');
    fs.writeFileSync(corruptExplicit, 'invalid header');

    // Missing explicit path fails when create=false
    const mNoCreate = new DatabaseManager({
      cwd,
      initialPaths: [missingPath],
      readonly: false,
      create: false,
      host: '127.0.0.1',
    });
    assert.throws(
      () => mNoCreate.init(),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );

    // Corrupt explicit path fails with 400
    const mCorrupt = new DatabaseManager({
      cwd,
      initialPaths: [corruptExplicit],
      readonly: false,
      create: false,
      host: '127.0.0.1',
    });
    assert.throws(
      () => mCorrupt.init(),
      (err: unknown) => err instanceof HttpError && err.status === 400,
    );

    // Missing explicit path succeeds when create=true and readonly=false
    const mCreate = new DatabaseManager({
      cwd,
      initialPaths: [missingPath],
      readonly: false,
      create: true,
      host: '127.0.0.1',
    });
    mCreate.init();
    assert.equal(mCreate.getActiveDb()?.path, missingPath);
    assert.ok(fs.existsSync(missingPath));
    mCreate.closeAll();
  });
});
