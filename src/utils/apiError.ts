/**
 * Shared API response parsing and numeric matrix helpers used across workbench domain hooks.
 */

export const extractApiError = (body: any, fallback: string): string => {
  const source =
    body?.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)
      ? body.detail
      : body;
  const code = typeof source?.code === 'string' ? source.code : undefined;
  let message: string | undefined;
  if (typeof source?.error === 'string') {
    message = source.error;
  } else if (Array.isArray(source?.details)) {
    message = source.details
      .map((d: any) => {
        const path = Array.isArray(d?.loc)
          ? d.loc.filter((p: unknown) => p !== 'body').join('.')
          : '';
        return `${path ? `${path}: ` : ''}${d?.msg ?? JSON.stringify(d)}`;
      })
      .join('; ');
  } else if (typeof body?.detail === 'string') {
    message = body.detail;
  } else if (Array.isArray(body?.detail)) {
    message = body.detail.map((d: any) => d?.msg ?? JSON.stringify(d)).join('; ');
  }
  message = message || fallback;
  return code ? `[${code}] ${message}` : message;
};

export const readJson = async (response: Response): Promise<any> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

export const toRealTemperatureMatrix = (value: unknown): number[][] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((row): row is unknown[] => Array.isArray(row))) return undefined;
  const columnCount = value[0].length;
  if (columnCount === 0 || value.some((row) => row.length !== columnCount)) return undefined;
  const matrix = value.map((row) =>
    row.map((cell) => (typeof cell === 'number' ? cell : NaN)),
  );
  if (!matrix.some((row) => row.some((cell) => Number.isFinite(cell)))) return undefined;
  return matrix;
};
