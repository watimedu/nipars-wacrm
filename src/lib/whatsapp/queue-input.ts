import { parseInternationalPhone } from './phone-utils';

const PHONE_HEADERS = new Set([
  'phone',
  'mobile',
  'number',
  'contact',
  'whatsapp',
]);

export function normalizeCampaignPhone(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[+\d\s().-]+$/.test(value)) return null;
  const clean = value.trim();
  const digits = clean.replace(/\D/g, '');
  if (clean.startsWith('+')) {
    const phone = parseInternationalPhone(clean);
    return phone ? `+${phone}` : null;
  }
  if (/^03\d{9}$/.test(digits)) return `+92${digits.slice(1)}`;
  if (/^3\d{9}$/.test(digits)) return `+92${digits}`;
  const international = digits.startsWith('00') ? digits.slice(2) : digits;
  return /^[1-9]\d{9,14}$/.test(international) ? `+${international}` : null;
}

/** Read quoted commas, quoted newlines and doubled quotes in campaign CSVs. */
export function parseCampaignCsv(
  csv: string
): { phone: string; variables: string[] }[] | null {
  const text = csv.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && (char === ',' || char === '\n')) {
      record.push(field.trim());
      field = '';
      if (char === '\n') {
        if (record.some(Boolean)) records.push(record);
        record = [];
      }
    } else {
      field += char;
    }
  }
  if (quoted) return null;
  record.push(field.trim());
  if (record.some(Boolean)) records.push(record);

  const phoneIndex =
    records[0]?.findIndex((value) => PHONE_HEADERS.has(value.toLowerCase())) ??
    -1;
  const column = Math.max(0, phoneIndex);
  return records.slice(phoneIndex < 0 ? 0 : 1).map((row) => ({
    phone: row[column] ?? '',
    variables: row.slice(column + 1),
  }));
}
