import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type {
  CellValue,
  RowFilter,
  RowsQuery,
  TableAlterInput,
  TableCreateInput,
} from '../shared/types.js';
import {
  insertRow,
  lookupFkRows,
  queryRows,
  readBlobCell,
  updateRow,
  deleteRows,
  executeSql,
} from './crud.js';
import {
  DatabaseManager,
  ForbiddenError,
  HttpError,
  isLoopbackHost,
} from './db-registry.js';
import {
  alterTable,
  createIndex,
  createTable,
  createView,
  dropIndex,
  dropObject,
} from './ddl.js';
import {
  getDbDiagnostics,
  getSchemaSnapshot,
  runMaintenance,
  type MaintenanceAction,
} from './introspect.js';
import { exportQueryResult, exportTable, importData } from './transfer.js';

const MAX_BODY_BYTES = 25 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export interface StudioServerOptions {
  manager: DatabaseManager;
  clientDir: string;
  boundHost: string;
  boundPort: number;
}

function normalizeHostname(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isWildcardHost(host: string): boolean {
  const norm = normalizeHostname(host);
  return norm === '0.0.0.0' || norm === '::';
}

function parseHostHeader(rawHost: string): { hostname: string; port: number } | null {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/\\@?#]/.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
    if (!match) return null;
    const hostname = match[1];
    const port = match[2] ? Number(match[2]) : 80;
    if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    return { hostname, port };
  }

  const parts = trimmed.split(':');
  if (parts.length > 2) {
    return null;
  }
  const hostname = parts[0];
  if (!hostname) return null;
  if (parts.length === 1) {
    return { hostname, port: 80 };
  }
  if (!/^\d+$/.test(parts[1])) {
    return null;
  }
  const port = Number(parts[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { hostname, port };
}

function assertHostnameMatches(
  candidateHostname: string,
  expectedHostname: string,
  code: string,
  message: string,
): void {
  if (isLoopbackHost(expectedHostname)) {
    if (!isLoopbackHost(candidateHostname)) {
      throw new ForbiddenError(message, code);
    }
    return;
  }
  if (normalizeHostname(candidateHostname) !== normalizeHostname(expectedHostname)) {
    throw new ForbiddenError(message, code);
  }
}

function assertLocalCsrfGuard(
  req: http.IncomingMessage,
  boundHost: string,
  actualPort: number,
): void {
  const rawHost = req.headers.host;
  if (typeof rawHost !== 'string') {
    throw new ForbiddenError('Missing Host header', 'CSRF_FORBIDDEN');
  }

  const parsedHost = parseHostHeader(rawHost);
  if (!parsedHost || parsedHost.port !== actualPort) {
    throw new ForbiddenError('Host header does not match bound server address', 'CSRF_FORBIDDEN');
  }

  const wildcard = isWildcardHost(boundHost);
  if (!wildcard) {
    assertHostnameMatches(
      parsedHost.hostname,
      boundHost,
      'CSRF_FORBIDDEN',
      'Host header does not match bound host',
    );
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== 'string') {
      throw new ForbiddenError('Invalid Origin header', 'CSRF_FORBIDDEN');
    }
    let originUrl: URL;
    try {
      originUrl = new URL(rawOrigin);
    } catch {
      throw new ForbiddenError('Invalid Origin header', 'CSRF_FORBIDDEN');
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      throw new ForbiddenError('Unsupported Origin protocol', 'CSRF_FORBIDDEN');
    }
    const originPort = originUrl.port
      ? Number(originUrl.port)
      : originUrl.protocol === 'https:'
        ? 443
        : 80;
    if (originPort !== actualPort) {
      throw new ForbiddenError('Origin port mismatch', 'CSRF_FORBIDDEN');
    }

    const referenceHost = wildcard ? parsedHost.hostname : boundHost;
    assertHostnameMatches(
      originUrl.hostname,
      referenceHost,
      'CSRF_FORBIDDEN',
      'Origin host mismatch',
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      req.resume();
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 25 MB limit');
    }
  }

  const bodyBuf = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      req.resume();
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        fail(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 25 MB limit'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(new HttpError(400, 'REQUEST_ABORTED', 'Request aborted')));
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new HttpError(400, 'REQUEST_ABORTED', 'Request closed before body completed'));
      }
    });
  });

  const text = bodyBuf.toString('utf8');
  if (text.trim().length === 0) {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be a non-empty JSON object');
  }

  const parsed: unknown = JSON.parse(text);
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'INVALID_BODY', 'Request body must be a JSON object');
  }
  return parsed;
}

function requireActiveDb(manager: DatabaseManager) {
  const active = manager.getActiveDb();
  if (!active) {
    throw new HttpError(400, 'NO_ACTIVE_DB', 'No active database selected');
  }
  return active;
}

function assertWritable(manager: DatabaseManager): void {
  if (manager.getMeta().readonly) {
    throw new ForbiddenError(
      'Write operations are forbidden in --readonly mode',
      'READONLY_MODE',
    );
  }
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'INVALID_PATH', 'Invalid URL encoding in path parameter');
  }
}

function parseOptionalInt(raw: string | null, label: string): number | undefined {
  if (raw === null || raw === '') return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw new HttpError(400, 'INVALID_QUERY', `Invalid integer for "${label}": ${raw}`);
  }
  return Number(raw);
}

function parseRowsQuery(searchParams: URLSearchParams): RowsQuery {
  const page = parseOptionalInt(searchParams.get('page'), 'page');
  const pageSize = parseOptionalInt(searchParams.get('pageSize'), 'pageSize');
  const sortBy = searchParams.get('sortBy') ?? undefined;
  const rawSortDir = searchParams.get('sortDir');
  const sortDir =
    rawSortDir !== null && rawSortDir !== ''
      ? (rawSortDir as RowsQuery['sortDir'])
      : undefined;
  const search = searchParams.get('search') ?? undefined;

  let filters: RowFilter[] | undefined;
  const rawFilters = searchParams.get('filters');
  if (rawFilters !== null && rawFilters !== '') {
    const parsed: unknown = JSON.parse(rawFilters);
    if (!Array.isArray(parsed) || !parsed.every(isPlainObject)) {
      throw new HttpError(
        400,
        'INVALID_FILTER',
        'filters query parameter must be a JSON array of filter objects',
      );
    }
    filters = parsed as unknown as RowFilter[];
  }

  return { page, pageSize, sortBy, sortDir, search, filters };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, close = false): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-store',
  };
  if (close) {
    headers.Connection = 'close';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }

  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: err.message, code: err.code }, err.status === 413);
    return;
  }

  if (err instanceof SyntaxError) {
    sendJson(res, 400, { error: err.message, code: 'INVALID_JSON' });
    return;
  }

  const sqliteCode = (err as { code?: unknown } | null)?.code;
  if (sqliteCode === 'ERR_SQLITE_ERROR') {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 400, { error: message, code: 'SQLITE_ERROR' });
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  sendJson(res, 500, { error: message, code: 'INTERNAL_ERROR' });
}

function isPathInside(baseReal: string, targetReal: string): boolean {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

async function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  clientDir: string,
): Promise<void> {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }));
    return;
  }

  const rawUrlPath = (req.url ?? '/').split('?')[0];
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e|\\|%5c|%00|\0/i.test(rawUrlPath)) {
    throw new ForbiddenError('Path traversal is forbidden', 'FORBIDDEN');
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawUrlPath);
  } catch {
    throw new HttpError(400, 'INVALID_PATH', 'Invalid URL encoding');
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    throw new ForbiddenError('Invalid path characters', 'FORBIDDEN');
  }
  const segments = decodedPath.split('/');
  if (segments.includes('..')) {
    throw new ForbiddenError('Path traversal is forbidden', 'FORBIDDEN');
  }

  let clientDirReal: string;
  try {
    clientDirReal = fs.realpathSync(path.resolve(clientDir));
  } catch {
    throw new HttpError(404, 'NOT_FOUND', 'Client assets directory not found');
  }

  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(clientDirReal, relPath);
  if (!isPathInside(clientDirReal, candidate)) {
    throw new ForbiddenError('Path traversal is forbidden', 'FORBIDDEN');
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    throw new HttpError(404, 'NOT_FOUND', 'Static asset not found');
  }

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    throw new HttpError(404, 'NOT_FOUND', 'Static asset not found');
  }

  if (!isPathInside(clientDirReal, targetReal)) {
    throw new ForbiddenError('Symlink escapes client directory', 'FORBIDDEN');
  }

  if (lstat.isDirectory()) {
    const indexCandidate = path.join(targetReal, 'index.html');
    if (!fs.existsSync(indexCandidate)) {
      throw new HttpError(404, 'NOT_FOUND', 'Directory index not found');
    }
    targetReal = fs.realpathSync(indexCandidate);
    if (!isPathInside(clientDirReal, targetReal)) {
      throw new ForbiddenError('Symlink escapes client directory', 'FORBIDDEN');
    }
  }

  const stat = fs.statSync(targetReal);
  if (!stat.isFile()) {
    throw new HttpError(404, 'NOT_FOUND', 'Static asset not found');
  }

  const content = await fs.promises.readFile(targetReal);
  const ext = path.extname(targetReal).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.byteLength,
  });
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(content);
  }
}

async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  manager: DatabaseManager,
): Promise<void> {
  const method = req.method ?? 'GET';
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/api/meta') {
    sendJson(res, 200, manager.getMeta());
    return;
  }

  if (method === 'POST' && pathname === '/api/databases/select') {
    const body = await readJsonObject(req);
    const result = manager.selectDatabase({
      action: body.action as 'switch' | 'open' | 'create',
      path: body.path as string,
    });
    sendJson(res, 200, result);
    return;
  }

  if (method === 'GET' && pathname === '/api/schema') {
    const { db } = requireActiveDb(manager);
    const includeInternal = url.searchParams.get('includeInternal') === 'true';
    sendJson(res, 200, getSchemaSnapshot(db, includeInternal));
    return;
  }

  const rowsMatch = /^\/api\/tables\/([^/]+)\/rows$/.exec(pathname);
  if (rowsMatch) {
    const tableName = decodePathParam(rowsMatch[1]);
    if (method === 'GET') {
      const { db } = requireActiveDb(manager);
      const query = parseRowsQuery(url.searchParams);
      sendJson(res, 200, queryRows(db, tableName, query));
      return;
    }
    if (method === 'POST') {
      assertWritable(manager);
      const { db } = requireActiveDb(manager);
      const body = await readJsonObject(req);
      if (!isPlainObject(body.values)) {
        throw new HttpError(400, 'INVALID_BODY', 'Request body must include a "values" object');
      }
      sendJson(res, 200, insertRow(db, tableName, body.values));
      return;
    }
    if (method === 'PATCH') {
      assertWritable(manager);
      const { db } = requireActiveDb(manager);
      const body = await readJsonObject(req);
      if (!isPlainObject(body.rowKey) || !isPlainObject(body.changes)) {
        throw new HttpError(
          400,
          'INVALID_BODY',
          'Request body must include "rowKey" and "changes" objects',
        );
      }
      updateRow(db, tableName, body.rowKey, body.changes);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'DELETE') {
      assertWritable(manager);
      const { db } = requireActiveDb(manager);
      const body = await readJsonObject(req);
      if (!Array.isArray(body.rowKeys)) {
        throw new HttpError(400, 'INVALID_BODY', 'Request body must include a "rowKeys" array');
      }
      sendJson(
        res,
        200,
        deleteRows(db, tableName, body.rowKeys as Array<Record<string, unknown>>),
      );
      return;
    }
  }

  const blobMatch = /^\/api\/tables\/([^/]+)\/blob$/.exec(pathname);
  if (blobMatch && method === 'GET') {
    const tableName = decodePathParam(blobMatch[1]);
    const { db } = requireActiveDb(manager);
    const column = url.searchParams.get('column');
    if (!column) {
      throw new HttpError(400, 'INVALID_COLUMN', 'Query parameter "column" is required');
    }
    const rawRowKey = url.searchParams.get('rowKey');
    if (!rawRowKey) {
      throw new HttpError(400, 'INVALID_ROW_KEY', 'Query parameter "rowKey" is required');
    }
    const parsedKey: unknown = JSON.parse(rawRowKey);
    if (!isPlainObject(parsedKey)) {
      throw new HttpError(400, 'INVALID_ROW_KEY', 'Query parameter "rowKey" must be a JSON object');
    }
    const bytes = readBlobCell(db, tableName, column, parsedKey);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.byteLength,
      'Cache-Control': 'no-store',
    });
    res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return;
  }

  const fkMatch = /^\/api\/tables\/([^/]+)\/fk-lookup$/.exec(pathname);
  if (fkMatch && method === 'GET') {
    const tableName = decodePathParam(fkMatch[1]);
    const { db } = requireActiveDb(manager);
    const column = url.searchParams.get('column');
    if (!column) {
      throw new HttpError(400, 'INVALID_COLUMN', 'Query parameter "column" is required');
    }
    const q = url.searchParams.get('q') ?? '';
    sendJson(res, 200, { items: lookupFkRows(db, tableName, column, q) });
    return;
  }

  if (method === 'POST' && pathname === '/api/query') {
    const { db } = requireActiveDb(manager);
    const body = await readJsonObject(req);
    if (typeof body.sql !== 'string') {
      throw new HttpError(400, 'INVALID_BODY', 'Request body must include a "sql" string');
    }
    const results = executeSql(db, body.sql, {
      wrapInTransaction: Boolean(body.wrapInTransaction),
      readonly: manager.getMeta().readonly,
    });
    sendJson(res, 200, { results });
    return;
  }

  if (method === 'POST' && pathname === '/api/schema/tables') {
    assertWritable(manager);
    const { db } = requireActiveDb(manager);
    const preview = url.searchParams.get('preview') === 'true';
    const body = await readJsonObject(req);
    sendJson(res, 200, createTable(db, body as unknown as TableCreateInput, preview));
    return;
  }

  const schemaTableMatch = /^\/api\/schema\/tables\/([^/]+)$/.exec(pathname);
  if (schemaTableMatch) {
    const tableName = decodePathParam(schemaTableMatch[1]);
    if (method === 'PATCH') {
      assertWritable(manager);
      const { db } = requireActiveDb(manager);
      const preview = url.searchParams.get('preview') === 'true';
      const body = await readJsonObject(req);
      sendJson(
        res,
        200,
        alterTable(db, tableName, body as unknown as TableAlterInput, preview),
      );
      return;
    }
    if (method === 'DELETE') {
      assertWritable(manager);
      const { db } = requireActiveDb(manager);
      const objType = (url.searchParams.get('type') ?? 'table') as 'table' | 'view';
      sendJson(res, 200, dropObject(db, objType, tableName));
      return;
    }
  }

  if (method === 'POST' && pathname === '/api/schema/indexes') {
    assertWritable(manager);
    const { db } = requireActiveDb(manager);
    const body = await readJsonObject(req);
    sendJson(
      res,
      200,
      createIndex(db, {
        name: body.name as string,
        table: body.table as string,
        columns: body.columns as string[],
        unique: typeof body.unique === 'boolean' ? body.unique : undefined,
        where: typeof body.where === 'string' ? body.where : undefined,
      }),
    );
    return;
  }

  const schemaIndexMatch = /^\/api\/schema\/indexes\/([^/]+)$/.exec(pathname);
  if (schemaIndexMatch && method === 'DELETE') {
    assertWritable(manager);
    const { db } = requireActiveDb(manager);
    const indexName = decodePathParam(schemaIndexMatch[1]);
    sendJson(res, 200, dropIndex(db, indexName));
    return;
  }

  if (method === 'POST' && pathname === '/api/schema/views') {
    assertWritable(manager);
    const { db } = requireActiveDb(manager);
    const body = await readJsonObject(req);
    sendJson(
      res,
      200,
      createView(db, {
        name: body.name as string,
        selectSql: body.selectSql as string,
        replace: typeof body.replace === 'boolean' ? body.replace : undefined,
      }),
    );
    return;
  }

  const schemaViewMatch = /^\/api\/schema\/views\/([^/]+)$/.exec(pathname);
  if (schemaViewMatch && method === 'DELETE') {
    assertWritable(manager);
    const { db } = requireActiveDb(manager);
    const viewName = decodePathParam(schemaViewMatch[1]);
    sendJson(res, 200, dropObject(db, 'view', viewName));
    return;
  }

  if (method === 'POST' && pathname === '/api/export/query') {
    const body = await readJsonObject(req);
    if (
      !Array.isArray(body.columns) ||
      !body.columns.every((c) => typeof c === 'string') ||
      !Array.isArray(body.rows) ||
      !body.rows.every(isPlainObject)
    ) {
      throw new HttpError(
        400,
        'INVALID_BODY',
        'Request body must include "columns" (string[]) and "rows" (object[])',
      );
    }
    const format = body.format as 'csv' | 'json';
    const exported = exportQueryResult(
      body.columns as string[],
      body.rows as Array<Record<string, CellValue>>,
      format,
    );
    const bodyBuf = Buffer.from(exported.body, 'utf8');
    res.writeHead(200, {
      'Content-Type': exported.contentType,
      'Content-Disposition': `attachment; filename="query-result.${format}"`,
      'Content-Length': bodyBuf.byteLength,
      'Cache-Control': 'no-store',
    });
    res.end(bodyBuf);
    return;
  }

  const exportTableMatch = /^\/api\/export\/([^/]+)$/.exec(pathname);
  if (exportTableMatch && method === 'GET') {
    const tableName = decodePathParam(exportTableMatch[1]);
    const { db } = requireActiveDb(manager);
    const format = (url.searchParams.get('format') ?? 'csv') as 'csv' | 'json' | 'sql';
    const exported = exportTable(db, tableName, format);
    const bodyBuf = Buffer.from(exported.body, 'utf8');
    res.writeHead(200, {
      'Content-Type': exported.contentType,
      'Content-Disposition': `attachment; filename="${exported.filename}"`,
      'Content-Length': bodyBuf.byteLength,
      'Cache-Control': 'no-store',
    });
    res.end(bodyBuf);
    return;
  }

  const importMatch = /^\/api\/import\/([^/]+)$/.exec(pathname);
  if (importMatch && method === 'POST') {
    assertWritable(manager);
    const tableName = decodePathParam(importMatch[1]);
    const { db } = requireActiveDb(manager);
    const body = await readJsonObject(req);
    const result = importData(db, {
      targetTable: tableName,
      format: body.format as 'csv' | 'json',
      content: body.content as string,
      createTable: typeof body.createTable === 'boolean' ? body.createTable : undefined,
      columnMap: isPlainObject(body.columnMap)
        ? (body.columnMap as Record<string, string>)
        : undefined,
      emptyStringAsNull:
        typeof body.emptyStringAsNull === 'boolean' ? body.emptyStringAsNull : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (method === 'GET' && pathname === '/api/info') {
    const active = requireActiveDb(manager);
    sendJson(res, 200, getDbDiagnostics(active.db, active.path));
    return;
  }

  if (method === 'POST' && pathname === '/api/maintenance') {
    const { db } = requireActiveDb(manager);
    const body = await readJsonObject(req);
    const result = runMaintenance(
      db,
      body.action as MaintenanceAction,
      manager.getMeta().readonly,
    );
    sendJson(res, 200, result);
    return;
  }

  throw new HttpError(404, 'NOT_FOUND', `API endpoint not found: ${method} ${pathname}`);
}

/**
 * Create the SQLite Studio HTTP server with static asset serving,
 * Host/Origin CSRF protection, `--readonly` enforcement, body size caps, and REST routing.
 */
export function createStudioServer(opts: StudioServerOptions): http.Server {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const addr = server.address() as AddressInfo | null;
        const actualPort = addr?.port || opts.boundPort;

        let url: URL;
        try {
          url = new URL(req.url ?? '/', 'http://127.0.0.1');
        } catch {
          throw new HttpError(400, 'INVALID_URL', 'Malformed request URL');
        }

        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
          assertLocalCsrfGuard(req, opts.boundHost, actualPort);
          await handleApiRequest(req, res, url, opts.manager);
          return;
        }

        await serveStatic(req, res, opts.clientDir);
      } catch (err) {
        sendError(res, err);
      }
    })();
  });

  return server;
}
