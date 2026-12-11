import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { parseSpreadsheetBuffer, rowsToCsv } from './spreadsheetReader';

describe('spreadsheetReader (Zero-Vulnerability OOXML & CSV)', () => {
  it('parses a real .xlsx archive with shared strings, inline strings, numbers, and sparse columns', async () => {
    const zip = new JSZip();
    zip.file(
      'xl/workbook.xml',
      '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ThermalData" sheetId="1" r:id="rId1"/></sheets></workbook>'
    );
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
    );
    zip.file(
      'xl/sharedStrings.xml',
      '<?xml version="1.0"?><sst><si><t>Parameter</t></si><si><t>Value &amp; Unit</t></si></sst>'
    );
    zip.file(
      'xl/worksheets/sheet1.xml',
      '<?xml version="1.0"?><worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>InletTemp</t></is></c><c r="C2"><v>350.5</v></c></row>' +
        '</sheetData></worksheet>'
    );
    const ab: ArrayBuffer = await zip.generateAsync({ type: 'arraybuffer' });
    const wb = await parseSpreadsheetBuffer(ab, 'xlsx');
    assert.deepEqual(wb.SheetNames, ['ThermalData']);
    assert.deepEqual(wb.Sheets.ThermalData, [
      ['Parameter', 'Value & Unit'],
      ['InletTemp', '', 350.5],
    ]);
    assert.equal(rowsToCsv(wb.Sheets.ThermalData), 'Parameter,Value & Unit\nInletTemp,,350.5');
  });

  it('parses RFC 4180 CSV with quoted commas and numbers', async () => {
    const csv = 'Name,Pressure_Pa\n"Wall, Hot",101325\nOutlet,0\n';
    const u8 = new TextEncoder().encode(csv);
    const ab = new ArrayBuffer(u8.byteLength);
    new Uint8Array(ab).set(u8);
    const wb = await parseSpreadsheetBuffer(ab, 'csv');
    assert.deepEqual(wb.Sheets.Sheet1, [
      ['Name', 'Pressure_Pa'],
      ['Wall, Hot', 101325],
      ['Outlet', 0],
    ]);
  });

  it('rejects legacy binary .xls honestly instead of faking output', async () => {
    await assert.rejects(
      () => parseSpreadsheetBuffer(new ArrayBuffer(16), 'xls'),
      /Legacy binary \.xls/
    );
  });
});
