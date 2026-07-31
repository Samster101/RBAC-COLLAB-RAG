import { ForbiddenException } from '@nestjs/common';
import { SpaceController } from './space.controller';
import { SpaceService } from './services/space.service';
import { SpaceMemberService } from './services/space-member.service';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import SpaceAbilityFactory from '../casl/abilities/space-ability.factory';
import WorkspaceAbilityFactory from '../casl/abilities/workspace-ability.factory';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { UserRole } from '../../common/helpers/types/permission';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';

describe('SpaceController', () => {
  const workspace = { id: 'workspace-id' } as Workspace;
  const spaceIdDto = { spaceId: 'space-id' };
  const createSpaceDto = { name: 'Test space', slug: 'test-space' };
  const updateSpaceDto = {
    spaceId: 'space-id',
    name: 'Updated space',
    allowViewerComments: false,
  };

  const createSpace = jest.fn();
  const getWorkspaceSpaces = jest.fn();
  const getUserSpaces = jest.fn();
  const getUserRolesForSpaces = jest.fn();
  const updateSpace = jest.fn();
  const deleteSpace = jest.fn();
  const createSpaceAbility = jest.fn();

  const controller = new SpaceController(
    {
      createSpace,
      getWorkspaceSpaces,
      updateSpace,
      deleteSpace,
    } as unknown as SpaceService,
    { getUserSpaces } as unknown as SpaceMemberService,
    { getUserRolesForSpaces } as unknown as SpaceMemberRepo,
    { createForUser: createSpaceAbility } as unknown as SpaceAbilityFactory,
    new WorkspaceAbilityFactory(),
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getWorkspaceSpaces', () => {
    it('returns all workspace spaces for workspace owners', async () => {
      const owner = { id: 'owner-id', role: UserRole.OWNER } as User;
      const pagination = { limit: 10 } as PaginationOptions;
      const result = {
        items: [{ id: 'space-id', name: 'Space' }],
        meta: {},
      };
      getWorkspaceSpaces.mockResolvedValue(result);
      getUserRolesForSpaces.mockResolvedValue([]);

      await expect(
        controller.getWorkspaceSpaces(pagination, owner, workspace),
      ).resolves.toBe(result);

      expect(getWorkspaceSpaces).toHaveBeenCalledWith(
        'workspace-id',
        pagination,
      );
      expect(getUserSpaces).not.toHaveBeenCalled();
    });

    it('returns membership-scoped spaces for non-owner users', async () => {
      const member = { id: 'member-id', role: UserRole.MEMBER } as User;
      const pagination = { limit: 10 } as PaginationOptions;
      const result = {
        items: [],
        meta: {},
      };
      getUserSpaces.mockResolvedValue(result);

      await expect(
        controller.getWorkspaceSpaces(pagination, member, workspace),
      ).resolves.toBe(result);

      expect(getUserSpaces).toHaveBeenCalledWith('member-id', pagination);
      expect(getWorkspaceSpaces).not.toHaveBeenCalled();
    });
  });

  describe('createSpace', () => {
    it('rejects a workspace admin', () => {
      const admin = { id: 'admin-id', role: UserRole.ADMIN } as User;

      expect(() =>
        controller.createSpace(createSpaceDto, admin, workspace),
      ).toThrow(ForbiddenException);
      expect(createSpace).not.toHaveBeenCalled();
    });

    it('allows a workspace owner', () => {
      const owner = { id: 'owner-id', role: UserRole.OWNER } as User;

      controller.createSpace(createSpaceDto, owner, workspace);

      expect(createSpace).toHaveBeenCalledWith(
        owner,
        'workspace-id',
        createSpaceDto,
      );
    });
  });

  describe('updateSpace', () => {
    it('allows a workspace admin to edit a space', async () => {
      const admin = { id: 'admin-id', role: UserRole.ADMIN } as User;

      await controller.updateSpace(updateSpaceDto, admin, workspace);

      expect(createSpaceAbility).not.toHaveBeenCalled();
      expect(updateSpace).toHaveBeenCalledWith(updateSpaceDto, 'workspace-id');
    });
  });

  describe('deleteSpace', () => {
    it('rejects a workspace member even when they are a space admin', async () => {
      const member = { id: 'member-id', role: UserRole.MEMBER } as User;

      await expect(
        controller.deleteSpace(spaceIdDto, member, workspace),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(createSpaceAbility).not.toHaveBeenCalled();
      expect(deleteSpace).not.toHaveBeenCalled();
    });

    it('rejects a workspace admin', async () => {
      const admin = { id: 'admin-id', role: UserRole.ADMIN } as User;

      await expect(
        controller.deleteSpace(spaceIdDto, admin, workspace),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(deleteSpace).not.toHaveBeenCalled();
    });

    it('allows a workspace owner to delete a space', async () => {
      const owner = { id: 'owner-id', role: UserRole.OWNER } as User;
      deleteSpace.mockResolvedValue(undefined);

      await controller.deleteSpace(spaceIdDto, owner, workspace);

      expect(deleteSpace).toHaveBeenCalledWith('space-id', 'workspace-id');
    });
  });
});
