import { INestApplication, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { PassportModule } from '@nestjs/passport';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { sign } from 'jsonwebtoken';
import { FastifyInstance } from 'fastify';
import { SpaceController } from '../src/core/space/space.controller';
import { SpaceService } from '../src/core/space/services/space.service';
import { SpaceMemberService } from '../src/core/space/services/space-member.service';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import SpaceAbilityFactory from '../src/core/casl/abilities/space-ability.factory';
import WorkspaceAbilityFactory from '../src/core/casl/abilities/workspace-ability.factory';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { EnvironmentService } from '../src/integrations/environment/environment.service';
import { SpaceRole, UserRole } from '../src/common/helpers/types/permission';

const JWT_SECRET = 'space-permissions-e2e-secret';
const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const SPACE_ID = '00000000-0000-4000-8000-000000000002';

type AuthPayload = {
  sub: string;
  role: UserRole;
};

@Injectable()
class TestJwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: JWT_SECRET,
    });
  }

  validate(payload: AuthPayload) {
    return {
      user: {
        id: payload.sub,
        role: payload.role,
      },
      workspace: {
        id: WORKSPACE_ID,
      },
    };
  }
}

describe('Space permissions (authenticated API)', () => {
  let app: INestApplication;
  let server: FastifyInstance;

  const createSpace = jest.fn().mockResolvedValue({ id: SPACE_ID });
  const updateSpace = jest.fn().mockResolvedValue({ id: SPACE_ID });
  const deleteSpace = jest.fn().mockResolvedValue(undefined);

  const spaceRoles = new Map<string, SpaceRole>([
    ['member-space-admin', SpaceRole.ADMIN],
    ['member-space-reader', SpaceRole.READER],
  ]);

  const getUserSpaceRoles = jest.fn(async (userId: string) => {
    const role = spaceRoles.get(userId);
    return role ? [{ userId, role }] : [];
  });

  beforeAll(async () => {
    const spaceMemberRepo = {
      getUserSpaceRoles,
    } as unknown as SpaceMemberRepo;

    const moduleFixture = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [SpaceController],
      providers: [
        TestJwtStrategy,
        JwtAuthGuard,
        Reflector,
        WorkspaceAbilityFactory,
        {
          provide: SpaceAbilityFactory,
          useValue: new SpaceAbilityFactory(spaceMemberRepo),
        },
        {
          provide: SpaceService,
          useValue: { createSpace, updateSpace, deleteSpace },
        },
        { provide: SpaceMemberService, useValue: {} },
        { provide: SpaceMemberRepo, useValue: spaceMemberRepo },
        {
          provide: EnvironmentService,
          useValue: { isCloud: () => false },
        },
      ],
    }).compile();

    app = moduleFixture.createNestApplication(new FastifyAdapter());
    await app.init();
    server = app.getHttpAdapter().getInstance();
    await server.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function token(sub: string, role: UserRole) {
    return sign({ sub, role }, JWT_SECRET, { expiresIn: '5m' });
  }

  function post(path: string, payload: object, authToken?: string) {
    return server.inject({
      method: 'POST',
      url: path,
      headers: authToken ? { authorization: `Bearer ${authToken}` } : undefined,
      payload,
    });
  }

  describe('POST /spaces/create', () => {
    it.each([
      [UserRole.OWNER, 200],
      [UserRole.ADMIN, 403],
      [UserRole.MEMBER, 403],
    ])('returns the expected status for %s', async (role, status) => {
      const response = await post(
        '/spaces/create',
        { name: 'New space', slug: 'new-space' },
        token(`${role}-user`, role),
      );

      expect(response.statusCode).toBe(status);
      expect(createSpace).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    });
  });

  describe('POST /spaces/update', () => {
    it.each([
      [UserRole.OWNER, 'owner-user', 200],
      [UserRole.ADMIN, 'admin-user', 200],
      [UserRole.MEMBER, 'member-space-admin', 200],
      [UserRole.MEMBER, 'member-space-reader', 403],
    ])(
      'returns the expected status for %s (%s)',
      async (role, userId, status) => {
        const response = await post(
          '/spaces/update',
          {
            spaceId: SPACE_ID,
            name: 'Updated space',
            allowViewerComments: false,
          },
          token(userId, role),
        );

        expect(response.statusCode).toBe(status);
        expect(updateSpace).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      },
    );
  });

  describe('POST /spaces/delete', () => {
    it.each([
      [UserRole.OWNER, 'owner-user', 200],
      [UserRole.ADMIN, 'admin-user', 403],
      [UserRole.MEMBER, 'member-space-admin', 403],
    ])('returns the expected status for %s', async (role, userId, status) => {
      const response = await post(
        '/spaces/delete',
        { spaceId: SPACE_ID },
        token(userId, role),
      );

      expect(response.statusCode).toBe(status);
      expect(deleteSpace).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    });
  });

  it('rejects an unauthenticated request', async () => {
    const response = await post('/spaces/delete', { spaceId: SPACE_ID });

    expect(response.statusCode).toBe(401);
  });
});
