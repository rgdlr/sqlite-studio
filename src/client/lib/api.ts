import type {
  CellValue,
  DbDiagnostics,
  DbMeta,
  RowsPage,
  RowsQuery,
  SchemaSnapshot,
  SqlStatementResult,
  TableAlterInput,
  TableCreateInput,
} from '../../shared/types.js';

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    const errObj = payload as { error?: string; code?: string } | null;
    throw new ApiError(
      res.status,
      errObj?.code ?? 'HTTP_ERROR',
      errObj?.error ?? `Request failed with status ${res.status}`,
    );
  }
  return payload as T;
}

export function getMeta(): Promise<DbMeta> {
  return requestJson<DbMeta>('/api/meta');
}

export function selectDatabase(
  action: 'switch' | 'open' | 'create',
  path: string,
): Promise<DbMeta> {
  return requestJson<DbMeta>('/api/databases/select', {
    method: 'POST',
    body: JSON.stringify({ action, path }),
  });
}

export function getSchema(includeInternal = false): Promise<SchemaSnapshot> {
  const qs = includeInternal ? '?includeInternal=true' : '';
  return requestJson<SchemaSnapshot>(`/api/schema${qs}`);
}

export function getRows(tableName: string, query: RowsQuery = {}): Promise<RowsPage> {
  const params = new URLSearchParams();
  if (query.page !== undefined) params.set('page', String(query.page));
  if (query.pageSize !== undefined) params.set('pageSize', String(query.pageSize));
  if (query.sortBy) params.set('sortBy', query.sortBy);
  if (query.sortDir) params.set('sortDir', query.sortDir);
  if (query.search) params.set('search', query.search);
  if (query.filters && query.filters.length > 0) {
    params.set('filters', JSON.stringify(query.filters));
  }
  const qs = params.toString();
  return requestJson<RowsPage>(
    `/api/tables/${encodeURIComponent(tableName)}/rows${qs ? `?${qs}` : ''}`,
  );
}

export function insertRow(
  tableName: string,
  values: Record<string, CellValue>,
): Promise<{ rowKey: Record<string, CellValue> }> {
  return requestJson(`/api/tables/${encodeURIComponent(tableName)}/rows`, {
    method: 'POST',
    body: JSON.stringify({ values }),
  });
}

export function updateRow(
  tableName: string,
  rowKey: Record<string, CellValue>,
  changes: Record<string, CellValue>,
): Promise<{ ok: boolean }> {
  return requestJson(`/api/tables/${encodeURIComponent(tableName)}/rows`, {
    method: 'PATCH',
    body: JSON.stringify({ rowKey, changes }),
  });
}

export function deleteRows(
  tableName: string,
  rowKeys: Array<Record<string, CellValue>>,
): Promise<{ deleted: number }> {
  return requestJson(`/api/tables/${encodeURIComponent(tableName)}/rows`, {
    method: 'DELETE',
    body: JSON.stringify({ rowKeys }),
  });
}

export function getBlobDownloadUrl(
  tableName: string,
  column: string,
  rowKey: Record<string, CellValue>,
): string {
  const params = new URLSearchParams({
    column,
    rowKey: JSON.stringify(rowKey),
  });
  return `/api/tables/${encodeURIComponent(tableName)}/blob?${params.toString()}`;
}

export function lookupFkRows(
  tableName: string,
  column: string,
  q = '',
): Promise<{ items: Array<{ value: CellValue; label: string }> }> {
  const params = new URLSearchParams({ column, q });
  return requestJson(
    `/api/tables/${encodeURIComponent(tableName)}/fk-lookup?${params.toString()}`,
  );
}

export function executeSql(
  sql: string,
  wrapInTransaction = false,
): Promise<{ results: SqlStatementResult[] }> {
  return requestJson('/api/query', {
    method: 'POST',
    body: JSON.stringify({ sql, wrapInTransaction }),
  });
}

export function createTable(
  input: TableCreateInput,
  preview = false,
): Promise<{ sql: string; executed: boolean }> {
  const qs = preview ? '?preview=true' : '';
  return requestJson(`/api/schema/tables${qs}`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function alterTable(
  tableName: string,
  input: TableAlterInput,
  preview = false,
): Promise<{ sql: string; executed: boolean; rebuilt: boolean }> {
  const qs = preview ? '?preview=true' : '';
  return requestJson(`/api/schema/tables/${encodeURIComponent(tableName)}${qs}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function dropObject(
  type: 'table' | 'view',
  name: string,
): Promise<{ sql: string }> {
  return requestJson(
    `/api/schema/tables/${encodeURIComponent(name)}?type=${encodeURIComponent(type)}`,
    { method: 'DELETE' },
  );
}

export function createIndex(input: {
  name: string;
  table: string;
  columns: string[];
  unique?: boolean;
  where?: string;
}): Promise<{ sql: string }> {
  return requestJson('/api/schema/indexes', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function dropIndex(name: string): Promise<{ sql: string }> {
  return requestJson(`/api/schema/indexes/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
}

export function createView(input: {
  name: string;
  selectSql: string;
  replace?: boolean;
}): Promise<{ sql: string }> {
  return requestJson('/api/schema/views', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function dropView(name: string): Promise<{ sql: string }> {
  return requestJson(`/api/schema/views/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
}

export function getExportTableUrl(
  tableName: string,
  format: 'csv' | 'json' | 'sql',
): string {
  return `/api/export/${encodeURIComponent(tableName)}?format=${encodeURIComponent(format)}`;
}

export async function exportQueryResult(
  columns: string[],
  rows: Array<Record<string, CellValue>>,
  format: 'csv' | 'json',
): Promise<Blob> {
  const res = await fetch('/api/export/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ columns, rows, format }),
  });
  if (!res.ok) {
    const errObj = (await res.json().catch(() => null)) as {
      error?: string;
      code?: string;
    } | null;
    throw new ApiError(
      res.status,
      errObj?.code ?? 'EXPORT_ERROR',
      errObj?.error ?? `Export failed with status ${res.status}`,
    );
  }
  return res.blob();
}

export function importData(
  tableName: string,
  payload: {
    format: 'csv' | 'json';
    content: string;
    createTable?: boolean;
    columnMap?: Record<string, string>;
    emptyStringAsNull?: boolean;
  },
): Promise<{ inserted: number; table: string }> {
  return requestJson(`/api/import/${encodeURIComponent(tableName)}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function getDiagnostics(): Promise<DbDiagnostics> {
  return requestJson<DbDiagnostics>('/api/info');
}

export type MaintenanceAction =
  | 'vacuum'
  | 'analyze'
  | 'integrity_check'
  | 'wal_checkpoint'
  | 'journal_wal'
  | 'journal_delete';

export function runMaintenance(
  action: MaintenanceAction,
): Promise<{ ok: boolean; detail: string }> {
  return requestJson('/api/maintenance', {
    method: 'POST',
    body: JSON.stringify({ action }),
  });
}
