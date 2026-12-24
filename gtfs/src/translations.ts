/**
 * translations.txt in the three layouts seen in Japanese feeds:
 *
 * - GTFS / GTFS-JP v3+: table_name, field_name, language, translation and
 *   either record_id (+ record_sub_id) or field_value;
 * - the old GTFS-JP v2 layout: trans_id (the Japanese text itself), lang,
 *   translation.
 *
 * Only language tags Buspilot can store (`private.is_i18n_text`) are kept.
 * `ja` entries are ignored: the Japanese text comes from the table itself.
 */
import type { CsvTable } from './csv.ts';

const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

export type Texts = Record<string, string>;

export class Translations {
  private readonly byRecord = new Map<string, Texts>();
  private readonly byValue = new Map<string, Texts>();
  private readonly legacy = new Map<string, Texts>();

  constructor(table: CsvTable | null) {
    if (!table) return;
    for (const r of table.rows) {
      const lang = r.language ?? r.lang ?? '';
      const text = r.translation ?? '';
      if (!LANG.test(lang) || lang === 'ja' || text === '') continue;
      if (r.trans_id !== undefined && r.table_name === undefined) {
        if (r.trans_id !== '') add(this.legacy, r.trans_id, lang, text);
        continue;
      }
      const t = r.table_name ?? '';
      const f = r.field_name ?? '';
      if (t === '' || f === '') continue;
      if (r.record_id) add(this.byRecord, `${t}\u0000${f}\u0000${r.record_id}\u0000${subId(t, r.record_sub_id ?? '')}`, lang, text);
      else if (r.field_value) add(this.byValue, `${t}\u0000${f}\u0000${r.field_value}`, lang, text);
    }
  }

  /** Translations of one field: by record id first, then by value, then the old layout. */
  of(table: string, field: string, recordId: string, value: string, recordSubId = ''): Texts {
    return {
      ...(this.legacy.get(value) ?? {}),
      ...(this.byValue.get(`${table}\u0000${field}\u0000${value}`) ?? {}),
      ...(this.byRecord.get(`${table}\u0000${field}\u0000${recordId}\u0000${recordSubId}`) ?? {}),
    };
  }

  /** The text in Japanese plus its translations, as Buspilot's i18n jsonb. */
  i18n(table: string, field: string, recordId: string, ja: string, recordSubId = ''): Texts {
    return { ja, ...this.of(table, field, recordId, ja, recordSubId) };
  }
}

/** A stop_sequence as a plain number, as stop_times.txt is read ("01" is 1). */
function subId(table: string, id: string): string {
  return table === 'stop_times' && /^\d+$/.test(id) ? String(Number(id)) : id;
}

function add(map: Map<string, Texts>, key: string, lang: string, text: string): void {
  const m = map.get(key) ?? {};
  m[lang] ??= text;
  map.set(key, m);
}
