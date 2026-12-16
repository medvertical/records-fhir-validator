export function interpolateMessageTemplate(
  template: string,
  params: Record<string, unknown>,
): string {
  const supplied = new Map<string, string>();
  for (const [key, value] of Object.entries(params)) {
    supplied.set(`{${key}}`, String(value ?? ''));
  }
  const cleanedTemplate = stripUnfilledTemplatePlaceholders(template, supplied);
  if (supplied.size === 0) return cleanedTemplate;

  const pattern = new RegExp([...supplied.keys()].map(escapeRegExp).join('|'), 'g');
  return cleanedTemplate.replace(pattern, match => supplied.get(match) ?? match);
}

/**
 * Drop placeholders no caller supplied before substituting parameter values, so
 * braces inside parameter values (e.g. UCUM annotations like `mm[Hg]{hg}`) are
 * never misread as template syntax or truncated.
 */
function stripUnfilledTemplatePlaceholders(
  template: string,
  supplied: ReadonlyMap<string, string>,
): string {
  const masked = template.replace(PLACEHOLDER_GLOBAL, match =>
    supplied.has(match) ? '_'.repeat(match.length) : match);
  if (!PLACEHOLDER.test(masked)) return template;

  const clauseMatch = DETAIL_CLAUSE_WITH_PLACEHOLDER.exec(masked);
  const withoutDetailClause = clauseMatch ? template.slice(0, clauseMatch.index) : template;
  const cleaned = withoutDetailClause
    .replace(PLACEHOLDER_GLOBAL, match => supplied.has(match) ? match : '')
    .replace(/\s{2,}/gu, ' ')
    .replace(/\s+([,.;:])/gu, '$1')
    .replace(/[\s,;:-]+$/u, '')
    .trim();

  return cleaned.length > 0 ? cleaned : template;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A trailing detail clause, introduced by ":" or " - ", that still holds a placeholder. */
const DETAIL_CLAUSE_WITH_PLACEHOLDER = /(?::|\s-)\s[^:]*\{[A-Za-z_]\w*\}.*$/u;
const PLACEHOLDER = /\{[A-Za-z_]\w*\}/u;
const PLACEHOLDER_GLOBAL = /\{[A-Za-z_]\w*\}/gu;
