import { FsNode } from '@docmost/db/types/entity.types';
import { FileSystemPageSyncService } from './file-system-page-sync.service';
import { NodeType } from '../types/file-system.types';

const fsNode = (overrides: Partial<FsNode>): FsNode =>
  ({
    id: 'node-id',
    treeId: 'tree-id',
    parentId: null,
    name: 'Node',
    originalFilename: null,
    nodeType: NodeType.FOLDER,
    path: 'Node',
    depth: 0,
    position: 0,
    orderNumber: 1,
    status: 'ready',
    errorMessage: null,
    storageKey: null,
    docmostPageId: 'page-id',
    ragDocumentId: null,
    creatorId: 'creator-id',
    spaceId: 'space-id',
    workspaceId: 'workspace-id',
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  }) as FsNode;

const page = (overrides: Record<string, unknown>) => ({
  id: 'page-id',
  title: 'Node',
  parentPageId: null,
  position: 'a0',
  deletedAt: null,
  ...overrides,
});

describe('FileSystemPageSyncService', () => {
  const createService = () =>
    new FileSystemPageSyncService(null as any, null as any, null as any) as any;

  it('moves a linked child FsNode under the linked Docmost parent', () => {
    const service = createService();
    const parent = fsNode({
      id: 'parent-node',
      name: 'New Parent',
      path: 'New Parent',
      docmostPageId: 'parent-page',
    });
    const child = fsNode({
      id: 'child-node',
      name: 'Child',
      path: 'Old Parent/Child.pdf',
      nodeType: NodeType.PDF,
      depth: 1,
      position: 0,
      orderNumber: 1,
      docmostPageId: 'child-page',
    });

    const updates = service.computeUpdates(
      [parent, child],
      [
        page({ id: 'parent-page', title: 'New Parent', position: 'a0' }),
        page({
          id: 'child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a0',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'child-node',
          parentId: 'parent-node',
          path: 'New Parent/Child.pdf',
          depth: 1,
          deletedAt: null,
        }),
      ]),
    );
  });

  it('renames a linked parent and rewrites descendant paths', () => {
    const service = createService();
    const parent = fsNode({
      id: 'parent-node',
      name: 'Old Parent',
      path: 'Old Parent',
      docmostPageId: 'parent-page',
    });
    const child = fsNode({
      id: 'child-node',
      parentId: 'parent-node',
      name: 'Child',
      path: 'Old Parent/Child.pdf',
      nodeType: NodeType.PDF,
      depth: 1,
      docmostPageId: 'child-page',
    });

    const updates = service.computeUpdates(
      [parent, child],
      [
        page({ id: 'parent-page', title: 'Renamed Parent', position: 'a0' }),
        page({
          id: 'child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a0',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'parent-node',
          name: 'Renamed Parent',
          path: 'Renamed Parent',
        }),
        expect.objectContaining({
          id: 'child-node',
          path: 'Renamed Parent/Child.pdf',
        }),
      ]),
    );
  });

  it('deduplicates sibling paths when Docmost pages share a title', () => {
    const service = createService();
    const first = fsNode({
      id: 'first-node',
      name: 'Old First',
      path: 'Old First',
      docmostPageId: 'first-page',
      position: 0,
    });
    const second = fsNode({
      id: 'second-node',
      name: 'Old Second',
      path: 'Old Second',
      docmostPageId: 'second-page',
      position: 1,
    });

    const updates = service.computeUpdates(
      [first, second],
      [
        page({ id: 'first-page', title: 'Same', position: 'a0' }),
        page({ id: 'second-page', title: 'Same', position: 'a1' }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'first-node', path: 'Same' }),
        expect.objectContaining({ id: 'second-node', path: 'Same (2)' }),
      ]),
    );
  });

  it('deduplicates moved child paths under the same parent', () => {
    const service = createService();
    const parent = fsNode({
      id: 'parent-node',
      name: 'Parent',
      path: 'Parent',
      docmostPageId: 'parent-page',
    });
    const firstChild = fsNode({
      id: 'first-child-node',
      parentId: 'parent-node',
      name: 'Old First',
      path: 'Parent/Old First',
      nodeType: NodeType.PAGE,
      depth: 1,
      docmostPageId: 'first-child-page',
      position: 0,
    });
    const secondChild = fsNode({
      id: 'second-child-node',
      parentId: null,
      name: 'Old Second',
      path: 'Old Second',
      nodeType: NodeType.PAGE,
      depth: 0,
      docmostPageId: 'second-child-page',
      position: 1,
    });

    const updates = service.computeUpdates(
      [parent, firstChild, secondChild],
      [
        page({ id: 'parent-page', title: 'Parent', position: 'a0' }),
        page({
          id: 'first-child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a0',
        }),
        page({
          id: 'second-child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a1',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'first-child-node', path: 'Parent/Child' }),
        expect.objectContaining({
          id: 'second-child-node',
          parentId: 'parent-node',
          path: 'Parent/Child (2)',
          depth: 1,
        }),
      ]),
    );
  });

  it('reserves unrelated live paths when reconciling a renamed page', () => {
    const service = createService();
    const unmanaged = fsNode({
      id: 'unmanaged-node',
      name: 'Existing',
      path: 'Existing',
      docmostPageId: null,
    });
    const linked = fsNode({
      id: 'linked-node',
      name: 'Old',
      path: 'Old',
      docmostPageId: 'linked-page',
      position: 1,
    });

    const updates = service.computeUpdates(
      [unmanaged, linked],
      [page({ id: 'linked-page', title: 'Existing', position: 'a0' })],
    );

    expect(updates).toEqual([
      expect.objectContaining({ id: 'linked-node', path: 'Existing (2)' }),
    ]);
  });

  it('soft-deletes duplicate native page stubs for the same Docmost page', () => {
    const service = createService();
    const owner = fsNode({
      id: 'owner-node',
      name: 'done',
      path: 'done',
      nodeType: NodeType.PAGE,
      docmostPageId: 'done-page',
      depth: 0,
    });
    const duplicate = fsNode({
      id: 'duplicate-node',
      parentId: 'owner-node',
      name: 'done',
      path: 'done/done',
      nodeType: NodeType.PAGE,
      docmostPageId: 'done-page',
      depth: 1,
    });
    const child = fsNode({
      id: 'child-node',
      parentId: 'owner-node',
      name: 'NEW',
      path: 'done/NEW',
      nodeType: NodeType.PAGE,
      docmostPageId: 'new-page',
      depth: 1,
    });

    const updates = service.computeUpdates(
      [owner, duplicate, child],
      [
        page({ id: 'done-page', title: 'done', position: 'a0' }),
        page({
          id: 'new-page',
          title: 'NEW',
          parentPageId: 'done-page',
          position: 'a0',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'duplicate-node',
          deletedAt: expect.any(Date),
        }),
      ]),
    );
    expect(updates).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'owner-node',
          deletedAt: expect.any(Date),
        }),
        expect.objectContaining({
          id: 'child-node',
          deletedAt: expect.any(Date),
        }),
      ]),
    );
  });

  it('converts a linked leaf folder into a native page node', () => {
    const service = createService();
    const node = fsNode({
      id: 'leaf-folder-node',
      name: 'Old Name',
      path: 'Old Name',
      nodeType: NodeType.FOLDER,
      docmostPageId: 'page-id',
    });

    const updates = service.computeUpdates(
      [node],
      [page({ id: 'page-id', title: 'Leaf Page', position: 'a0' })],
    );

    expect(updates).toEqual([
      expect.objectContaining({
        id: 'leaf-folder-node',
        name: 'Leaf Page',
        nodeType: NodeType.PAGE,
        path: 'Leaf Page',
      }),
    ]);
  });

  it('keeps a linked folder node as a folder when Docmost has active children', () => {
    const service = createService();
    const parent = fsNode({
      id: 'parent-node',
      name: 'Parent',
      path: 'Parent',
      nodeType: NodeType.FOLDER,
      docmostPageId: 'parent-page',
    });
    const child = fsNode({
      id: 'child-node',
      parentId: 'parent-node',
      name: 'Child',
      path: 'Parent/Child',
      nodeType: NodeType.PAGE,
      depth: 1,
      docmostPageId: 'child-page',
    });

    const updates = service.computeUpdates(
      [parent, child],
      [
        page({ id: 'parent-page', title: 'Parent', position: 'a0' }),
        page({
          id: 'child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a0',
        }),
      ],
    );

    expect(updates).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'parent-node',
          nodeType: NodeType.PAGE,
        }),
      ]),
    );
  });

  it('converts a native page node into a folder when Docmost gains active children', () => {
    const service = createService();
    const parent = fsNode({
      id: 'parent-node',
      name: 'Parent',
      path: 'Parent',
      nodeType: NodeType.PAGE,
      docmostPageId: 'parent-page',
    });
    const child = fsNode({
      id: 'child-node',
      parentId: null,
      name: 'Child',
      path: 'Child',
      nodeType: NodeType.PAGE,
      depth: 0,
      docmostPageId: 'child-page',
    });

    const updates = service.computeUpdates(
      [parent, child],
      [
        page({ id: 'parent-page', title: 'Parent', position: 'a0' }),
        page({
          id: 'child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a0',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'parent-node',
          nodeType: NodeType.FOLDER,
          path: 'Parent',
        }),
        expect.objectContaining({
          id: 'child-node',
          parentId: 'parent-node',
          path: 'Parent/Child',
          depth: 1,
        }),
      ]),
    );
  });

  it('keeps page-PDF content nested when it shares a Docmost page with its folder', () => {
    const service = createService();
    const folder = fsNode({
      id: 'folder-node',
      name: 'Core Concepts',
      path: 'Core Concepts',
      docmostPageId: 'core-page',
    });
    const pagePdf = fsNode({
      id: 'page-pdf-node',
      parentId: 'folder-node',
      name: 'Core Concepts',
      path: 'Core Concepts.pdf',
      nodeType: NodeType.PAGE_PDF,
      depth: 0,
      position: 0,
      orderNumber: 1,
      docmostPageId: 'core-page',
    });
    const childFolder = fsNode({
      id: 'child-folder-node',
      parentId: 'folder-node',
      name: 'Architecture',
      path: 'Core Concepts/Architecture',
      nodeType: NodeType.FOLDER,
      depth: 1,
      position: 1,
      orderNumber: 2,
      docmostPageId: 'architecture-page',
    });

    const updates = service.computeUpdates(
      [folder, pagePdf, childFolder],
      [
        page({ id: 'core-page', title: 'Core Concepts', position: 'a0' }),
        page({
          id: 'architecture-page',
          title: 'Architecture',
          parentPageId: 'core-page',
          position: 'a1',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'page-pdf-node',
          parentId: 'folder-node',
          path: 'Core Concepts/Core Concepts.pdf',
          depth: 1,
        }),
      ]),
    );
    expect(updates).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'folder-node',
          nodeType: NodeType.PAGE,
        }),
      ]),
    );

    expect(updates).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'folder-node',
          path: 'Core Concepts.pdf',
        }),
        expect.objectContaining({
          id: 'child-folder-node',
          path: 'Core Concepts.pdf/Architecture',
        }),
      ]),
    );
  });

  it('orders visible siblings after a new PDF page is linked', async () => {
    const updates: Array<{ id: string; position: string }> = [];
    const folder = fsNode({
      id: 'folder-node',
      name: 'Core Concepts',
      path: 'Core Concepts',
      docmostPageId: 'core-page',
    });
    const hiddenSection = fsNode({
      id: 'hidden-section-node',
      parentId: 'folder-node',
      name: 'Core Concepts',
      path: 'Core Concepts/Core Concepts.pdf',
      nodeType: NodeType.PAGE_PDF,
      depth: 1,
      orderNumber: 1,
      docmostPageId: 'core-page',
    });
    const dataFlow = fsNode({
      id: 'data-flow-node',
      parentId: 'folder-node',
      name: 'Data Flow',
      path: 'Core Concepts/Data Flow.pdf',
      nodeType: NodeType.PDF,
      depth: 1,
      orderNumber: 1,
      docmostPageId: 'data-flow-page',
    });
    const resume = fsNode({
      id: 'resume-node',
      parentId: 'folder-node',
      name: 'Resume',
      path: 'Core Concepts/Resume.pdf',
      nodeType: NodeType.PDF,
      depth: 1,
      orderNumber: 2,
      docmostPageId: 'resume-page',
    });
    const architecture = fsNode({
      id: 'architecture-node',
      parentId: 'folder-node',
      name: 'Architecture',
      path: 'Core Concepts/Architecture',
      nodeType: NodeType.FOLDER,
      depth: 1,
      orderNumber: 3,
      docmostPageId: 'architecture-page',
    });

    const db = {
      selectFrom: jest.fn(() => ({
        selectAll: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        executeTakeFirst: jest.fn().mockResolvedValue(resume),
        execute: jest.fn().mockResolvedValue([folder, hiddenSection, dataFlow, resume, architecture]),
      })),
      updateTable: jest.fn(() => ({
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn(function (this: any) {
          updates.push({
            id: this.where.mock.calls[0][2],
            position: this.set.mock.calls[0][0].position,
          });
          return Promise.resolve();
        }),
      })),
    };
    const service = new FileSystemPageSyncService(db as any, null as any, null as any);

    await service.syncSiblingPositionsForNode('resume-node', 'workspace-id');

    expect(updates.map((update) => update.id)).toEqual([
      'data-flow-page',
      'resume-page',
      'architecture-page',
    ]);
    expect(updates.map((update) => update.id)).not.toContain('core-page');
  });

  it('soft-deletes a linked page and its descendants', () => {
    const service = createService();
    const parent = fsNode({
      id: 'parent-node',
      path: 'Parent',
      docmostPageId: 'parent-page',
    });
    const child = fsNode({
      id: 'child-node',
      parentId: 'parent-node',
      path: 'Parent/Child.pdf',
      nodeType: NodeType.PDF,
      depth: 1,
      docmostPageId: 'child-page',
    });

    const updates = service.computeUpdates(
      [parent, child],
      [
        page({
          id: 'parent-page',
          title: 'Parent',
          position: 'a0',
          deletedAt: new Date(),
        }),
        page({
          id: 'child-page',
          title: 'Child',
          parentPageId: 'parent-page',
          position: 'a0',
        }),
      ],
    );

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'parent-node', deletedAt: expect.any(Date) }),
        expect.objectContaining({ id: 'child-node', deletedAt: expect.any(Date) }),
      ]),
    );
  });

  it('soft-deletes a linked node when its Docmost page is missing', () => {
    const service = createService();
    const node = fsNode({
      id: 'missing-node',
      path: 'Missing.pdf',
      nodeType: NodeType.PDF,
      docmostPageId: 'missing-page',
    });

    const updates = service.computeUpdates([node], []);

    expect(updates).toEqual([
      expect.objectContaining({
        id: 'missing-node',
        deletedAt: expect.any(Date),
      }),
    ]);
  });

  it('restores a previously deleted linked node from the current Docmost tree', () => {
    const service = createService();
    const node = fsNode({
      id: 'deleted-node',
      name: 'Old',
      path: 'Old.pdf',
      nodeType: NodeType.PDF,
      docmostPageId: 'page-id',
      deletedAt: new Date(),
    });

    const updates = service.computeUpdates(
      [node],
      [page({ id: 'page-id', title: 'Restored', position: 'a0' })],
    );

    expect(updates).toEqual([
      expect.objectContaining({
        id: 'deleted-node',
        name: 'Restored',
        path: 'Restored.pdf',
        deletedAt: null,
      }),
    ]);
  });

  it('soft-deletes before reassigning paths so a survivor can reclaim a freed path', async () => {
    // A surviving page reclaims the path currently held by a node whose page was
    // deleted. The delete write must land before the survivor's path write, or the
    // partial unique index idx_fs_nodes_tree_path (deleted_at IS NULL) rejects it.
    const survivor = fsNode({
      id: 'survivor-node',
      name: 'Old Name',
      path: 'Old Name',
      nodeType: NodeType.PAGE,
      docmostPageId: 'survivor-page',
    });
    const doomed = fsNode({
      id: 'doomed-node',
      name: 'shared',
      path: 'shared',
      nodeType: NodeType.PAGE,
      docmostPageId: 'doomed-page',
    });
    const nodes = [survivor, doomed];
    const pages = [
      page({ id: 'survivor-page', title: 'shared', position: 'a0' }),
      page({ id: 'doomed-page', title: 'shared', position: 'a1', deletedAt: new Date() }),
    ];

    const makeChain = (result: unknown) => {
      const chain: any = {
        selectAll: () => chain,
        select: () => chain,
        where: () => chain,
        orderBy: () => chain,
        execute: async () => result,
      };
      return chain;
    };
    const db = {
      transaction: () => ({
        execute: (cb: (trx: unknown) => Promise<void>) =>
          cb({
            selectFrom: (table: string) =>
              makeChain(table === 'fsNodes' ? nodes : pages),
          }),
      }),
    };

    const service = new FileSystemPageSyncService(db as any, null as any, null as any) as any;
    const calls: Array<{ op: string; id: string }> = [];
    service.updateNode = async (update: any) => {
      calls.push({ op: update.deletedAt ? 'delete' : 'update', id: update.id });
    };
    service.moveNodeToTemporaryPath = async (update: any) => {
      calls.push({ op: 'temp', id: update.id });
    };

    await service.syncTree('tree-id', 'workspace-id');

    const deleteIdx = calls.findIndex((c) => c.op === 'delete' && c.id === 'doomed-node');
    const survivorUpdateIdx = calls.findIndex(
      (c) => c.op === 'update' && c.id === 'survivor-node',
    );
    expect(deleteIdx).toBeGreaterThanOrEqual(0);
    expect(survivorUpdateIdx).toBeGreaterThanOrEqual(0);
    expect(deleteIdx).toBeLessThan(survivorUpdateIdx);
  });
});
