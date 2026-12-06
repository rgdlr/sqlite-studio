export interface CsvPreviewResult {
  headers: string[];
  rows: string[][];
  totalRows: number;
}

/**
 * Parse RFC-4180 CSV text for client-side preview, extracting headers and up to `maxRows` data rows.
 */
export function parseCsvPreview(text: string, maxRows = 50): CsvPreviewResult {
  if (!text || text.trim().length === 0) {
    return { headers: [], rows: [], totalRows: 0 };
  }

  const parsedRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      row.push(field);
      field = '';
      parsedRows.push(row);
      row = [];
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    field += ch;
    i++;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    parsedRows.push(row);
  }

  while (
    parsedRows.length > 0 &&
    parsedRows[parsedRows.length - 1].length === 1 &&
    parsedRows[parsedRows.length - 1][0] === ''
  ) {
    parsedRows.pop();
  }

  if (parsedRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0 };
  }

  const headers = parsedRows[0];
  const dataRows = parsedRows.slice(1);
  return {
    headers,
    rows: dataRows.slice(0, Math.max(0, maxRows)),
    totalRows: dataRows.length,
  };
}
