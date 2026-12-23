import { randomBytes, randomInt } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AiGrant, Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';

import { AssistantGrant, hashToken } from '../../auth/assistant/assistant-tokens';
import { holdAccount } from '../../auth/hold-account';
import { siteUrls } from '../../common/site-urls';
import { getOptionalEnv } from '../../config/env';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AiConnectionDto,
  AiDeviceAuthorizationDto,
  AiDeviceRequestDto,
  AiGrantDto,
  AiReachableProjectDto,
  AiTokenDto,
  AiTokenErrorCode,
} from './dto/ai.dto';

/** Who a grant belongs to and which of their projects a request is about. */
export interface AiConnection {
  projectId: string;
  userId: string;
}

/**
 * A code lives this long; an access token, an hour; a refresh token, as long as it keeps being used
 * at least once a month, so one forgotten on a laptop stops working on its own.
 */
const DEVICE_CODE_SECONDS = 15 * 60;
const ACCESS_SECONDS = 60 * 60;
const REFRESH_IDLE_SECONDS = 30 * 24 * 60 * 60;
/** How often the waiting assistant may ask; faster is told to slow down. */
const POLL_SECONDS = 5;
/** Letters a person cannot misread for one another: no 0/O, 1/I/L, 5/S, 2/Z, 8/B. */
const CODE_ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';

const hash = hashToken;
const token = (kind: 'at' | 'rt' | 'dc'): string =>
  `naucto_${kind}_${randomBytes(32).toString('hex')}`;

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** The origins of `AI_RETURN_ORIGINS`, each as `URL.origin` spells it. */
function returnOriginsOf(list: string | undefined): Set<string> {
  return new Set(
    (list ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => new URL(entry).origin),
  );
}

/** XXXX-XXXX from the unambiguous alphabet. */
function userCodeOf(): string {
  // randomInt draws without the bias a modulo on random bytes would give some letters.
  const letters = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]);
  return `${letters.slice(0, 4).join('')}-${letters.slice(4).join('')}`;
}

/** An answer of the token endpoint that is not tokens, in the shape RFC 8628 and RFC 6749 give it. */
export class AiTokenError extends HttpException {
  constructor(
    readonly code: AiTokenErrorCode,
    description: string,
  ) {
    super({ error: code, error_description: description }, HttpStatus.BAD_REQUEST);
  }
}

const grantOf = (grant: AiGrant): AiGrantDto => ({
  id: grant.id,
  clientName: grant.clientName,
  createdAt: grant.createdAt,
  lastUsedAt: grant.lastUsedAt,
});

/**
 * How an assistant reaches an account: the OAuth device flow (RFC 8628). The assistant asks for a
 * code, shows it, and waits; the owner types it on Naucto and approves; the assistant then gets
 * an access token and a refresh token. Nothing is copied by hand and nothing lives forever: the
 * access token lasts an hour, the refresh token is replaced each time it is used, and a grant is
 * revoked from the settings. A grant reaches every project the account owns, never one it only
 * collaborates on.
 */
@Injectable()
export class AiService {
  /** The MCP servers an approval may send the browser back to, besides one on loopback. */
  private readonly returnOrigins = returnOriginsOf(getOptionalEnv('AI_RETURN_ORIGINS'));

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The page the approval sends the browser back to. Anyone can ask for a code and send its link
   * to someone, so the page must be an MCP server this deployment knows (`AI_RETURN_ORIGINS`), or
   * one on the person's own machine: never an address the asker chose. Never with credentials or a
   * fragment.
   */
  private returnUrlOf(value: string): string {
    let url: URL;
    try {
      url = new URL(value);
    } catch (error) {
      throw new BadRequestException('returnUrl is not a URL', { cause: error });
    }
    const allowed =
      (['http:', 'https:'].includes(url.protocol) && LOOPBACK.has(url.hostname)) ||
      (url.protocol === 'https:' && this.returnOrigins.has(url.origin));
    if (!allowed || url.username || url.password || url.hash) {
      throw new BadRequestException(
        'returnUrl must be on loopback or on an MCP server of AI_RETURN_ORIGINS',
      );
    }
    return url.href;
  }

  // ---- the device flow ----------------------------------------------------------------------

  async startDevice(request: AiDeviceRequestDto): Promise<AiDeviceAuthorizationDto> {
    const returnUrl = request.returnUrl === undefined ? null : this.returnUrlOf(request.returnUrl);
    const deviceCode = token('dc');
    const userCode = userCodeOf();
    await this.prisma.aiDeviceCode.create({
      data: {
        deviceCodeHash: hash(deviceCode),
        userCode,
        clientName: (request.clientName ?? 'Assistant').slice(0, 80),
        returnUrl,
        expiresAt: new Date(Date.now() + DEVICE_CODE_SECONDS * 1000),
      },
    });
    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: siteUrls.connect(),
      verification_uri_complete: siteUrls.connect(userCode),
      expires_in: DEVICE_CODE_SECONDS,
      interval: POLL_SECONDS,
    };
  }

  /** What the person is asked to approve, while the code is still waiting. */
  async describeDevice(
    userCode: string,
  ): Promise<{ clientName: string; expiresAt: Date; returnUrl: string | null }> {
    const code = await this.prisma.aiDeviceCode.findUnique({
      where: { userCode: userCode.toUpperCase() },
    });
    if (!code || code.approved !== null || code.expiresAt.getTime() <= Date.now()) {
      throw new NotFoundException('No such code, or it expired or was already answered');
    }
    return {
      clientName: code.clientName,
      expiresAt: code.expiresAt,
      returnUrl: code.returnUrl ?? null,
    };
  }

  async answerDevice(userCode: string, userId: string, approved: boolean): Promise<void> {
    const answered = await this.prisma.aiDeviceCode.updateMany({
      where: { userCode: userCode.toUpperCase(), approved: null, expiresAt: { gt: new Date() } },
      data: { approved, userId },
    });
    if (answered.count !== 1) {
      throw new NotFoundException('No such code, or it expired or was already answered');
    }
  }

  private async issue(
    userId: string,
    clientName: string,
    tx: Prisma.TransactionClient,
  ): Promise<AiTokenDto> {
    const access = token('at');
    const refresh = token('rt');
    await tx.aiGrant.create({
      data: {
        userId,
        clientName,
        accessTokenHash: hash(access),
        accessExpiresAt: new Date(Date.now() + ACCESS_SECONDS * 1000),
        refreshTokenHash: hash(refresh),
        refreshExpiresAt: new Date(Date.now() + REFRESH_IDLE_SECONDS * 1000),
      },
    });
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
    };
  }

  /** The device code the assistant waits on, swapped for tokens once the person approved it. */
  async exchangeDevice(deviceCode: string): Promise<AiTokenDto> {
    const code = await this.prisma.aiDeviceCode.findUnique({
      where: { deviceCodeHash: hash(deviceCode) },
    });
    if (!code || code.expiresAt.getTime() <= Date.now()) {
      throw new AiTokenError('expired_token', 'The code expired: ask for a new one');
    }
    if (code.approved === false) {
      await this.prisma.aiDeviceCode.delete({ where: { id: code.id } });
      throw new AiTokenError('access_denied', 'The owner refused this connection');
    }
    if (code.approved === null || !code.userId) {
      const tooSoon =
        code.lastPolledAt && Date.now() - code.lastPolledAt.getTime() < POLL_SECONDS * 1000;
      await this.prisma.aiDeviceCode.update({
        where: { id: code.id },
        data: { lastPolledAt: new Date() },
      });
      throw tooSoon
        ? new AiTokenError('slow_down', `Ask at most every ${String(POLL_SECONDS)} seconds`)
        : new AiTokenError('authorization_pending', 'Waiting for the owner to enter the code');
    }
    const { id, userId, clientName } = code;
    return this.prisma.$transaction(async (tx) => {
      // Held, so that whatever disconnects the assistants of the account, an erasure included, finds
      // the grant made here or has already taken the code.
      if (!(await holdAccount({ id: userId }, tx))) {
        throw new AiTokenError('access_denied', 'The account that approved this code is gone');
      }
      // Two polls at once cannot both turn one approval into two grants.
      const consumed = await tx.aiDeviceCode.deleteMany({ where: { id } });
      if (consumed.count !== 1) {
        throw new AiTokenError('expired_token', 'The code was already used');
      }
      return this.issue(userId, clientName, tx);
    });
  }

  /** A refresh token swapped for new tokens; the old one stops working. */
  async refresh(refreshToken: string): Promise<AiTokenDto> {
    const access = token('at');
    const refresh = token('rt');
    const now = Date.now();
    const rotated = await this.prisma.aiGrant.updateMany({
      where: {
        refreshTokenHash: hash(refreshToken),
        revokedAt: null,
        refreshExpiresAt: { gt: new Date(now) },
      },
      data: {
        accessTokenHash: hash(access),
        accessExpiresAt: new Date(now + ACCESS_SECONDS * 1000),
        refreshTokenHash: hash(refresh),
        refreshExpiresAt: new Date(now + REFRESH_IDLE_SECONDS * 1000),
      },
    });
    if (rotated.count !== 1) {
      throw new AiTokenError(
        'invalid_grant',
        'This connection was revoked, left unused too long, or the token already used',
      );
    }
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
    };
  }

  /** Codes past their quarter of an hour, which nothing polled to the end. */
  async deleteExpiredDeviceCodes(now: Date): Promise<number> {
    const { count } = await this.prisma.aiDeviceCode.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return count;
  }

  // ---- grants -------------------------------------------------------------------------------

  async listGrants(userId: string): Promise<AiGrantDto[]> {
    const grants = await this.prisma.aiGrant.findMany({
      where: { userId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return grants.map(grantOf);
  }

  /** One call cuts the assistant off everywhere. */
  async revokeGrant(userId: string, grantId: string): Promise<void> {
    const revoked = await this.prisma.aiGrant.updateMany({
      where: { id: grantId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count === 0) {
      throw new NotFoundException('No such connection');
    }
  }

  /** Cuts off every assistant of the account, and those approved that have not come for their tokens. */
  async revokeAllGrants(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await holdAccount({ id: userId }, tx);
      await tx.aiDeviceCode.deleteMany({ where: { userId, approved: true } });
      await tx.aiGrant.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
  }

  // ---- what a request reaches ----------------------------------------------------------------

  private ownedBy(userId: string, projectHint?: string): Prisma.ProjectWhereInput {
    if (projectHint !== undefined && projectHint !== '' && !isUUID(projectHint)) {
      throw new UnauthorizedException('This connection does not reach that project');
    }
    return { userId, ...(projectHint ? { id: projectHint.toLowerCase() } : {}) };
  }

  /**
   * The project a request is about: the one `X-Naucto-Project` names, or the only one the account
   * owns. With several and none named, the server will not guess.
   */
  async connection(
    userId: string,
    grant: AssistantGrant,
    projectHint?: string,
  ): Promise<AiConnection & AiConnectionDto> {
    const reachable = await this.prisma.project.findMany({
      where: this.ownedBy(userId, projectHint),
      select: { id: true, name: true },
      orderBy: { id: 'asc' },
      take: 2,
    });
    const [project] = reachable;
    if (!project) {
      throw new UnauthorizedException(
        projectHint
          ? 'This connection does not reach that project'
          : 'This account owns no project',
      );
    }
    if (reachable.length > 1) {
      throw new ConflictException(
        'This connection reaches several projects: send X-Naucto-Project',
      );
    }
    return {
      projectId: project.id,
      userId,
      name: project.name,
      expiresAt: grant.expiresAt,
    };
  }

  /** Every project the connection reaches, whatever project the request names. */
  async reachable(userId: string): Promise<AiReachableProjectDto[]> {
    const projects = await this.prisma.project.findMany({
      where: this.ownedBy(userId),
      select: { id: true, name: true, aiWorkspace: { select: { updatedAt: true } } },
      orderBy: { id: 'asc' },
    });
    return projects.map((project) => ({
      projectId: project.id,
      name: project.name,
      draftUpdatedAt: project.aiWorkspace?.updatedAt ?? null,
    }));
  }
}
