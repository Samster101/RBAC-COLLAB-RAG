/** Matches [n=N] anywhere in a filename or folder name. N must be a positive integer. */
const ORDER_TAG_RE = /\[n=(\d+)\]/;

/**
 * Extract the [n=N] order tag from a raw name and return both the
 * stripped name and the parsed order number.
 *
 * "Start here[n=1]" → { name: "Start here", orderNumber: 1 }
 * "Introduction"    → { name: "Introduction", orderNumber: null }
 */
export function extractOrderTag(raw: string): {
  name: string;
  orderNumber: number | null;
} {
  const match = ORDER_TAG_RE.exec(raw);
  if (!match) return { name: raw.trim(), orderNumber: null };
  return {
    name: raw.replace(match[0], '').trim(),
    orderNumber: parseInt(match[1], 10),
  };
}

/**
 * Append an [n=N] order tag to a name for use in export filenames.
 * Returns the name unchanged when orderNumber is null.
 *
 * ("Introduction", 2) → "Introduction[n=2]"
 * ("Introduction", null) → "Introduction"
 */
export function applyOrderTag(name: string, orderNumber: number | null): string {
  if (orderNumber === null) return name;
  return `${name}[n=${orderNumber}]`;
}
