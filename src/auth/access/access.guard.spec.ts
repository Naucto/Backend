import {
  Controller,
  Get,
  HttpStatus,
  INestApplication,
  NotFoundException,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { withEnv } from '../../../test/env';
import { uuidOf } from '../../../test/uuid';
import { PrismaService } from '../../prisma/prisma.service';
import { UserService } from '../../routes/user/user.service';
import { AssistantTokens } from '../assistant/assistant-tokens';
import { STAFF_SCOPE } from '../auth.types';
import { JwtStrategy } from '../strategies/jwt.strategy';
import {
  AllowedWhileSuspended,
  Public,
  RequiresAssistant,
  RequiresAuth,
  RequiresRecentAuth,
  RequiresRole,
  RequiresStaffSession,
  STAFF_SESSION_REQUIRED,
} from './access.decorators';
import { AccessGuard } from './access.guard';
import { RecentAuthentication } from './recent-authentication';
import { ADMIN, MODERATOR, RoleName, USER, VIEWER } from './roles';
import { ACCOUNT_SUSPENDED } from './suspension';

const SECRET = 'access-guard-spec-secret';

const PLAIN_USER = uuidOf(1);
const MODERATOR_USER = uuidOf(2);
const ADMIN_USER = uuidOf(3);
const DELETED_USER = uuidOf(4);
const SUSPENDED_USER = uuidOf(5);
const SUSPENDED_MODERATOR = uuidOf(6);
const LAPSED_USER = uuidOf(7);
const VIEWER_USER = uuidOf(8);

const ROLES: Record<string, RoleName> = {
  [PLAIN_USER]: USER,
  [MODERATOR_USER]: MODERATOR,
  [ADMIN_USER]: ADMIN,
  [DELETED_USER]: ADMIN,
  [SUSPENDED_USER]: USER,
  [SUSPENDED_MODERATOR]: MODERATOR,
  [LAPSED_USER]: USER,
  [VIEWER_USER]: VIEWER,
};

const SUSPENDED_UNTIL = new Date('2999-01-01T00:00:00.000Z');
const SUSPENSIONS: Record<string, { suspendedAt: Date; suspendedUntil: Date | null }> = {
  [SUSPENDED_USER]: { suspendedAt: new Date('2026-01-01'), suspendedUntil: SUSPENDED_UNTIL },
  [SUSPENDED_MODERATOR]: { suspendedAt: new Date('2026-01-01'), suspendedUntil: null },
  [LAPSED_USER]: { suspendedAt: new Date('2020-01-01'), suspendedUntil: new Date('2020-01-02') },
};

type Caller = { user: { id: string } | null };

@Controller('probe')
@RequiresAuth()
class ProbeController {
  @Public()
  @Get('public')
  open(@Req() req: { user?: { id: string } | null }): Caller {
    return { user: req.user ? { id: req.user.id } : null };
  }

  @Get('auth')
  signedIn(@Req() req: { user: { id: string } }): Caller {
    return { user: { id: req.user.id } };
  }

  @RequiresRole(MODERATOR)
  @Get('moderator')
  moderator(): void {}

  @RequiresRole(ADMIN)
  @Get('admin')
  admin(): void {}

  @Post('write')
  write(): void {}

  @AllowedWhileSuspended()
  @Post('leave')
  leave(): void {}

  @RequiresRecentAuth()
  @Post('sensitive')
  sensitive(): void {}

  @Public()
  @Post('public-write')
  publicWrite(): void {}

  @RequiresStaffSession(MODERATOR)
  @Get('staff')
  staff(): void {}

  @RequiresStaffSession(ADMIN)
  @Get('staff-admin')
  staffAdmin(): void {}

  @RequiresStaffSession(MODERATOR)
  @Post('staff-write')
  staffWrite(): void {}
}

@Controller('assistant')
@RequiresAssistant()
class AssistantProbeController {
  @Get()
  read(@Req() req: { user: { id: string }; authInfo: { assistantGrant: { id: string } } }): {
    user: string;
    grant: string;
  } {
    return { user: req.user.id, grant: req.authInfo.assistantGrant.id };
  }

  @Post()
  write(): void {}
}

/** An assistant's token for each account, as the device flow would have handed it out. */
const assistantTokenFor = (userId: string): string => `Bearer naucto_at_${userId}`;

@Controller('bare')
class BareController {
  @Get()
  unannotated(): void {}
}

describe('AccessGuard', () => {
  /** What the session a token names is found to be. */
  let session: { authenticatedAt: Date | null } | null = null;
  let app: INestApplication;
  const userService = {
    findOne: jest.fn(async (id: string) => {
      if (ROLES[id] === undefined) {
        throw new NotFoundException();
      }
      return {
        id,
        password: 'hash',
        deletedAt: id === DELETED_USER ? new Date() : null,
        suspendedAt: null,
        suspendedUntil: null,
        ...SUSPENSIONS[id],
      };
    }),
    getUserRole: jest.fn(async (id: string) => ROLES[id] ?? USER),
  };
  const tokenFor = (userId: string): string =>
    `Bearer ${new JwtService({ secret: SECRET }).sign({ sub: userId, email: 'someone@example.com' })}`;
  const staffTokenFor = (userId: string): string =>
    `Bearer ${new JwtService({ secret: SECRET }).sign({ sub: userId, email: 'someone@example.com', scope: STAFF_SCOPE })}`;

  beforeEach(async () => {
    jest.clearAllMocks();
    withEnv({ JWT_SECRET: SECRET });
    const module = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [ProbeController, BareController, AssistantProbeController],
      providers: [
        JwtStrategy,
        { provide: UserService, useValue: userService },
        RecentAuthentication,
        {
          provide: PrismaService,
          useValue: {
            refreshToken: { findFirst: async () => session },
            user: { findUniqueOrThrow: async () => ({ password: 'hash', linkedAccounts: [] }) },
          },
        },
        { provide: APP_GUARD, useClass: AccessGuard },
        {
          provide: AssistantTokens,
          useValue: {
            verify: async (authorization?: string) => {
              const id = authorization?.replace('Bearer naucto_at_', '') ?? '';
              if (!authorization?.startsWith('Bearer naucto_at_') || ROLES[id] === undefined) {
                throw new UnauthorizedException();
              }
              const account = await userService.findOne(id);
              if (account.deletedAt) {
                throw new UnauthorizedException();
              }
              return { account, grant: { id: `grant-of-${id}`, expiresAt: new Date() } };
            },
          },
        },
      ],
    }).compile();

    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('a public route', () => {
    it('lets an anonymous caller through, with no user', async () => {
      const response = await request(app.getHttpServer()).get('/probe/public');

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body).toEqual({ user: null });
    });

    it('identifies a caller presenting a valid token', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/public')
        .set('Authorization', tokenFor(PLAIN_USER));

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body).toEqual({ user: { id: PLAIN_USER } });
    });

    it('lets a caller with a bad token through, with no user', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/public')
        .set('Authorization', 'Bearer not-a-token');

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body).toEqual({ user: null });
    });
  });

  describe('a route requiring authentication', () => {
    it('refuses an anonymous caller', async () => {
      const response = await request(app.getHttpServer()).get('/probe/auth');

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('lets a signed-in user through', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/auth')
        .set('Authorization', tokenFor(PLAIN_USER));

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body).toEqual({ user: { id: PLAIN_USER } });
    });

    it('refuses a still-valid token whose account was deleted', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/auth')
        .set('Authorization', tokenFor(DELETED_USER));

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });
  });

  describe('a route requiring a recent authentication', () => {
    const change = async (userId: string): Promise<request.Response> => {
      const token = new JwtService({ secret: SECRET }).sign({
        sub: userId,
        email: 'someone@example.com',
        sid: uuidOf(99),
      });
      return request(app.getHttpServer())
        .post('/probe/sensitive')
        .set('Authorization', `Bearer ${token}`);
    };
    const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);

    it('lets through whoever proved who they are less than fifteen minutes ago', async () => {
      session = { authenticatedAt: minutesAgo(14) };

      expect((await change(PLAIN_USER)).status).toBe(HttpStatus.CREATED);
    });

    it.each([
      ['whoever did longer ago', () => ({ authenticatedAt: minutesAgo(16) })],
      ['a session that ended', () => null],
    ])('asks again of %s, without a 401', async (_case, found) => {
      session = found();

      const response = await change(PLAIN_USER);

      expect(response.status).toBe(HttpStatus.FORBIDDEN);
      expect(response.body).toMatchObject({
        code: 'REAUTHENTICATION_REQUIRED',
        methods: ['password'],
      });
    });

    it('refuses a suspended account for being suspended, not for being away', async () => {
      session = null;

      expect((await change(SUSPENDED_USER)).body).toMatchObject({ code: ACCOUNT_SUSPENDED });
    });

    it('refuses an anonymous caller', async () => {
      await request(app.getHttpServer()).post('/probe/sensitive').expect(HttpStatus.UNAUTHORIZED);
    });
  });

  describe('a route requiring a role', () => {
    it.each([
      ['a moderator', '/probe/moderator', MODERATOR_USER, HttpStatus.OK],
      ['an admin, who outranks it', '/probe/moderator', ADMIN_USER, HttpStatus.OK],
      ['a plain user', '/probe/moderator', PLAIN_USER, HttpStatus.FORBIDDEN],
      ['an admin', '/probe/admin', ADMIN_USER, HttpStatus.OK],
      ['a moderator, who ranks below it', '/probe/admin', MODERATOR_USER, HttpStatus.FORBIDDEN],
    ])('answers %s on %s with %s', async (_caller, path, userId, status) => {
      const response = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', tokenFor(userId));

      expect(response.status).toBe(status);
    });

    it('refuses an anonymous caller before looking any role up', async () => {
      const response = await request(app.getHttpServer()).get('/probe/moderator');

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(userService.getUserRole).not.toHaveBeenCalled();
    });
  });

  describe('a route requiring a staff session', () => {
    it('refuses the token of a site sign-in whatever its role, and names the refusal', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/staff')
        .set('Authorization', tokenFor(ADMIN_USER));

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(response.body).toMatchObject({ code: STAFF_SESSION_REQUIRED });
      expect(userService.getUserRole).not.toHaveBeenCalled();
    });

    it.each([
      ['a moderator', '/probe/staff', MODERATOR_USER, HttpStatus.OK],
      ['an admin, who outranks it', '/probe/staff', ADMIN_USER, HttpStatus.OK],
      ['an account that lost its role', '/probe/staff', PLAIN_USER, HttpStatus.FORBIDDEN],
      ['an admin', '/probe/staff-admin', ADMIN_USER, HttpStatus.OK],
      [
        'a moderator, who ranks below it',
        '/probe/staff-admin',
        MODERATOR_USER,
        HttpStatus.FORBIDDEN,
      ],
    ])('answers the staff token of %s on %s with %s', async (_caller, path, userId, status) => {
      const response = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', staffTokenFor(userId));

      expect(response.status).toBe(status);
    });

    it('refuses an anonymous caller', async () => {
      const response = await request(app.getHttpServer()).get('/probe/staff');

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(response.body).not.toHaveProperty('code');
    });

    it.each([
      ['asks for an account', '/probe/auth'],
      ['asks for a role its account holds', '/probe/admin'],
    ])('never lets a staff token open a site route that %s', async (_case, path) => {
      const response = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', staffTokenFor(ADMIN_USER));

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(userService.getUserRole).not.toHaveBeenCalled();
    });

    it('identifies nobody on a public route from a staff token', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/public')
        .set('Authorization', staffTokenFor(ADMIN_USER));

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body).toEqual({ user: null });
    });
  });

  describe('a viewer', () => {
    it.each([
      ['a route moderators act on', '/probe/staff'],
      ['a route only admins act on', '/probe/staff-admin'],
    ])('reads %s in the admin console', async (_case, path) => {
      const response = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', staffTokenFor(VIEWER_USER));

      expect(response.status).toBe(HttpStatus.OK);
    });

    it('writes nothing there', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/staff-write')
        .set('Authorization', staffTokenFor(VIEWER_USER));

      expect(response.status).toBe(HttpStatus.FORBIDDEN);
    });

    it('still needs the staff sign-in to read the console', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/staff')
        .set('Authorization', tokenFor(VIEWER_USER));

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(response.body).toMatchObject({ code: STAFF_SESSION_REQUIRED });
    });

    it('holds no staff role on the site, where it is an ordinary account', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/moderator')
        .set('Authorization', tokenFor(VIEWER_USER));

      expect(response.status).toBe(HttpStatus.FORBIDDEN);
    });

    it('does not lend its reach to a moderator, who ranks above it', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/staff-admin')
        .set('Authorization', staffTokenFor(MODERATOR_USER));

      expect(response.status).toBe(HttpStatus.FORBIDDEN);
    });

    it('lets a moderator write where the route asks for a moderator', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/staff-write')
        .set('Authorization', staffTokenFor(MODERATOR_USER));

      expect(response.status).toBe(HttpStatus.CREATED);
    });
  });

  describe('a suspended account', () => {
    it('still reads', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/auth')
        .set('Authorization', tokenFor(SUSPENDED_USER));

      expect(response.status).toBe(HttpStatus.OK);
    });

    it('is refused a write, and told until when', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/write')
        .set('Authorization', tokenFor(SUSPENDED_USER));

      expect(response.status).toBe(HttpStatus.FORBIDDEN);
      expect(response.body).toMatchObject({
        code: ACCOUNT_SUSPENDED,
        until: SUSPENDED_UNTIL.toISOString(),
      });
    });

    it('keeps a write the route leaves open to it', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/leave')
        .set('Authorization', tokenFor(SUSPENDED_USER));

      expect(response.status).toBe(HttpStatus.CREATED);
    });

    it('is not held back on a public write, which acts for nobody', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/public-write')
        .set('Authorization', tokenFor(SUSPENDED_USER));

      expect(response.status).toBe(HttpStatus.CREATED);
    });

    it.each([
      ['the token of a site sign-in', '/probe/moderator', tokenFor],
      ['a staff token', '/probe/staff', staffTokenFor],
    ])('holds no staff power with %s, even to read', async (_case, path, token) => {
      const response = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', token(SUSPENDED_MODERATOR));

      expect(response.status).toBe(HttpStatus.FORBIDDEN);
      expect(response.body).toMatchObject({ code: ACCOUNT_SUSPENDED, until: null });
    });

    it('writes again once its suspension has run out, with nothing to clear', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/write')
        .set('Authorization', tokenFor(LAPSED_USER));

      expect(response.status).toBe(HttpStatus.CREATED);
    });

    it('leaves an account in good standing alone', async () => {
      const response = await request(app.getHttpServer())
        .post('/probe/write')
        .set('Authorization', tokenFor(PLAIN_USER));

      expect(response.status).toBe(HttpStatus.CREATED);
    });
  });

  describe('a route declaring nothing', () => {
    it.each([
      ['an anonymous caller', undefined, HttpStatus.UNAUTHORIZED],
      ['a moderator', MODERATOR_USER, HttpStatus.FORBIDDEN],
      ['an admin', ADMIN_USER, HttpStatus.OK],
    ])('is admin-only: %s', async (_caller, userId, status) => {
      const pending = request(app.getHttpServer()).get('/bare');
      const response = await (userId === undefined
        ? pending
        : pending.set('Authorization', tokenFor(userId)));

      expect(response.status).toBe(status);
    });
  });

  describe('a route an assistant calls', () => {
    it('takes an assistant token, as the account it acts for, and no session token', async () => {
      const read = await request(app.getHttpServer())
        .get('/assistant')
        .set('Authorization', assistantTokenFor(PLAIN_USER));
      expect(read.status).toBe(HttpStatus.OK);
      expect(read.body).toEqual({ user: PLAIN_USER, grant: `grant-of-${PLAIN_USER}` });

      const session = await request(app.getHttpServer())
        .get('/assistant')
        .set('Authorization', tokenFor(PLAIN_USER));
      expect(session.status).toBe(HttpStatus.UNAUTHORIZED);
      expect((await request(app.getHttpServer()).get('/assistant')).status).toBe(
        HttpStatus.UNAUTHORIZED,
      );
    });

    it('is no session anywhere else', async () => {
      const response = await request(app.getHttpServer())
        .get('/probe/auth')
        .set('Authorization', assistantTokenFor(PLAIN_USER));

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('lets the assistant of a suspended account read, and write nothing', async () => {
      const read = await request(app.getHttpServer())
        .get('/assistant')
        .set('Authorization', assistantTokenFor(SUSPENDED_USER));
      expect(read.status).toBe(HttpStatus.OK);

      const write = await request(app.getHttpServer())
        .post('/assistant')
        .set('Authorization', assistantTokenFor(SUSPENDED_USER));
      expect(write.status).toBe(HttpStatus.FORBIDDEN);
      expect(write.body).toMatchObject({ code: ACCOUNT_SUSPENDED });
    });

    it('refuses the assistant of a deleted account', async () => {
      const response = await request(app.getHttpServer())
        .get('/assistant')
        .set('Authorization', assistantTokenFor(DELETED_USER));

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });
  });
});
