import { FileSystemUploadSyncService } from './file-system-upload-sync.service';
import { NodeStatus, NodeType } from '../types/file-system.types';

describe('FileSystemUploadSyncService', () => {
  const createDb = (pages: any[] = []) => ({
    selectFrom: jest.fn(() => ({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(pages),
    })),
    transaction: jest.fn(() => ({
      execute: jest.fn((cb: any) => cb({})),
    })),
  });

  it('creates an upload-backed PDF node and refreshes scaffold metadata', async () => {
    const treeRepo = {
      findBySpaceAndName: jest.fn().mockResolvedValue({ id: 'upload-tree' }),
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const nodeRepo = {
      findByTreeId: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'node-id',
            treeId: 'upload-tree',
            name: 'Manual',
            path: 'Manual.pdf',
            nodeType: NodeType.PDF,
            status: NodeStatus.PROCESSING,
            updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ]),
      insertMany: jest.fn().mockResolvedValue([
        {
          id: 'node-id',
          treeId: 'upload-tree',
          name: 'Manual',
          path: 'Manual.pdf',
          nodeType: NodeType.PDF,
          status: NodeStatus.PROCESSING,
        },
      ]),
    };
    const dictRepo = {
      upsert: jest.fn().mockResolvedValue(undefined),
    };

    const service = new FileSystemUploadSyncService(
      {} as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    const node = await service.createPdfUploadNode({
      filename: 'Manual.pdf',
      spaceId: 'space-id',
      workspaceId: 'workspace-id',
      creatorId: 'creator-id',
    });

    expect(nodeRepo.insertMany).toHaveBeenCalledWith([
      expect.objectContaining({
        treeId: 'upload-tree',
        name: 'Manual',
        path: 'Manual.pdf',
        nodeType: NodeType.PDF,
        status: NodeStatus.PROCESSING,
      }),
    ]);
    expect(treeRepo.update).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({ nodeCount: 1, status: 'processing' }),
    );
    expect(dictRepo.upsert).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({
        Manual: expect.objectContaining({
          __id: 'node-id',
          __type: NodeType.PDF,
        }),
      }),
    );
    expect(treeRepo.reconcileScaffoldVersion).toHaveBeenCalledWith('upload-tree', 'workspace-id');
    expect(node.id).toBe('node-id');
  });

  it('materializes leaf Docmost pages as page stubs instead of folders', async () => {
    const pages = [
      {
        id: 'page-id',
        title: 'Appendix',
        parentPageId: null,
        position: 'a0',
        creatorId: 'page-creator',
        spaceId: 'space-id',
        workspaceId: 'workspace-id',
      },
    ];
    const treeRepo = {
      findBySpaceAndName: jest.fn().mockResolvedValue({ id: 'upload-tree' }),
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const inserted = [
      {
        id: 'page-node',
        treeId: 'upload-tree',
        name: 'Appendix',
        path: 'Appendix',
        nodeType: NodeType.PAGE,
        status: NodeStatus.READY,
        docmostPageId: 'page-id',
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    const nodeRepo = {
      findByDocmostPageIds: jest.fn().mockResolvedValue([]),
      findByTreeId: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(inserted),
      insertMany: jest.fn().mockResolvedValue(inserted),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const dictRepo = { upsert: jest.fn().mockResolvedValue(undefined) };

    const service = new FileSystemUploadSyncService(
      createDb(pages) as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    await service.syncSpacePages({
      spaceId: 'space-id',
      workspaceId: 'workspace-id',
      creatorId: 'creator-id',
    });

    expect(nodeRepo.insertMany).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          name: 'Appendix',
          path: 'Appendix',
          nodeType: NodeType.PAGE,
          docmostPageId: 'page-id',
        }),
      ],
      expect.anything(),
    );
    expect(dictRepo.upsert).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({
        Appendix: expect.objectContaining({
          __type: NodeType.PAGE,
          __pageId: 'page-id',
        }),
      }),
    );
  });

  it('materializes nested Docmost pages as page stubs', async () => {
    const pages = [
      {
        id: 'parent-page',
        title: 'Appendix',
        parentPageId: null,
        position: 'a0',
        creatorId: 'page-creator',
        spaceId: 'space-id',
        workspaceId: 'workspace-id',
      },
      {
        id: 'child-page',
        title: 'Nested',
        parentPageId: 'parent-page',
        position: 'a1',
        creatorId: 'page-creator',
        spaceId: 'space-id',
        workspaceId: 'workspace-id',
      },
    ];
    const treeRepo = {
      findBySpaceAndName: jest.fn().mockResolvedValue({ id: 'upload-tree' }),
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const inserted = [
      {
        id: 'parent-node',
        treeId: 'upload-tree',
        name: 'Appendix',
        path: 'Appendix',
        nodeType: NodeType.PAGE,
        status: NodeStatus.READY,
        docmostPageId: 'parent-page',
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'child-node',
        treeId: 'upload-tree',
        name: 'Nested',
        path: 'Appendix/Nested',
        nodeType: NodeType.PAGE,
        status: NodeStatus.READY,
        docmostPageId: 'child-page',
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    const nodeRepo = {
      findByDocmostPageIds: jest.fn().mockResolvedValue([]),
      findByTreeId: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(inserted),
      insertMany: jest.fn().mockResolvedValue(inserted),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const dictRepo = { upsert: jest.fn().mockResolvedValue(undefined) };

    const service = new FileSystemUploadSyncService(
      createDb(pages) as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    await service.syncSpacePages({
      spaceId: 'space-id',
      workspaceId: 'workspace-id',
      creatorId: 'creator-id',
    });

    expect(nodeRepo.insertMany).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'Appendix',
          nodeType: NodeType.PAGE,
          docmostPageId: 'parent-page',
        }),
        expect.objectContaining({
          path: 'Appendix/Nested',
          nodeType: NodeType.PAGE,
          docmostPageId: 'child-page',
        }),
      ]),
      expect.anything(),
    );
  });

  it('discards failed upload nodes and refreshes scaffold metadata', async () => {
    const node = {
      id: 'failed-node',
      treeId: 'upload-tree',
      name: 'Manual',
      path: 'Manual.pdf',
      nodeType: NodeType.PDF,
      status: NodeStatus.PROCESSING,
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const treeRepo = {
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const nodeRepo = {
      findById: jest.fn().mockResolvedValue(node),
      softDeleteMany: jest.fn().mockResolvedValue(undefined),
      findByTreeId: jest.fn().mockResolvedValue([]),
    };
    const dictRepo = { upsert: jest.fn().mockResolvedValue(undefined) };
    const service = new FileSystemUploadSyncService(
      {} as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    await service.discardNode({
      nodeId: 'failed-node',
      workspaceId: 'workspace-id',
    });

    expect(nodeRepo.softDeleteMany).toHaveBeenCalledWith(['failed-node'], 'workspace-id');
    expect(treeRepo.update).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({ nodeCount: 0, status: 'ready' }),
    );
    expect(dictRepo.upsert).toHaveBeenCalledWith('upload-tree', 'workspace-id', expect.any(Object));
    expect(treeRepo.reconcileScaffoldVersion).toHaveBeenCalledWith('upload-tree', 'workspace-id');
  });

  it('stores RAG job identity when marking upload nodes queued', async () => {
    const node = {
      id: 'node-id',
      treeId: 'upload-tree',
      name: 'Manual',
      path: 'Manual.pdf',
      nodeType: NodeType.PDF,
      status: NodeStatus.PROCESSING,
      ragDocumentId: 'document-id',
      ragJobId: 'job-id',
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const treeRepo = {
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const nodeRepo = {
      update: jest.fn().mockResolvedValue(node),
      findByTreeId: jest.fn().mockResolvedValue([node]),
    };
    const dictRepo = { upsert: jest.fn().mockResolvedValue(undefined) };
    const service = new FileSystemUploadSyncService(
      {} as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    await service.markNodeQueued({
      nodeId: 'node-id',
      workspaceId: 'workspace-id',
      documentId: 'document-id',
      jobId: 'job-id',
    });

    expect(nodeRepo.update).toHaveBeenCalledWith('node-id', 'workspace-id', {
      status: NodeStatus.PROCESSING,
      errorMessage: null,
      ragDocumentId: 'document-id',
      ragJobId: 'job-id',
    });
    expect(dictRepo.upsert).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({
        Manual: expect.objectContaining({
          __documentId: 'document-id',
          __jobId: 'job-id',
        }),
      }),
    );
  });

  it('cleans up failed unlinked PDF upload nodes before syncing pages', async () => {
    const staleNode = {
      id: 'failed-node',
      treeId: 'upload-tree',
      name: 'Manual',
      path: 'Manual.pdf',
      nodeType: NodeType.PDF,
      status: NodeStatus.ERROR,
      docmostPageId: null,
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const treeRepo = {
      findBySpaceAndName: jest.fn().mockResolvedValue({ id: 'upload-tree' }),
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const nodeRepo = {
      findByTreeId: jest
        .fn()
        .mockResolvedValueOnce([staleNode])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
      softDeleteMany: jest.fn().mockResolvedValue(undefined),
      findByDocmostPageIds: jest.fn(),
    };
    const dictRepo = { upsert: jest.fn().mockResolvedValue(undefined) };
    const service = new FileSystemUploadSyncService(
      createDb([]) as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    await service.syncSpacePages({
      spaceId: 'space-id',
      workspaceId: 'workspace-id',
      creatorId: 'creator-id',
    });

    expect(nodeRepo.softDeleteMany).toHaveBeenCalledWith(['failed-node'], 'workspace-id');
    expect(treeRepo.update).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({ nodeCount: 0, status: 'ready' }),
    );
    expect(dictRepo.upsert).toHaveBeenCalledWith('upload-tree', 'workspace-id', expect.any(Object));
    expect(nodeRepo.findByDocmostPageIds).not.toHaveBeenCalled();
  });

  it('cleans up linked nodes whose Docmost pages are missing before syncing pages', async () => {
    const parentNode = {
      id: 'parent-node',
      treeId: 'upload-tree',
      name: 'Deleted Parent',
      path: 'Deleted Parent',
      nodeType: NodeType.PAGE,
      status: NodeStatus.READY,
      docmostPageId: 'deleted-page',
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const childNode = {
      id: 'child-node',
      treeId: 'upload-tree',
      name: 'Child',
      path: 'Deleted Parent/Child.pdf',
      nodeType: NodeType.PDF,
      status: NodeStatus.READY,
      docmostPageId: 'child-page',
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const treeRepo = {
      findBySpaceAndName: jest.fn().mockResolvedValue({ id: 'upload-tree' }),
      update: jest.fn().mockResolvedValue(undefined),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const nodeRepo = {
      findByTreeId: jest
        .fn()
        .mockResolvedValueOnce([parentNode, childNode])
        .mockResolvedValueOnce([parentNode, childNode])
        .mockResolvedValueOnce([]),
      softDeleteMany: jest.fn().mockResolvedValue(undefined),
      findByDocmostPageIds: jest.fn(),
    };
    const dictRepo = { upsert: jest.fn().mockResolvedValue(undefined) };
    const service = new FileSystemUploadSyncService(
      createDb([]) as any,
      treeRepo as any,
      nodeRepo as any,
      dictRepo as any,
    );

    await service.syncSpacePages({
      spaceId: 'space-id',
      workspaceId: 'workspace-id',
      creatorId: 'creator-id',
    });

    expect(nodeRepo.softDeleteMany).toHaveBeenCalledWith(
      ['parent-node', 'child-node'],
      'workspace-id',
    );
    expect(treeRepo.update).toHaveBeenCalledWith(
      'upload-tree',
      'workspace-id',
      expect.objectContaining({ nodeCount: 0, status: 'ready' }),
    );
    expect(nodeRepo.findByDocmostPageIds).not.toHaveBeenCalled();
  });
});
