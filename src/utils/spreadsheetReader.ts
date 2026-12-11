import JSZip from 'jszip';

export interface ParsedWorkbook {
  SheetNames: string[];
  Sheets: Record<string, (string | number)[][]>;
}

const MAX_SHEETS = 50;
const MAX_XML_CHARS = 25 * 1024 * 1024;
const MAX_ROWS_PER_SHEET = 100_000;

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

function parseAttr(tag: string, name: string): string | null {
  const rx = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = rx.exec(tag);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? '') : null;
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function coerceScalar(raw: string): string | number {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return raw;
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRx = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRx.exec(xml)) !== null) {
    const body = m[1];
    const parts: string[] = [];
    const tRx = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRx.exec(body)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  const rowRx = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRx.exec(xml)) !== null && rows.length < MAX_ROWS_PER_SHEET) {
    const rowArr: (string | number)[] = [];
    const cellRx = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm: RegExpExecArray | null;
    let nextCol = 0;
    while ((cm = cellRx.exec(rm[1])) !== null) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const ref = parseAttr(attrs, 'r');
      const colIdx = ref ? colRefToIndex(ref) : nextCol;
      nextCol = colIdx + 1;
      const cellType = parseAttr(attrs, 't') || '';

      let value: string | number = '';
      if (cellType === 'inlineStr') {
        const parts: string[] = [];
        const tRx = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRx.exec(body)) !== null) parts.push(decodeXmlEntities(tm[1]));
        value = parts.join('');
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        if (vm) {
          const rawVal = decodeXmlEntities(vm[1]);
          if (cellType === 's') {
            const si = Number.parseInt(rawVal, 10);
            value = Number.isFinite(si) && si >= 0 && si < sharedStrings.length ? sharedStrings[si] : '';
          } else if (cellType === 'b') {
            value = rawVal === '1' ? 'TRUE' : 'FALSE';
          } else if (cellType === 'str' || cellType === 'e') {
            value = rawVal;
          } else {
            value = coerceScalar(rawVal);
          }
        }
      }
      while (rowArr.length < colIdx) rowArr.push('');
      rowArr[colIdx] = value;
    }
    if (rowArr.some((v) => v !== '')) rows.push(rowArr);
  }
  return rows;
}

export function parseCsvText(text: string): (string | number)[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/, 1)[0] || '';
  const delim =
    (firstLine.split(';').length > firstLine.split(',').length && firstLine.includes(';'))
      ? ';'
      : (firstLine.split('\t').length > firstLine.split(',').length && firstLine.includes('\t'))
        ? '\t'
        : ',';

  const rows: (string | number)[][] = [];
  let row: (string | number)[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(coerceScalar(field));
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(coerceScalar(field));
      field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      if (rows.length >= MAX_ROWS_PER_SHEET) break;
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(coerceScalar(field));
    if (row.some((v) => v !== '')) rows.push(row);
  }
  return rows;
}

export function rowsToCsv(rows: (string | number)[][]): string {
  return rows
    .map((r) =>
      r
        .map((cell) => {
          const s = cell === null || cell === undefined ? '' : String(cell);
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(',')
    )
    .join('\n');
}

async function readZipTextBounded(zip: JSZip, entryPath: string): Promise<string> {
  const entry = zip.file(entryPath);
  if (!entry) return '';
  const text = await entry.async('string');
  if (text.length > MAX_XML_CHARS) {
    throw new Error(`Spreadsheet entry '${entryPath}' exceeds safe XML limit (${MAX_XML_CHARS} chars).`);
  }
  return text;
}

export async function parseSpreadsheetBuffer(buffer: ArrayBuffer, extension: string): Promise<ParsedWorkbook> {
  const ext = (extension || '').toLowerCase().replace(/^\./, '');
  if (ext === 'csv') {
    const text = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
    const rows = parseCsvText(text);
    return { SheetNames: ['Sheet1'], Sheets: { Sheet1: rows } };
  }
  if (ext === 'xls') {
    throw new Error('Legacy binary .xls (Office 97-2003) is disabled for security; please upload .xlsx or .csv.');
  }

  const zip = await JSZip.loadAsync(buffer);
  const sharedStringsXml = await readZipTextBounded(zip, 'xl/sharedStrings.xml');
  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];

  const relsXml = await readZipTextBounded(zip, 'xl/_rels/workbook.xml.rels');
  const relMap = new Map<string, string>();
  const relRx = /<Relationship\b([^>]*)\/?>/g;
  let relM: RegExpExecArray | null;
  while ((relM = relRx.exec(relsXml)) !== null) {
    const id = parseAttr(relM[1], 'Id');
    const target = parseAttr(relM[1], 'Target');
    if (id && target) {
      const normalized = target.replace(/^\/+/, '');
      relMap.set(id, normalized.startsWith('xl/') ? normalized : `xl/${normalized}`);
    }
  }

  const wbXml = await readZipTextBounded(zip, 'xl/workbook.xml');
  const sheetSpecs: { name: string; path: string }[] = [];
  const sheetRx = /<sheet\b([^>]*)\/?>/g;
  let sm: RegExpExecArray | null;
  let idx = 0;
  while ((sm = sheetRx.exec(wbXml)) !== null && sheetSpecs.length < MAX_SHEETS) {
    idx++;
    const name = parseAttr(sm[1], 'name') || `Sheet${idx}`;
    const rid = parseAttr(sm[1], 'r:id') || '';
    const path = relMap.get(rid) || `xl/worksheets/sheet${idx}.xml`;
    sheetSpecs.push({ name, path });
  }

  if (sheetSpecs.length === 0) {
    const fallback = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort()
      .slice(0, MAX_SHEETS);
    fallback.forEach((p, i) => sheetSpecs.push({ name: `Sheet${i + 1}`, path: p }));
  }

  const SheetNames: string[] = [];
  const Sheets: Record<string, (string | number)[][]> = {};
  for (const spec of sheetSpecs) {
    const wsXml = await readZipTextBounded(zip, spec.path);
    if (!wsXml) continue;
    SheetNames.push(spec.name);
    Sheets[spec.name] = parseWorksheetXml(wsXml, sharedStrings);
  }
  return { SheetNames, Sheets };
}
