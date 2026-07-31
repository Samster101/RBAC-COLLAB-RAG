import { resolvePageReferenceTokens } from './page-reference.utils';

describe('resolvePageReferenceTokens', () => {
  const pages = [
    { title: 'Introduction', slugId: 'intro123' },
    { title: 'Safety & Setup', slugId: 'safe456' },
  ];

  it('converts a page reference token into a Docmost internal link', () => {
    expect(resolvePageReferenceTokens('- &%Introduction%&', pages)).toBe(
      '- <a href="/p/intro123" data-internal="true">Introduction</a>',
    );
  });

  it('escapes link text and leaves unknown references unchanged', () => {
    expect(
      resolvePageReferenceTokens('&%Safety & Setup%&\n&%Missing Page%&', pages),
    ).toBe(
      '<a href="/p/safe456" data-internal="true">Safety &amp; Setup</a>\n&%Missing Page%&',
    );
  });
});
