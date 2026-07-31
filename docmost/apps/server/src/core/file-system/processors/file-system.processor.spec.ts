import { FileSystemProcessor } from './file-system.processor';
import { NodeStatus, NodeType, TreeStatus } from '../types/file-system.types';

describe('FileSystemProcessor', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('forwards replacement identities to RAG ingestion', async () => {
    const fsNodeRepo = {
      findById: jest.fn().mockResolvedValue({
        ragDocumentId: null,
        storageKey: 'fs-uploads/replacement.pdf',
      }),
      update: jest.fn().mockResolvedValue(undefined),
      updateStatus: jest.fn().mockResolvedValue(undefined),
    };
    const fsTreeRepo = {
      findById: jest.fn().mockResolvedValue({ status: TreeStatus.PROCESSING }),
      reconcileScaffoldVersion: jest.fn().mockResolvedValue(undefined),
    };
    const fsService = {
      reconcileTreeStatus: jest.fn().mockResolvedValue(undefined),
    };
    const storageService = {
      read: jest.fn().mockResolvedValue(Buffer.from('%PDF replacement')),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ document_id: 'new-document', job_id: 'new-job' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const uploadSyncService = {
      markNodeReady: jest.fn().mockResolvedValue(undefined),
      markNodeError: jest.fn().mockResolvedValue(undefined),
    };

    const processor = new FileSystemProcessor(
      fsNodeRepo as any,
      fsTreeRepo as any,
      fsService as any,
      {} as any,
      storageService as any,
      {
        getRagServiceUrl: () => 'http://rag-service',
        getRagInternalToken: () => 'test-rag-token',
      } as any,
      {} as any,
      uploadSyncService as any,
    );

    await (processor as any).processPdf({
      data: {
        nodeId: 'node-id',
        treeId: 'tree-id',
        workspaceId: 'workspace-id',
        spaceId: 'space-id',
        creatorId: 'creator-id',
        storageKey: 'fs-uploads/replacement.pdf',
        originalFilename: 'Manual.pdf',
        nodeType: NodeType.PDF,
        parentFolderPageId: 'parent-page-id',
        nodeTitle: 'Manual',
        updatePageId: 'existing-page-id',
        replaceDocumentId: 'existing-document-id',
      },
    });

    const request = fetchMock.mock.calls[0][1]!;
    const form = request.body as FormData;
    expect(form.get('update_page_id')).toBe('existing-page-id');
    expect(form.get('replace_document_id')).toBe('existing-document-id');
    expect(fsNodeRepo.update).toHaveBeenCalledWith(
      'node-id',
      'workspace-id',
      expect.objectContaining({
        status: NodeStatus.READY,
      }),
    );
    expect(fsNodeRepo.update).toHaveBeenCalledWith(
      'node-id',
      'workspace-id',
      expect.objectContaining({ ragDocumentId: 'new-document' }),
    );
  });

  it('marks upload nodes ready when RAG poll reports done', async () => {
    const fsNodeRepo = {
      findById: jest.fn().mockResolvedValue({
        id: 'node-id',
        status: NodeStatus.PROCESSING,
      }),
    };
    const uploadSyncService = {
      markNodeReady: jest.fn().mockResolvedValue(undefined),
      markNodeError: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({
        document_id: 'document-id',
        job_id: 'job-id',
        status: 'done',
        error: null,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const processor = new FileSystemProcessor(
      fsNodeRepo as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getRagServiceUrl: () => 'http://rag-service',
        getRagInternalToken: () => 'test-rag-token',
      } as any,
      {} as any,
      uploadSyncService as any,
    );

    await (processor as any).processRagPoll({
      data: {
        nodeId: 'node-id',
        workspaceId: 'workspace-id',
        documentId: 'document-id',
        jobId: 'job-id',
      },
    });

    expect(uploadSyncService.markNodeReady).toHaveBeenCalledWith({
      nodeId: 'node-id',
      workspaceId: 'workspace-id',
      documentId: 'document-id',
      jobId: 'job-id',
    });
  });
});
