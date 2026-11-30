/**
 * Minimal delimited-text parser: `delimiter`-separated fields, optionally wrapped in `quote`
 * (a doubled quote inside a quoted field is a literal quote). FHWA's NBI delimited files use
 * a comma delimiter and a single-quote text qualifier.
 */
export function parseDelimited(text: string, delimiter = ',', quote = "'"): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === quote) {
        if (text[i + 1] === quote) {
          field += quote;
          i += 2;
          continue;
        }
        quoted = false;
      } else field += c;
      i++;
      continue;
    }
    if (c === quote && field === '') quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
    i++;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Rows as header-keyed objects. */
export function parseTable(text: string, delimiter = ',', quote = "'"): Array<Record<string, string>> {
  const [header, ...rows] = parseDelimited(text, delimiter, quote);
  if (!header) return [];
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}
