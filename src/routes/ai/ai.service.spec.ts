import { createHash } from 'node:crypto';

import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';

import { withEnv } from '../../../test/env';
import { uuidOf } from '../../../test/uuid';
import { AssistantTokens } from '../../auth/assistant/assistant-tokens';
import { PrismaService } from '../../prisma/prisma.service';
import { UserService } from '../user/user.service';
import { AiService, AiTokenError } from './ai.service';

jest.mock('../../auth/hold-account', () => ({
  holdAccount: async (where: { id: string }, tx: PrismaService) => {
    const account = await tx.user.findUnique({ where });
    return account && !account.deletedAt ? account : null;
  },
}));

const OWNER = uuidOf(1);
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

type Row = Record<string, unknown> & { id: string };

/** Just enough of Prisma for the device flow: its tables held in memory. */
function memoryPrisma(): {
  prisma: PrismaService;
  codes: Row[];
  grants: Row[];
  projects: Row[];
  users: Row[];
} {
  const codes: Row[] = [];
  const grants: Row[] = [];
  const projects: Row[] = [];
  const users: Row[] = [];
  const matches = (row: Row, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (want && typeof want === 'object' && !(want instanceof Date)) {
        const { gt, lt } = want as { gt?: Date; lt?: Date };
        return (!gt || (row[key] as Date) > gt) && (!lt || (row[key] as Date) < lt);
      }
      return row[key] === want;
    });
  const table = (rows: Row[]): Record<string, jest.Mock> => ({
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const row = {
        id: uuidOf(rows.length + 100),
        approved: null,
        userId: null,
        lastPolledAt: null,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: new Date(),
        ...data,
      };
      rows.push(row);
      return row;
    }),
    findUnique: jest.fn(
      ({ where }: { where: Record<string, unknown> }) =>
        rows.find((row) => matches(row, where)) ?? null,
    ),
    findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter((row) => matches(row, where)),
    ),
    update: jest.fn(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Object.assign(rows.find((row) => row.id === where.id) ?? {}, data),
    ),
    updateMany: jest.fn(
      ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = rows.filter((row) => matches(row, where));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
    ),
    delete: jest.fn(
      ({ where }: { where: { id: string } }) =>
        rows.splice(
          rows.findIndex((row) => row.id === where.id),
          1,
        )[0],
    ),
    deleteMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const gone = rows.filter((row) => matches(row, where));
      gone.forEach((row) => rows.splice(rows.indexOf(row), 1));
      return { count: gone.length };
    }),
  });
  const prisma = {
    aiDeviceCode: table(codes),
    aiGrant: table(grants),
    user: table(users),
    project: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        projects.filter((row) => matches(row, where)),
      ),
    },
    $transaction: jest.fn((work: (tx: unknown) => unknown) => work(prisma)),
  } as unknown as PrismaService;
  return { prisma, codes, grants, projects, users };
}

describe('AiService: connecting an assistant with a code', () => {
  let store: ReturnType<typeof memoryPrisma>;
  let service: AiService;
  let tokens: AssistantTokens;
  /** What the application's guard makes of a request an assistant sent, then the service. */
  const connect = async (authorization: string, project?: string): Promise<unknown> => {
    const { account, grant } = await tokens.verify(authorization);
    return service.connection(account.id, grant, project);
  };

  beforeEach(() => {
    withEnv({ AI_RETURN_ORIGINS: 'https://mcp.example.net, https://mcp.naucto.test:8443' });
    store = memoryPrisma();
    service = new AiService(store.prisma);
    const users = {
      findOne: jest.fn(async (id: string) => ({ id, password: 'x', deletedAt: null })),
    };
    tokens = new AssistantTokens(store.prisma, users as unknown as UserService);
    store.projects.push({ id: uuidOf(5), name: 'Cave', userId: OWNER });
    store.users.push({ id: OWNER, deletedAt: null });
  });

  it('waits for the owner, then hands out tokens that reach their project, once', async () => {
    const asked = await service.startDevice({ clientName: 'Codex on the server' });
    expect(asked.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(asked.verification_uri_complete).toContain(asked.user_code);
    expect(JSON.stringify(store.codes)).not.toContain(asked.device_code);

    await expect(service.exchangeDevice(asked.device_code)).rejects.toMatchObject({
      code: 'authorization_pending',
    });
    await expect(service.exchangeDevice(asked.device_code)).rejects.toMatchObject({
      code: 'slow_down',
    });

    await expect(service.describeDevice(asked.user_code.toLowerCase())).resolves.toMatchObject({
      clientName: 'Codex on the server',
    });
    await service.answerDevice(asked.user_code, OWNER, true);
    const tokens = await service.exchangeDevice(asked.device_code);
    expect(tokens.access_token).toMatch(/^naucto_at_[a-f0-9]{64}$/);
    expect(store.grants[0]).toMatchObject({
      userId: OWNER,
      accessTokenHash: hash(tokens.access_token),
    });
    await expect(service.exchangeDevice(asked.device_code)).rejects.toBeInstanceOf(AiTokenError);

    await expect(connect(`Bearer ${tokens.access_token}`)).resolves.toMatchObject({
      projectId: uuidOf(5),
      userId: OWNER,
    });
  });

  it('sends the browser back only to a known MCP server or to loopback', async () => {
    const asked = await service.startDevice({
      clientName: 'Codex',
      returnUrl: 'https://mcp.example.net/oauth/return?attempt=abc',
    });
    await expect(service.describeDevice(asked.user_code)).resolves.toMatchObject({
      returnUrl: 'https://mcp.example.net/oauth/return?attempt=abc',
    });
    const plain = await service.startDevice({});
    await expect(service.describeDevice(plain.user_code)).resolves.toMatchObject({
      returnUrl: null,
    });
    for (const returnUrl of [
      'http://127.0.0.1:4321/oauth/return',
      'http://localhost:4321/oauth/return',
      'https://mcp.naucto.test:8443/oauth/return',
    ]) {
      await expect(service.startDevice({ returnUrl })).resolves.toBeDefined();
    }
    for (const returnUrl of [
      // Anyone may ask for a code, so an HTTPS page of their own is still an open redirect.
      'https://naucto-login.example/oauth/return',
      'https://mcp.naucto.test/oauth/return',
      'http://mcp.example.net/oauth/return',
      'http://evil.example/oauth/return',
      'javascript:alert(1)',
      'https://user:pass@mcp.example.net/',
      'https://mcp.example.net/#x',
      'not a url',
    ]) {
      await expect(service.startDevice({ returnUrl })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('turns no approval into a grant once the account that gave it is erased', async () => {
    const asked = await service.startDevice({});
    await service.answerDevice(asked.user_code, OWNER, true);
    store.users[0]!['deletedAt'] = new Date();
    await expect(service.exchangeDevice(asked.device_code)).rejects.toMatchObject({
      code: 'access_denied',
    });
    expect(store.grants).toHaveLength(0);
  });

  it('lets a refresh token lapse once left unused for a month', async () => {
    const asked = await service.startDevice({});
    await service.answerDevice(asked.user_code, OWNER, true);
    const issued = await service.exchangeDevice(asked.device_code);
    const lapse = store.grants[0]!['refreshExpiresAt'] as Date;
    expect(lapse.getTime() - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);

    store.grants[0]!['refreshExpiresAt'] = new Date(Date.now() - 1000);
    await expect(service.refresh(issued.refresh_token)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
  });

  it('deletes the codes that expired, and only those', async () => {
    await service.startDevice({});
    const stale = await service.startDevice({});
    const staleRow = store.codes.find((row) => row['userCode'] === stale.user_code)!;
    staleRow['expiresAt'] = new Date(Date.now() - 1000);

    await expect(service.deleteExpiredDeviceCodes(new Date())).resolves.toBe(1);
    expect(store.codes).toHaveLength(1);
    expect(store.codes[0]!['userCode']).not.toBe(stale.user_code);
  });

  it('refuses what the owner refused', async () => {
    const asked = await service.startDevice({});
    await service.answerDevice(asked.user_code, OWNER, false);
    await expect(service.exchangeDevice(asked.device_code)).rejects.toMatchObject({
      code: 'access_denied',
    });
  });

  it('replaces the refresh token at each use, and a revoked grant reaches nothing', async () => {
    const asked = await service.startDevice({});
    await service.answerDevice(asked.user_code, OWNER, true);
    const first = await service.exchangeDevice(asked.device_code);
    const second = await service.refresh(first.refresh_token);
    await expect(service.refresh(first.refresh_token)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    await expect(connect(`Bearer ${first.access_token}`)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await service.revokeGrant(OWNER, store.grants[0]!.id);
    await expect(connect(`Bearer ${second.access_token}`)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.refresh(second.refresh_token)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
  });

  it('will not guess between several projects, and reaches none of somebody else', async () => {
    store.projects.push({ id: uuidOf(6), name: 'Ferry', userId: OWNER });
    const asked = await service.startDevice({});
    await service.answerDevice(asked.user_code, OWNER, true);
    const { access_token } = await service.exchangeDevice(asked.device_code);
    await expect(connect(`Bearer ${access_token}`)).rejects.toBeInstanceOf(ConflictException);
    await expect(connect(`Bearer ${access_token}`, uuidOf(6))).resolves.toMatchObject({
      projectId: uuidOf(6),
    });
    await expect(connect(`Bearer ${access_token}`, uuidOf(9))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(connect('Bearer some-jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
