import { FsNode } from '@docmost/db/types/entity.types';
import { FileSystemDiffService } from './file-system-diff.service';
import { NodeType, ScaffoldEntry } from '../types/file-system.types';

const fsNode = (overrides: Partial<FsNode>): FsNode =>
  ({
    id: 'node-id',
    name: 'Folder',
    path: 'Folder',
    nodeType: NodeType.FOLDER,
    orderNumber: null,
    ...overrides,
  }) as FsNode;

const scaffoldEntry = (overrides: Partial<ScaffoldEntry>): ScaffoldEntry => ({
  path: 'Folder',
  name: 'Folder',
  orderNumber: null,
  nodeType: NodeType.FOLDER,
  isRef: false,
  existingNodeId: null,
  existingDocmostPageId: null,
  fileBuffer: null,
  originalFilename: null,
  depth: 0,
  parentPath: null,
  ...overrides,
});

describe('FileSystemDiffService', () => {
  let service: FileSystemDiffService;

  beforeEach(() => {
    service = new FileSystemDiffService();
  });

  it('matches folders by path even when synthesized without a ref tag', () => {
    const existingFolder = fsNode({
      id: 'folder-1',
      path: 'Parent',
      name: 'Parent',
    });
    const existingPdf = fsNode({
      id: 'pdf-1',
      path: 'Parent/Child',
      name: 'Child',
      nodeType: NodeType.PAGE_PDF,
    });

    const result = service.computeDelta(
      [existingFolder, existingPdf],
      [
        scaffoldEntry({
          path: 'Parent',
          name: 'Parent',
          isRef: false,
        }),
        scaffoldEntry({
          path: 'Parent/Child',
          name: 'Child',
          nodeType: NodeType.PAGE_PDF,
          isRef: true,
          existingNodeId: 'pdf-1',
          parentPath: 'Parent',
          depth: 1,
        }),
      ],
    );

    expect(result.addFolders).toEqual([]);
    expect(result.removes).toEqual([]);
  });

  it('does not update unchanged ref nodes when DB orderNumber is undefined', () => {
    const existingPdf = fsNode({
      id: 'pdf-1',
      path: 'Parent/Child',
      name: 'Child',
      nodeType: NodeType.PAGE_PDF,
      orderNumber: undefined as any,
    });

    const result = service.computeDelta(
      [existingPdf],
      [
        scaffoldEntry({
          path: 'Parent/Child',
          name: 'Child',
          nodeType: NodeType.PAGE_PDF,
          isRef: true,
          existingNodeId: 'pdf-1',
          orderNumber: null,
          parentPath: 'Parent',
          depth: 1,
        }),
      ],
    );

    expect(result.updates).toEqual([]);
    expect(result.removes).toEqual([]);
  });

  it('preserves native page stubs and ignores their virtual export folders', () => {
    const existingPage = fsNode({
      id: 'page-node',
      path: 'Appendix',
      name: 'Appendix',
      nodeType: NodeType.PAGE,
      docmostPageId: 'page-id',
      orderNumber: 1,
    });

    const result = service.computeDelta(
      [existingPage],
      [
        scaffoldEntry({
          path: 'Appendix',
          name: 'Appendix',
          nodeType: NodeType.FOLDER,
          isRef: true,
          existingNodeId: null,
          orderNumber: 1,
        }),
        scaffoldEntry({
          path: 'Appendix',
          name: 'Appendix',
          nodeType: NodeType.PAGE,
          isRef: true,
          existingNodeId: 'page-node',
          existingDocmostPageId: 'page-id',
          orderNumber: 1,
        }),
      ],
    );

    expect(result.addFolders).toEqual([]);
    expect(result.updates).toEqual([]);
    expect(result.removes).toEqual([]);
  });
});
