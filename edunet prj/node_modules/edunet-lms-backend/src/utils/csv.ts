/** Escapes a single CSV field and neutralizes spreadsheet formula injection (=, +, -, @). */
export const escapeCsvCell = (value: unknown): string => {
  const raw = value == null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
};

export const buildCsv = (headers: string[], rows: Array<Array<unknown>>): string => {
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  return lines.join("\r\n") + "\r\n";
};
