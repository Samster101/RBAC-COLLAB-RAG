// collaboration.util pulls in happy-dom (ESM) which ts-jest does not transform.
// deletePage never touches it, so stub the module to keep the import chain light.
jest.mock('../../collaboration/collaboration.util', () => ({
  jsonToMarkdown: jest.fn(),
  tiptapExtensions: [],
}));

import { PageSyncService } from './page-sync.service';

describe('PageSyncService.deletePage', () => {
  const createService = (rag: any) =>
    new PageSyncService({} as any, {} as any, rag as any);

  it('deletes the page from RAG with its workspace id', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(true),
      deletePage: jest.fn().mockResolvedValue({ deleted: 2 }),
    };
    const service = createService(ragService);

    await service.deletePage('page-1', 'ws-1');

    expect(ragService.deletePage).toHaveBeenCalledWith('page-1', 'ws-1');
  });

  it('skips when the RAG service is not configured', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(false),
      deletePage: jest.fn(),
    };
    const service = createService(ragService);

    await service.deletePage('page-1', 'ws-1');

    expect(ragService.deletePage).not.toHaveBeenCalled();
  });

  it('skips when no workspace id is available', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(true),
      deletePage: jest.fn(),
    };
    const service = createService(ragService);

    await service.deletePage('page-1', undefined);

    expect(ragService.deletePage).not.toHaveBeenCalled();
  });

  it('swallows RAG delete failures so the queue job does not crash', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(true),
      deletePage: jest.fn().mockRejectedValue(new Error('boom')),
    };
    const service = createService(ragService);

    await expect(service.deletePage('page-1', 'ws-1')).resolves.toBeUndefined();
  });
});

describe('PageSyncService.deleteSpace', () => {
  const createService = (rag: any) =>
    new PageSyncService({} as any, {} as any, rag as any);

  it('deletes the whole space from RAG with its workspace id', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(true),
      deleteSpace: jest.fn().mockResolvedValue({ deleted: 12 }),
    };
    const service = createService(ragService);

    await service.deleteSpace('space-1', 'ws-1');

    expect(ragService.deleteSpace).toHaveBeenCalledWith('space-1', 'ws-1');
  });

  it('skips when no workspace id is available', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(true),
      deleteSpace: jest.fn(),
    };
    const service = createService(ragService);

    await service.deleteSpace('space-1', undefined);

    expect(ragService.deleteSpace).not.toHaveBeenCalled();
  });

  it('swallows RAG delete failures so the queue job does not crash', async () => {
    const ragService = {
      isConfigured: jest.fn().mockReturnValue(true),
      deleteSpace: jest.fn().mockRejectedValue(new Error('boom')),
    };
    const service = createService(ragService);

    await expect(
      service.deleteSpace('space-1', 'ws-1'),
    ).resolves.toBeUndefined();
  });
});
