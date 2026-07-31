import SpaceAbilityFactory from './space-ability.factory';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { User } from '@docmost/db/types/entity.types';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../interfaces/space-ability.type';
import { UserRole } from '../../../common/helpers/types/permission';

describe('SpaceAbilityFactory', () => {
  it('grants workspace owners space-admin permissions without space membership', async () => {
    const getUserSpaceRoles = jest.fn();
    const factory = new SpaceAbilityFactory({
      getUserSpaceRoles,
    } as unknown as SpaceMemberRepo);
    const owner = { id: 'owner-id', role: UserRole.OWNER } as User;

    const ability = await factory.createForUser(owner, 'space-id');

    expect(getUserSpaceRoles).not.toHaveBeenCalled();
    expect(
      ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Settings),
    ).toBe(true);
    expect(ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Page)).toBe(
      true,
    );
  });
});
