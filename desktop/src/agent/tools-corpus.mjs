// Corpus IDs are meaningful only inside the selected read-only Lance table.
import { Type } from 'typebox';
import { zapiskiFetch } from './tools-zapiski.mjs';

const filters = {
  q: Type.Optional(Type.String({ description: 'Literal substring in title or body, ignoring case and accents' })),
  newspaper: Type.Optional(Type.String({ description: 'Publication code from the selected source' })),
  language: Type.Optional(Type.Union([Type.Literal('fr'), Type.Literal('ar')])),
  from: Type.Optional(Type.Integer({ description: 'Inclusive first year' })),
  to: Type.Optional(Type.Integer({ description: 'Inclusive last year' })),
  start: Type.Optional(Type.String({ description: 'Inclusive date YYYY-MM-DD' })),
  end: Type.Optional(Type.String({ description: 'Inclusive date YYYY-MM-DD' })),
  issue_id: Type.Optional(Type.String()),
};
const result = (data, details = {}) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details });

export function corpusTools({ baseUrl, contextChars, getCorpus }) {
  function tool(name, description, fields, run) {
    return {
      name, description, label: name.replaceAll('_', ' '),
      parameters: Type.Object(fields, { additionalProperties: false }),
      async execute(_id, args) {
        try {
          const key = getCorpus?.()?.key;
          if (!/^(press|[a-f0-9]{20})$/.test(key)) throw Error('Choose a corpus in Write first.');
          const params = new URLSearchParams();
          for (const [k, v] of Object.entries(args)) {
            if (!Object.hasOwn(fields, k)) throw Error('Unknown parameter ' + k);
            if (key !== 'press' && !['q', 'id', 'offset'].includes(k)) throw Error('This corpus supports keyword search only.');
            params.set(k, v);
          }
          const fetchRows = () => zapiskiFetch(baseUrl, '/api/corpora/' + key + '?' + params);
          return await run(key, params, fetchRows);
        } catch (e) { return { content: [{ type: 'text', text: 'Error: ' + e.message }], details: {} }; }
      },
    };
  }
  return [
    tool('corpus_summary', 'Count matching records across the full selection. records is the denominator before q. Press defaults to retained articles and supports grouping and date filters. Other corpora support q only.', {
      ...filters, group: Type.Optional(Type.Union(['publication', 'year', 'language'].map(v => Type.Literal(v)))),
    }, async (source, params, fetchRows) => {
      const selection = Object.fromEntries(params);
      params.set('summary', '1');
      return result({ source, selection, ...await fetchRows() });
    }),
    tool('corpus_search', 'Find examples in the selected corpus. Up to 40 excerpts with stable IDs, in archive order. Press filters apply to retained articles. Other corpora support q and offset only.', {
      ...filters, offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, async (source, params, fetchRows) => {
      const { total, items } = await fetchRows();
      return result({ source, total, items: items.map(({ total, ...record }) => record) });
    }),
    tool('corpus_get', 'Retrieve original text and metadata by exact ID from the selected corpus. Use the returned reference only for an individual example.', {
      id: Type.String({ minLength: 1 }),
    }, async (source, params, fetchRows) => {
      const id = params.get('id');
      if (!id) throw Error('A record ID is required.');
      const row = await fetchRows();
      if (row.id !== id || typeof row.text !== 'string') throw Error('Could not verify the record ID.');
      if (row.text.length > contextChars) throw Error('Record exceeds the model context. Open it in Reader.');
      return result({ ...row, reference: 'corpus:' + source + ':' + id }, { passageText: row.text });
    }),
  ];
}
