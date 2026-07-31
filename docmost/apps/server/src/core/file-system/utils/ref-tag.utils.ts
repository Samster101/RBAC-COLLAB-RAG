// Matches [##r], [##r,n=N], and the legacy scaffold-root form [##r,v=<uuid>]
const REF_TAG_RE = /\[##r(?:,n=(\d+))?(?:,v=([\w-]+))?\]/;

export function extractRefTag(raw: string): {
  name: string;
  isRef: boolean;
  orderNumber: number | null;
  /** Populated only for the legacy scaffold-root tag format [##r,v=<uuid>]. */
  scaffoldVersion: string | null;
} {
  const match = REF_TAG_RE.exec(raw);
  if (!match) return { name: raw.trim(), isRef: false, orderNumber: null, scaffoldVersion: null };
  return {
    name: raw.replace(match[0], '').trim(),
    isRef: true,
    orderNumber: match[1] !== undefined ? parseInt(match[1], 10) : null,
    scaffoldVersion: match[2] ?? null,
  };
}

export function applyRefTag(name: string, orderNumber: number | null): string {
  if (orderNumber !== null) return `${name}[##r,n=${orderNumber}]`;
  return `${name}[##r]`;
}

