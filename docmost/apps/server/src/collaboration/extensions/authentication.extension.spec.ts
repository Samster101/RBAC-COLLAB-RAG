// collaboration.util transitively imports ESM-only prosemirror helpers that the
// jest transform doesn't handle; we only need getPageId here.
jest.mock('../collaboration.util', () => ({
  getPageId: (documentName: string) => documentName,
}));

import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuthenticationExtension } from './authentication.extension';
import { SpaceCaslAction, SpaceCaslSubject } from '../../core/casl/interfaces/space-ability.type';

type FakeAbility = {
  cannot: (action: SpaceCaslAction, subject: SpaceCaslSubject) => boolean;
};

// Mirrors the abilities produced by SpaceAbilityFactory:
//  - admin/owner: can Manage Page (read + edit)
//  - reader:      can Read Page only (read-only)
const adminAbility: FakeAbility = { cannot: () => false };
const readerAbility: FakeAbility = {
  cannot: (action) => action !== SpaceCaslAction.Read,
};

describe('AuthenticationExtension.onAuthenticate', () => {
  const buildExtension = (overrides: {
    createForUser: jest.Mock;
  }) => {
    const tokenService = {
      verifyJwt: jest.fn().mockResolvedValue({ sub: 'user-1', workspaceId: 'ws-1' }),
    };
    const userRepo = {
      findById: jest.fn().mockResolvedValue({
        id: 'user-1',
        deactivatedAt: null,
        deletedAt: null,
      }),
    };
    const pageRepo = {
      findById: jest.fn().mockResolvedValue({
        id: 'page-1',
        spaceId: 'space-1',
        deletedAt: null,
      }),
    };
    const spaceAbility = { createForUser: overrides.createForUser };

    return new AuthenticationExtension(
      tokenService as any,
      userRepo as any,
      pageRepo as any,
      spaceAbility as any,
    );
  };

  const data = () =>
    ({
      documentName: 'page-1',
      token: 'tok',
      connectionConfig: { readOnly: false },
    }) as any;

  it('grants an owner (non-member) read-write access to any space', async () => {
    const ext = buildExtension({
      createForUser: jest.fn().mockResolvedValue(adminAbility),
    });
    const payload = data();

    const result = await ext.onAuthenticate(payload);

    expect(result.user.id).toBe('user-1');
    expect(payload.connectionConfig.readOnly).toBe(false);
  });

  it('grants a reader read-only access', async () => {
    const ext = buildExtension({
      createForUser: jest.fn().mockResolvedValue(readerAbility),
    });
    const payload = data();

    await ext.onAuthenticate(payload);

    expect(payload.connectionConfig.readOnly).toBe(true);
  });

  it('rejects a user with no access to the space', async () => {
    const ext = buildExtension({
      createForUser: jest.fn().mockRejectedValue(new NotFoundException()),
    });

    await expect(ext.onAuthenticate(data())).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
