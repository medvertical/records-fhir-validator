export function removeAsciiControlCharacters(value: string): string {
  return Array.from(value).filter((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint >= 0x20 && codePoint !== 0x7f;
  }).join('');
}

/**
 * Normalize a FHIR path for stable issue identity and grouping.
 *
 * Strips concrete array indexes, Records embedded-resource markers in Bundle
 * child paths, choice placeholders, and whitespace/control characters.
 */
export function normalizeCanonicalPath(path: string, maxLength: number = 256): { normalized: string; truncated: boolean } {
  let normalized = removeAsciiControlCharacters(path)
    .trim()
    .replace(/\/\*[^*]*\*\//g, '')
    .replace(/\[\d+\]/g, '')
    .replace(/\[x\]/gi, '')
    .replace(/\x60([^\x60]+)\x60/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase()
    .replace(/\s+/g, '');

  const truncated = normalized.length > maxLength;
  if (truncated) {
    normalized = normalized.substring(0, maxLength);
  }

  return { normalized, truncated };
}

/**
 * Normalize message text for stable signature computation.
 */
export function normalizeMessageText(text: string, maxLength: number = 512): { normalized: string; truncated: boolean } {
  let normalized = removeAsciiControlCharacters(
    text
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase(),
  );

  const truncated = normalized.length > maxLength;
  if (truncated) {
    normalized = normalized.substring(0, maxLength);
  }

  return { normalized, truncated };
}
