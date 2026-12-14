// CSV cells for report exports. Spreadsheet formula guard: text that starts with
// = + - @ tab or CR gets a leading apostrophe, so free text (IVR labels, agent notes,
// question texts) never runs as a formula when the file is opened in a spreadsheet.
export function csvCell(value) {
  let v = value ?? '';
  if (typeof v !== 'string') return v;
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Header line plus one line per row. */
export function toCsv(columns, rows) {
  const header = columns.join(',');
  const body = rows.map((r) => columns.map((c) => csvCell(r[c])).join(',')).join('\n');
  return `${header}\n${body}`;
}
