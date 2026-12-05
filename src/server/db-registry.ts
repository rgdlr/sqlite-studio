import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DbMeta } from '../shared/types.js';

const SQLITE_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);
const PREFERRED_DISCOVERY_DIRS = new Set(['data', 'db', 'database', 'prisma', 'drizzle']);
const MAX_DISCOVERY_DEPTH = 2;
const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d\d?)\.(?:25[0-5]|2[0-4]\d|1?\d\d?)\.(?:25[0-5]|2[0-4]\d|1?\d\d?)$/;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export class ForbiddenError extends HttpError {
  constructor(message: string, code = 'FORBIDDEN') {
    super(403, code, message);
    this.name = 'ForbiddenError';
  }
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1' || normalized === '::ffff:127.0.0.1') {
    return true;
  }
  return IPV4_LOOPBACK_RE.test(normalized);
}

interface DiscoveredCandidate {
  filePath: string;
  depth: number;
  preferred: boolean;
}

export function discoverDatabases(cwd: string): string[] {
  const root = path.resolve(cwd);
  const candidates: DiscoveredCandidate[] = [];

  function scan(dir: string, depth: number, inPreferredSubdir: boolean): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (depth < MAX_DISCOVERY_DEPTH) {
          const nextPreferred =
            inPreferredSubdir || (depth === 0 && PREFERRED_DISCOVERY_DIRS.has(entry.name));
          scan(fullPath, depth + 1, nextPreferred);
        }
        continue;
      }

      if (!isRegularFile(entry, fullPath)) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (SQLITE_EXTENSIONS.has(ext)) {
        candidates.push({
          filePath: fullPath,
          depth,
          preferred: depth === 0 || inPreferredSubdir,
        });
      }
    }
  }

  scan(root, 0, false);

  candidates.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    return a.filePath.localeCompare(b.filePath);
  });

  return candidates.map((c) => c.filePath);
}

function isRegularFile(entry: fs.Dirent, fullPath: string): boolean {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(fullPath).isFile();
  } catch {
    return false;
  }
}

function isPathInside(baseReal: string, targetReal: string): boolean {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function safeLstat(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function assertContainedInCwd(cwdReal: string, targetPath: string, message: string): void {
  const lstat = safeLstat(targetPath);
  if (lstat) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(targetPath);
    } catch {
      // Dangling symlink or unresolvable link target
      throw new ForbiddenError(message, 'PATH_OUTSIDE_CWD');
    }
    if (!isPathInside(cwdReal, realTarget)) {
      throw new ForbiddenError(message, 'PATH_OUTSIDE_CWD');
    }
  }

  // Walk up to nearest existing ancestor so symlinked/escaped ancestors return 403
  let current = path.dirname(targetPath);
  while (true) {
    if (fs.existsSync(current)) {
      let realAncestor: string;
      try {
        realAncestor = fs.realpathSync(current);
      } catch {
        throw new ForbiddenError(message, 'PATH_OUTSIDE_CWD');
      }
      if (!isPathInside(cwdReal, realAncestor)) {
        throw new ForbiddenError(message, 'PATH_OUTSIDE_CWD');
      }
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function validateSqliteFile(filePath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new HttpError(404, 'DB_NOT_FOUND', `Database file not found: ${filePath}`);
    }
    throw new HttpError(400, 'INVALID_PATH', `Cannot access database file: ${filePath}`);
  }

  if (!stat.isFile()) {
    throw new HttpError(400, 'NOT_A_FILE', `Path is not a file: ${filePath}`);
  }

  if (stat.size === 0) return;
  if (stat.size < SQLITE_MAGIC_HEADER.length) {
    throw new HttpError(400, 'INVALID_SQLITE_FILE', `File is not a valid SQLite database: ${filePath}`);
  }

  const buf = Buffer.alloc(SQLITE_MAGIC_HEADER.length);
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytesRead = fs.readSync(fd, buf, 0, SQLITE_MAGIC_HEADER.length, 0);
    if (bytesRead < SQLITE_MAGIC_HEADER.length || !buf.equals(SQLITE_MAGIC_HEADER)) {
      throw new HttpError(400, 'INVALID_SQLITE_FILE', `File is not a valid SQLite database: ${filePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function openSqliteConnection(filePath: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(filePath, { readOnly });
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

function readSqliteVersion(db: DatabaseSync): string {
  const row = db.prepare('SELECT sqlite_version() AS version').get() as { version: string };
  return row.version;
}

export interface DatabaseManagerOptions {
  cwd: string;
  initialPaths: string[];
  readonly: boolean;
  create: boolean;
  host: string;
}

export class DatabaseManager {
  readonly cwd: string;
  private readonly cwdReal: string;
  private readonly initialPaths: string[];
  private readonly readonly: boolean;
  private readonly create: boolean;
  private readonly host: string;
  private registeredPaths: string[] = [];
  private connections = new Map<string, DatabaseSync>();
  private activePath: string | null = null;
  private sqliteVersion: string | null = null;

  constructor(opts: DatabaseManagerOptions) {
    this.cwd = path.resolve(opts.cwd);
    this.cwdReal = fs.realpathSync(this.cwd);
    this.initialPaths = opts.initialPaths;
    this.readonly = opts.readonly;
    this.create = opts.create;
    this.host = opts.host;
  }

  init(): void {
    try {
      if (this.initialPaths.length > 0) {
        for (const rawPath of this.initialPaths) {
          const resolved = path.resolve(this.cwd, rawPath);
          if (fs.existsSync(resolved)) {
            validateSqliteFile(resolved);
          } else {
            if (!this.create || this.readonly) {
              throw new HttpError(404, 'DB_NOT_FOUND', `Database file not found: ${resolved}`);
            }
            const parentDir = path.dirname(resolved);
            if (!fs.existsSync(parentDir)) {
              throw new HttpError(400, 'INVALID_PATH', `Parent directory does not exist: ${parentDir}`);
            }
            const db = openSqliteConnection(resolved, false);
            this.connections.set(resolved, db);
          }
          this.registerPath(resolved);
        }

        if (this.registeredPaths.length > 0) {
          this.activatePath(this.registeredPaths[0]);
        }
        return;
      }

      const discovered = discoverDatabases(this.cwd);
      for (const p of discovered) {
        try {
          validateSqliteFile(p);
          this.registerPath(p);
        } catch {
          // Ignore non-SQLite or unreadable files found during auto-discovery
        }
      }
      if (this.registeredPaths.length > 0) {
        this.activatePath(this.registeredPaths[0]);
      }
    } catch (err) {
      this.closeAll();
      throw err;
    }
  }

  getActiveDb(): { path: string; db: DatabaseSync } | null {
    if (!this.activePath) return null;
    const db = this.connections.get(this.activePath);
    if (!db) return null;
    return { path: this.activePath, db };
  }

  getMeta(): DbMeta {
    return {
      activePath: this.activePath,
      databases: this.registeredPaths.map((p) => ({
        path: p,
        name: path.basename(p),
      })),
      readonly: this.readonly,
      cwd: this.cwd,
      sqliteVersion: this.activePath ? this.sqliteVersion : null,
      nodeVersion: process.versions.node,
    };
  }

  selectDatabase(req: { action: 'switch' | 'open' | 'create'; path: string }): DbMeta {
    if (typeof req.path !== 'string' || req.path.trim() === '' || req.path.includes('\0')) {
      throw new HttpError(400, 'INVALID_PATH', 'Database path must be a non-empty valid path');
    }

    const resolved = path.resolve(this.cwd, req.path);

    switch (req.action) {
      case 'switch': {
        const registered = this.findRegisteredPath(resolved);
        if (!registered) {
          if (this.readonly) {
            throw new ForbiddenError(
              'Switching to unregistered databases is forbidden in --readonly mode',
              'READONLY_MODE',
            );
          }
          throw new HttpError(404, 'DB_NOT_FOUND', `Database is not registered: ${resolved}`);
        }
        this.activatePath(registered);
        return this.getMeta();
      }

      case 'open': {
        if (this.readonly) {
          throw new ForbiddenError(
            'Opening unregistered database paths is forbidden in --readonly mode',
            'READONLY_MODE',
          );
        }
        if (!isLoopbackHost(this.host)) {
          assertContainedInCwd(
            this.cwdReal,
            resolved,
            'Opening databases outside the working directory is forbidden on non-loopback hosts',
          );
        }
        validateSqliteFile(resolved);
        const existing = this.findRegisteredPath(resolved);
        const target = existing ?? resolved;
        this.activatePath(target);
        if (!existing) {
          this.registerPath(target);
        }
        return this.getMeta();
      }

      case 'create': {
        if (this.readonly) {
          throw new ForbiddenError(
            'Creating databases is forbidden in --readonly mode',
            'READONLY_MODE',
          );
        }
        assertContainedInCwd(
          this.cwdReal,
          resolved,
          'Creating databases outside the working directory is forbidden',
        );
        if (safeLstat(resolved) !== null) {
          throw new HttpError(409, 'DB_ALREADY_EXISTS', `Database file already exists: ${resolved}`);
        }
        const parentDir = path.dirname(resolved);
        if (!fs.existsSync(parentDir)) {
          throw new HttpError(400, 'INVALID_PATH', `Parent directory does not exist: ${parentDir}`);
        }
        this.activatePath(resolved);
        this.registerPath(resolved);
        return this.getMeta();
      }

      default:
        throw new HttpError(
          400,
          'INVALID_ACTION',
          `Unsupported database action: ${String((req as { action: unknown }).action)}`,
        );
    }
  }

  closeAll(): void {
    for (const db of this.connections.values()) {
      try {
        db.close();
      } catch {
        // Ignore close errors during shutdown
      }
    }
    this.connections.clear();
    this.activePath = null;
    this.sqliteVersion = null;
  }

  private findRegisteredPath(resolved: string): string | null {
    if (this.registeredPaths.includes(resolved)) return resolved;
    let targetReal: string | null = null;
    try {
      targetReal = fs.realpathSync(resolved);
    } catch {
      return null;
    }
    for (const candidate of this.registeredPaths) {
      try {
        if (fs.realpathSync(candidate) === targetReal) {
          return candidate;
        }
      } catch {
        // Ignore unresolvable candidate
      }
    }
    return null;
  }

  private registerPath(resolved: string): string {
    const existing = this.findRegisteredPath(resolved);
    if (existing) return existing;
    this.registeredPaths.push(resolved);
    return resolved;
  }

  private activatePath(registeredPath: string): void {
    let db = this.connections.get(registeredPath);
    if (!db) {
      if (fs.existsSync(registeredPath)) {
        validateSqliteFile(registeredPath);
      }
      db = openSqliteConnection(registeredPath, this.readonly);
      this.connections.set(registeredPath, db);
    }
    this.activePath = registeredPath;
    if (!this.sqliteVersion) {
      this.sqliteVersion = readSqliteVersion(db);
    }
  }
}
