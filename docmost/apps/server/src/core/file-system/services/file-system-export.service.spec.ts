import * as JSZip from 'jszip';
import { FsNode, FsTree } from '@docmost/db/types/entity.types';
import { FileSystemExportService } from './file-system-export.service';
import { NodeStatus, NodeType, TreeStatus } from '../types/file-system.types';

const tree = (overrides: Partial<FsTree> = {}): FsTree =>
  ({
    id: 'tree-id',
    name: 'Docs',
    spaceId: 'space-id',
    workspaceId: 'workspace-id',
    scaffoldVersion: 'version-id',
    status: TreeStatus.READY,
    nodeCount: 0,
    ...overrides,
  }) as FsTree;

const fsNode = (overrides: Partial<FsNode>): FsNode =>
  ({
    id: 'node-id',
    treeId: 'tree-id',
    spaceId: 'space-id',
    workspaceId: 'workspace-id',
    name: 'Node',
    path: 'Node',
    nodeType: NodeType.FOLDER,
    status: NodeStatus.READY,
    depth: 0,
    position: 0,
    orderNumber: null,
    docmostPageId: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as FsNode;

const streamToBuffer = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | Uint8Array) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
};

describe('FileSystemExportService', () => {
  it('synthesizes scaffold order tags from Docmost page order', async () => {
    const service = new FileSystemExportService(
      {
        findById: jest.fn().mockResolvedValue(tree()),
        reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        findByTreeId: jest.fn().mockResolvedValue([
          fsNode({
            id: 'folder-node',
            name: 'Getting Started',
            path: 'Getting Started',
            nodeType: NodeType.FOLDER,
            docmostPageId: 'folder-page',
            depth: 0,
            position: 0,
          }),
          fsNode({
            id: 'reference-node',
            name: 'Reference',
            path: 'Reference.pdf',
            nodeType: NodeType.PDF,
            docmostPageId: 'reference-page',
            depth: 0,
            position: 1,
          }),
          fsNode({
            id: 'section-node',
            name: 'Getting Started',
            path: 'Getting Started/Getting Started.pdf',
            nodeType: NodeType.PAGE_PDF,
            docmostPageId: 'section-page',
            depth: 1,
            position: 0,
          }),
          fsNode({
            id: 'install-node',
            name: 'Installation',
            path: 'Getting Started/Installation.pdf',
            nodeType: NodeType.PDF,
            docmostPageId: 'install-page',
            depth: 1,
            position: 1,
          }),
        ]),
      } as any,
      {
        findAllBySpace: jest.fn().mockResolvedValue([
          {
            id: 'reference-page',
            title: 'Reference',
            parentPageId: null,
            position: 'a0',
          },
          {
            id: 'folder-page',
            title: 'Getting Started',
            parentPageId: null,
            position: 'b0',
          },
          {
            id: 'section-page',
            title: 'Introduction',
            parentPageId: 'folder-page',
            position: 'a0',
          },
          {
            id: 'install-page',
            title: 'Installation',
            parentPageId: 'folder-page',
            position: 'b0',
          },
          {
            id: 'native-page',
            title: 'FAQ',
            parentPageId: null,
            position: 'c0',
          },
        ]),
      } as any,
      {
        syncTree: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        refreshTreeMetadata: jest.fn().mockResolvedValue(undefined),
      } as any,
    );

    const result = await service.exportTree('tree-id', 'workspace-id');
    const zip = await JSZip.loadAsync(await streamToBuffer(result.stream));

    expect(zip.file('Reference[##r,n=1].txt')).toBeTruthy();
    expect(zip.folder('Getting Started[##r,n=2]')).toBeTruthy();
    expect(zip.file('Getting Started[##r,n=2]/Getting Started[##r,n=1].txt')).toBeTruthy();
    expect(zip.file('Getting Started[##r,n=2]/Installation[##r,n=2].txt')).toBeTruthy();
    await expect(zip.file('contents.txt')!.async('string')).resolves.toBe(
      [
        'Reference - ref: &%Reference%&',
        'Getting Started - ref: &%Getting Started%&',
        'Introduction - ref: &%Introduction%&',
        'Installation - ref: &%Installation%&',
        'FAQ - ref: &%FAQ%&',
        '',
      ].join('\n'),
    );
  });

  it('exports native Docmost leaf pages as txt stubs', async () => {
    const service = new FileSystemExportService(
      {
        findById: jest.fn().mockResolvedValue(tree()),
        reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        findByTreeId: jest.fn().mockResolvedValue([
          fsNode({
            id: 'appendix-node',
            name: 'Appendix',
            path: 'Appendix',
            nodeType: NodeType.PAGE,
            docmostPageId: 'appendix-page',
            depth: 0,
            position: 0,
          }),
        ]),
      } as any,
      {
        findAllBySpace: jest.fn().mockResolvedValue([
          {
            id: 'appendix-page',
            title: 'Appendix',
            parentPageId: null,
            position: 'a0',
          },
        ]),
      } as any,
      {
        syncTree: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        refreshTreeMetadata: jest.fn().mockResolvedValue(undefined),
      } as any,
    );

    const result = await service.exportTree('tree-id', 'workspace-id');
    const zip = await JSZip.loadAsync(await streamToBuffer(result.stream));

    expect(zip.file('Appendix[##r,n=1].txt')).toBeTruthy();
    expect(zip.files['Appendix[##r,n=1]/']).toBeUndefined();
  });

  it('exports native page stubs with virtual folders for nested children', async () => {
    const service = new FileSystemExportService(
      {
        findById: jest.fn().mockResolvedValue(tree()),
        reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        findByTreeId: jest.fn().mockResolvedValue([
          fsNode({
            id: 'appendix-node',
            name: 'Appendix',
            path: 'Appendix',
            nodeType: NodeType.PAGE,
            docmostPageId: 'appendix-page',
            depth: 0,
            position: 0,
          }),
          fsNode({
            id: 'nested-node',
            name: 'Nested',
            path: 'Appendix/Nested',
            nodeType: NodeType.PAGE,
            docmostPageId: 'nested-page',
            depth: 1,
            position: 0,
          }),
        ]),
      } as any,
      {
        findAllBySpace: jest.fn().mockResolvedValue([
          {
            id: 'appendix-page',
            title: 'Appendix',
            parentPageId: null,
            position: 'a0',
          },
          {
            id: 'nested-page',
            title: 'Nested',
            parentPageId: 'appendix-page',
            position: 'a0',
          },
        ]),
      } as any,
      {
        syncTree: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        refreshTreeMetadata: jest.fn().mockResolvedValue(undefined),
      } as any,
    );

    const result = await service.exportTree('tree-id', 'workspace-id');
    const zip = await JSZip.loadAsync(await streamToBuffer(result.stream));

    expect(zip.file('Appendix[##r,n=1].txt')).toBeFalsy();
    expect(zip.folder('Appendix[##r,n=1]')).toBeTruthy();
    expect(zip.file('Appendix[##r,n=1]/Appendix[##r,n=1].txt')).toBeTruthy();
    expect(zip.file('Appendix[##r,n=1]/Nested[##r,n=1].txt')).toBeTruthy();
  });
});
