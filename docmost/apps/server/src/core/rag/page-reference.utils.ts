export interface ReferenceablePage {
  title: string | null;
  slugId: string;
}

const PAGE_REFERENCE_RE = /&%([^\r\n]+?)%&/g;

export function resolvePageReferenceTokens(
  content: string,
  pages: ReferenceablePage[],
): string {
  const pageByTitle = new Map<string, ReferenceablePage>();
  for (const page of pages) {
    const title = page.title?.trim();
    if (title && !pageByTitle.has(title)) pageByTitle.set(title, page);
  }

  return content.replace(PAGE_REFERENCE_RE, (token, rawTitle: string) => {
    const title = rawTitle.trim();
    const page = pageByTitle.get(title);
    if (!page) return token;

    return `<a href="/p/${page.slugId}" data-internal="true">${escapeHtml(title)}</a>`;
  });
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  );
}
