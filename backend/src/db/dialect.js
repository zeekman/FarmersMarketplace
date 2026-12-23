/**
 * SQL fragments that differ between the PostgreSQL and SQLite adapters.
 * Values remain parameterized; these functions only return fixed SQL literals.
 */
function currentTimestamp(isPostgres) {
  return isPostgres ? 'NOW()' : "datetime('now')";
}

function sixMonthsAgo(isPostgres) {
  return isPostgres ? "NOW() - INTERVAL '6 months'" : "datetime('now', '-6 months')";
}

function monthBucket(column, isPostgres) {
  return isPostgres ? `TO_CHAR(${column}, 'YYYY-MM')` : `strftime('%Y-%m', ${column})`;
}

// Private-use characters that delimit matches in a snippet until it is escaped.
const MATCH_START = '\uE000';
const MATCH_END = '\uE001';

const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

/**
 * Translate web-search syntax (words, "phrases", OR, -exclusions) to an FTS5
 * expression, mirroring websearch_to_tsquery. Every term is quoted, so user
 * input can never be read as FTS5 syntax. Returns null if nothing is searchable.
 */
function toFtsMatch(query) {
  const groups = [{ include: [], exclude: [] }];
  for (const [, minus, phrase, word] of query.matchAll(/(-?)(?:"([^"]*)"?|([^\s"]+))/g)) {
    if (!minus && word && word.toLowerCase() === 'or') {
      groups.push({ include: [], exclude: [] });
      continue;
    }
    const term = phrase ?? word;
    if (!/[\p{L}\p{N}]/u.test(term)) continue;
    groups.at(-1)[minus ? 'exclude' : 'include'].push(`"${term}"`);
  }
  // FTS5's NOT is binary, so a group made only of exclusions cannot be expressed.
  return (
    groups
      .filter(({ include }) => include.length > 0)
      .map(({ include, exclude }) =>
        [`(${include.join(' AND ')})`, ...exclude].join(' NOT ')
      )
      .map((group) => `(${group})`)
      .join(' OR ') || null
  );
}

/**
 * Full-text product search against `products p` (migration 043).
 *
 * @param {boolean} isPostgres
 * @param {string} query - raw user input
 * @param {string} param - placeholder that `value` will be bound to, e.g. '$3'
 * @param {string} [lang] - UI locale (en, sw, ar); Arabic script is auto-detected
 * @returns {{ join, condition, value, score, pageSnippet, snippet }}
 *   join/condition filter products; score is lowest for the best match; pageSnippet is
 *   an extra column for the paginated `page` subquery and snippet is the final
 *   snippet expression selected alongside it.
 */
function productSearch(isPostgres, query, param, lang) {
  if (!isPostgres) {
    const match = toFtsMatch(query);
    return {
      join: 'JOIN products_fts ON products_fts.rowid = p.id',
      // An empty FTS5 string matches nothing
      condition: `products_fts MATCH ${param}`,
      value: match ?? '""',
      score: 'bm25(products_fts, 10.0, 4.0, 2.0, 1.0)',
      pageSnippet: `, snippet(products_fts, -1, '${MATCH_START}', '${MATCH_END}', '…', 24) AS search_snippet`,
      snippet: 'page.search_snippet',
    };
  }

  const language = String(lang || '').toLowerCase().split(/[-_]/)[0];
  const config = language === 'ar' || ARABIC_SCRIPT.test(query) ? 'arabic' : 'english';
  let tsquery = `websearch_to_tsquery('${config}', ${param})`;
  // Swahili has no stemmer: match words as written, plus English stems because
  // Swahili-speaking buyers also search listings written in English.
  if (language === 'sw' && config === 'english') {
    tsquery = `(websearch_to_tsquery('simple', ${param}) || ${tsquery})`;
  }
  return {
    join: '',
    condition: `p.search_vector @@ ${tsquery}`,
    value: query,
    score: `-ts_rank(p.search_vector, ${tsquery})`,
    pageSnippet: '',
    snippet: `ts_headline('${config}', concat_ws(' · ', p.name, p.description, p.category, p.farm_name), ${tsquery},
              'StartSel=${MATCH_START}, StopSel=${MATCH_END}, MaxWords=24, MinWords=8')`,
  };
}

/** Escape a raw snippet and turn its match delimiters into <mark> tags. */
function snippetToHtml(snippet) {
  if (snippet === null || snippet === undefined) return null;
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(snippet)
    .replace(/[&<>"']/g, (char) => entities[char])
    .replaceAll(MATCH_START, '<mark>')
    .replaceAll(MATCH_END, '</mark>');
}

module.exports = {
  currentTimestamp,
  sixMonthsAgo,
  monthBucket,
  productSearch,
  snippetToHtml,
};
