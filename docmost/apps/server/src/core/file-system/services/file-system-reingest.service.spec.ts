import { FsNode } from '@docmost/db/types/entity.types';
import { FileSystemReingestService } from './file-system-reingest.service';
import { DeltaUpdate, NodeType } from '../types/file-system.types';

const fsNode = (overrides: Partial<FsNode>): FsNode =>
  ({
    id: 'node-id',
    name: 'Node',
    path: 'Node',
    nodeType: NodeType.FOLDER,
    docmostPageId: 'page-id',
    orderNumber: null,
    ...overrides,
  }) as FsNode;

describe('FileSystemReingestService', () => {
  const createService = (pageRepo: { updatePage: jest.Mock }) =>
    new FileSystemReingestService(
      null as any,
      null as any,
      null as any,
      null as any,
      null as any,
      null as any,
      pageRepo as any,
      null as any,
      null as any,
    ) as any;

  it('syncs a child page to a parent whose path was updated in the same delta', async () => {
    const pageRepo = { updatePage: jest.fn().mockResolvedValue(undefined) };
    const service = createService(pageRepo);
    const parent = fsNode({
      id: 'parent-node',
      path: 'Old Parent',
      docmostPageId: 'parent-page',
    });
    const child = fsNode({
      id: 'child-node',
      path: 'Old Parent/Child',
      docmostPageId: 'child-page',
    });
    const updates: DeltaUpdate[] = [
      { nodeId: parent.id, path: 'New Parent', name: 'New Parent' },
      { nodeId: child.id, path: 'New Parent/Child' },
    ];
    const dbById = new Map([
      [parent.id, parent],
      [child.id, child],
    ]);
    const pathToPageId = {
      [parent.path]: parent.docmostPageId,
      [child.path]: child.docmostPageId,
      'New Parent': parent.docmostPageId,
      'New Parent/Child': child.docmostPageId,
    };

    await service.syncUpdatedNodePages(updates, dbById, pathToPageId, 'workspace-id');

    expect(pageRepo.updatePage).toHaveBeenCalledWith(
      { workspaceId: 'workspace-id', parentPageId: 'parent-page' },
      'child-page',
    );
  });

  it('does not detach a nested page when the target parent page id is unknown', async () => {
    const pageRepo = { updatePage: jest.fn().mockResolvedValue(undefined) };
    const service = createService(pageRepo);
    const child = fsNode({
      id: 'child-node',
      path: 'Old Parent/Child',
      docmostPageId: 'child-page',
    });
    const updates: DeltaUpdate[] = [{ nodeId: child.id, path: 'Missing Parent/Child' }];
    const dbById = new Map([[child.id, child]]);
    const pathToPageId = {
      [child.path]: child.docmostPageId,
    };

    await service.syncUpdatedNodePages(updates, dbById, pathToPageId, 'workspace-id');

    expect(pageRepo.updatePage).not.toHaveBeenCalled();
  });
});
