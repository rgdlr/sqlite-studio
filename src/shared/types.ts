export interface SerializedBlob {
  __type: 'blob';
  byteLength: number;
  hexPreview: string;
  base64?: string;
}

export interface SerializedBigInt {
  __type: 'bigint';
  value: string;
}

export type CellValue =
  | string
  | number
  | boolean
  | null
  | SerializedBlob
  | SerializedBigInt;

export interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: boolean;
  dfltValue: string | null;
  pk: number;
  hidden: number;
}

export interface ForeignKeyInfo {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
  onUpdate: string;
  onDelete: string;
}

export interface IndexInfo {
  name: string;
  unique: boolean;
  origin: string;
  partial: boolean;
  columns: string[];
  sql: string | null;
}

export interface TriggerInfo {
  name: string;
  tableName: string;
  sql: string | null;
}

export interface TableSchema {
  name: string;
  type: 'table';
  sql: string | null;
  withoutRowid: boolean;
  strict: boolean;
  rowCount: number;
  columns: ColumnInfo[];
  foreignKeys: ForeignKeyInfo[];
  indexes: IndexInfo[];
  triggers: TriggerInfo[];
}

export interface ViewInfo {
  name: string;
  type: 'view';
  sql: string | null;
  columns: ColumnInfo[];
}

export interface SchemaSnapshot {
  tables: TableSchema[];
  views: ViewInfo[];
  triggers: TriggerInfo[];
}

export type FilterOperator =
  | '='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'LIKE'
  | 'NOT LIKE'
  | 'IS NULL'
  | 'IS NOT NULL'
  | 'IN';

export interface RowFilter {
  column: string;
  op: FilterOperator;
  value?: string | string[];
}

export interface RowsQuery {
  page?: number;
  pageSize?: number;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  search?: string;
  filters?: RowFilter[];
}

export interface RowsPage {
  columns: ColumnInfo[];
  rows: Array<{
    __rowKey: Record<string, CellValue>;
    cells: Record<string, CellValue>;
  }>;
  total: number;
  page: number;
  pageSize: number;
  rowIdMode: 'rowid' | 'pk' | 'none';
}

export interface SqlStatementResult {
  sql: string;
  columns: string[];
  rows: Array<Record<string, CellValue>>;
  changes: number;
  lastInsertRowid: number | SerializedBigInt | null;
  durationMs: number;
}

export interface ColumnDraft {
  name: string;
  originalName?: string;
  type: string;
  notnull?: boolean;
  dfltValue?: string | null;
  pk?: boolean;
  autoincrement?: boolean;
  unique?: boolean;
  check?: string | null;
  references?: {
    table: string;
    column: string;
    onUpdate?: string;
    onDelete?: string;
  } | null;
}

export interface TableCreateInput {
  name: string;
  columns: ColumnDraft[];
  withoutRowid?: boolean;
  strict?: boolean;
  checks?: string[];
}

export type TableAlterInput =
  | { action: 'renameTable'; newName: string }
  | { action: 'addColumn'; column: ColumnDraft }
  | { action: 'renameColumn'; oldName: string; newName: string }
  | { action: 'dropColumn'; columnName: string }
  | { action: 'alterColumn'; originalName: string; column: ColumnDraft }
  | {
      action: 'rebuild';
      newName?: string;
      columns: ColumnDraft[];
      withoutRowid?: boolean;
      strict?: boolean;
      checks?: string[];
    };

export interface DbEntry {
  path: string;
  name: string;
}

export interface DbMeta {
  activePath: string | null;
  databases: DbEntry[];
  readonly: boolean;
  cwd: string;
  sqliteVersion: string | null;
  nodeVersion: string;
}

export interface DbDiagnostics {
  path: string;
  fileSize: number;
  walSize: number | null;
  shmSize: number | null;
  journalMode: string;
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  encoding: string;
  foreignKeys: boolean;
  autoVacuum: number;
}
