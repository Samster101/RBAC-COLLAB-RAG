import * as JSZip from 'jszip';
import { FileSystemScaffoldParserService } from './file-system-scaffold-parser.service';
import { NodeType } from '../types/file-system.types';

describe('FileSystemScaffoldParserService', () => {
  let service: FileSystemScaffoldParserService;

  beforeEach(() => {
    service = new FileSystemScaffoldParserService();
  });

  it('preserves .pdf paths for referenced PDF stubs', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip
      .folder('Getting Started')!
      .file(
        'Getting Started[##r].txt',
        ['fs_node_id: node-id', `node_type: ${NodeType.PAGE_PDF}`].join('\n'),
      );

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await service.parse(buffer);

    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'Getting Started/Getting Started.pdf',
          name: 'Getting Started',
          nodeType: NodeType.PAGE_PDF,
          existingNodeId: 'node-id',
        }),
      ]),
    );
  });

  it('treats contents.txt as scaffold metadata rather than a page', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip.file('contents.txt', 'Introduction - ref: &%Introduction%&\n');

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const result = await service.parse(buffer);

    expect(result.scaffoldVersion).toBe('version-id');
    expect(result.entries).toEqual([]);
  });

  it('strips standalone order tags from new PDF names and paths', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip.file('troubleshooting[n=2].pdf', Buffer.from('%PDF-1.4\n'));

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await service.parse(buffer);

    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'troubleshooting.pdf',
          name: 'troubleshooting',
          orderNumber: 2,
          nodeType: NodeType.PDF,
        }),
      ]),
    );
  });

  it('strips standalone order tags from folder paths', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip.folder('Core Concepts[n=1]')!.file('Data Flow[n=3].pdf', Buffer.from('%PDF-1.4\n'));

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await service.parse(buffer);

    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'Core Concepts',
          name: 'Core Concepts',
          orderNumber: 1,
          nodeType: NodeType.FOLDER,
        }),
        expect.objectContaining({
          path: 'Core Concepts/Data Flow.pdf',
          name: 'Data Flow',
          orderNumber: 3,
          nodeType: NodeType.PDF,
          parentPath: 'Core Concepts',
        }),
      ]),
    );
  });

  it('ignores macOS AppleDouble metadata entries in scaffold zips', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip.file('.__scaffold_version', Buffer.from('metadata'));
    zip.file('._Core Concepts[##r,n=1]', Buffer.from('metadata'));
    zip.file('__MACOSX/._Architecture[##r,n=1]', Buffer.from('metadata'));
    zip.folder('Core Concepts[##r,n=1]')!.file(
      'Core Concepts[##r,n=1].txt',
      ['fs_node_id: node-id', `node_type: ${NodeType.PAGE_PDF}`].join('\n'),
    );

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await service.parse(buffer);

    expect(result.scaffoldVersion).toBe('version-id');
    expect(result.entries).toEqual([
      expect.objectContaining({
        path: 'Core Concepts',
        nodeType: NodeType.FOLDER,
      }),
      expect.objectContaining({
        path: 'Core Concepts/Core Concepts.pdf',
        existingNodeId: 'node-id',
        nodeType: NodeType.PAGE_PDF,
      }),
    ]);
  });

  it('upgrades synthetic folder ancestors with later directory order tags', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip.file('Reference[n=4]/Manual.pdf', Buffer.from('%PDF-1.4\n'));
    zip.folder('Reference[n=4]');

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await service.parse(buffer);

    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'Reference',
          name: 'Reference',
          orderNumber: 4,
          nodeType: NodeType.FOLDER,
        }),
      ]),
    );
  });

  it('maps a page stub inside its same-named folder back to the page path', async () => {
    const zip = new JSZip();
    zip.file('_scaffold_version', 'version-id');
    zip.folder('Appendix[##r,n=2]')!.file(
      'Appendix[##r,n=2].txt',
      [
        'fs_node_id: page-node',
        `node_type: ${NodeType.PAGE}`,
        'docmost_page_id: page-id',
      ].join('\n'),
    );

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await service.parse(buffer);

    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'Appendix',
          name: 'Appendix',
          orderNumber: 2,
          nodeType: NodeType.FOLDER,
        }),
        expect.objectContaining({
          path: 'Appendix',
          name: 'Appendix',
          orderNumber: 2,
          nodeType: NodeType.PAGE,
          existingNodeId: 'page-node',
          existingDocmostPageId: 'page-id',
          depth: 0,
          parentPath: null,
        }),
      ]),
    );
  });
});
