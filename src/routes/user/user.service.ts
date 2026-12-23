import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AnalyticsFactType, PersonalColour, Prisma, SessionJoinPolicy, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

import { inOpenSession } from '../../auth/access/open-session';
import { RecentAuthentication } from '../../auth/access/recent-authentication';
import { parseRole, RoleName } from '../../auth/access/roles';
import { normalizeEmail } from '../../common/email-address';
import { conflictViolation } from '../../common/validation/violation.exception';
import { isUniqueViolation, PrismaService } from '../../prisma/prisma.service';
import { visibleTo } from '../../visibility/visible-to';
import { AnalyticsFactService, signupFactKey } from '../analytics/analytics-fact.service';
import { CreateUserDto } from './dto/create-user.dto';
import { MeDto } from './dto/me.dto';
import { generateFriendCode, normalizeFriendCode } from './friend-code.util';

/** The columns anyone may read of a person. */
const PUBLIC_PROFILE_SELECT = {
  id: true,
  username: true,
  nickname: true,
  description: true,
  colour: true,
  createdAt: true,
} as const;

/** The columns a search hit carries. */
const PUBLIC_SEARCH_HIT_SELECT = { id: true, username: true, nickname: true } as const;

export type PublicSearchHit = Prisma.UserGetPayload<{ select: typeof PUBLIC_SEARCH_HIT_SELECT }>;

export type PublicProfile = Prisma.UserGetPayload<{ select: typeof PUBLIC_PROFILE_SELECT }>;

export interface NewOAuthUser {
  email: string;
  username: string;
  /** Null when the address is still to be confirmed. */
  emailVerifiedAt: Date | null;
}

@Injectable()
export class UserService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly facts: AnalyticsFactService,
    private readonly recentAuthentication: RecentAuthentication,
  ) {}
  private static readonly BCRYPT_SALT_ROUNDS = 10;
  private static readonly FRIEND_CODE_MAX_RETRIES = 5;

  async getMe(userId: string): Promise<MeDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        friendCode: true,
        sessionJoinPolicy: true,
        password: true,
        emailNotifications: true,
      },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    // No account is created with a code; it is minted on first read.
    const friendCode = user.friendCode ?? (await this.assignFreshFriendCode(userId));

    return {
      friendCode,
      sessionJoinPolicy: user.sessionJoinPolicy,
      hasPassword: user.password !== null,
      emailNotifications: user.emailNotifications,
    };
  }

  async updateMe(
    userId: string,
    data: { sessionJoinPolicy?: SessionJoinPolicy; emailNotifications?: boolean },
  ): Promise<MeDto> {
    if (data.sessionJoinPolicy !== undefined || data.emailNotifications !== undefined) {
      await this.prisma.user.update({
        where: { id: userId },
        data: {
          ...(data.sessionJoinPolicy !== undefined
            ? { sessionJoinPolicy: data.sessionJoinPolicy }
            : {}),
          ...(data.emailNotifications !== undefined
            ? { emailNotifications: data.emailNotifications }
            : {}),
        },
        select: { id: true },
      });
    }

    return this.getMe(userId);
  }

  async regenerateFriendCode(userId: string): Promise<MeDto> {
    await this.assignFreshFriendCode(userId);
    return this.getMe(userId);
  }

  // Resolve a user-typed friend code to a live (non-deleted) user the viewer may see.
  async findIdByFriendCode(viewerId: string, rawCode: string): Promise<string | null> {
    const friendCode = normalizeFriendCode(rawCode);
    if (!friendCode) {
      return null;
    }

    const user = await this.prisma.user.findUnique({
      where: { friendCode, AND: visibleTo(viewerId, 'person') },
      select: { id: true, deletedAt: true },
    });

    return user && !user.deletedAt ? user.id : null;
  }

  // Retries on a unique-constraint violation (P2002) so two users minting the
  // same random code don't surface an error.
  private async assignFreshFriendCode(userId: string): Promise<string> {
    for (let attempt = 0; attempt < UserService.FRIEND_CODE_MAX_RETRIES; attempt++) {
      const friendCode = generateFriendCode();

      try {
        await this.prisma.user.update({
          where: { id: userId },
          data: { friendCode },
          select: { id: true },
        });
        return friendCode;
      } catch (error: unknown) {
        if (!isUniqueViolation(error)) {
          throw error;
        }
      }
    }

    throw new ConflictException('Failed to generate a unique friend code');
  }

  async findPublicProfile(id: string): Promise<PublicProfile> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: PUBLIC_PROFILE_SELECT,
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  async findPublicProfileByUsername(username: string): Promise<PublicProfile> {
    const user = await this.prisma.user.findUnique({
      where: { username },
      select: PUBLIC_PROFILE_SELECT,
    });

    if (!user) {
      throw new NotFoundException(`User with username ${username} not found`);
    }

    return user;
  }

  /**
   * People the viewer may see whose username or nickname holds the term, best first.
   *
   * An exact username outranks a partial one: someone typing a whole handle is naming a person,
   * not browsing.
   */
  async searchPublic(
    viewerId: string | null,
    term: string,
    limit: number,
  ): Promise<PublicSearchHit[]> {
    const contains = { contains: term, mode: 'insensitive' } as const;
    const visible = visibleTo(viewerId, 'person');

    // The page of partial matches is cut in alphabetical order and may stop short of the exact
    // handle, so that one is asked for on its own.
    const [exact, partial] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          ...visible,
          deletedAt: null,
          username: { equals: term, mode: 'insensitive' },
        },
        select: PUBLIC_SEARCH_HIT_SELECT,
        orderBy: [{ username: 'asc' }],
        take: limit,
      }),
      this.prisma.user.findMany({
        where: {
          ...visible,
          deletedAt: null,
          OR: [{ username: contains }, { nickname: contains }],
        },
        select: PUBLIC_SEARCH_HIT_SELECT,
        orderBy: [{ username: 'asc' }],
        take: limit,
      }),
    ]);

    const exactIds = new Set(exact.map((user) => user.id));
    return [...exact, ...partial.filter((user) => !exactIds.has(user.id))].slice(0, limit);
  }

  /**
   * Writes the profile fields their owner edits: an absent field is left as it is, `null` clears it.
   * Another handle is how people would stop finding them, so it asks who they are again; the one
   * they already have, which a form sends with the rest, does not.
   */
  async updateMyProfile(
    id: string,
    data: {
      description?: string | null;
      nickname?: string | null;
      username?: string;
      colour?: PersonalColour;
    },
    sessionId: string | undefined,
  ): Promise<PublicProfile> {
    if (data.username !== undefined) {
      const { username } = await this.prisma.user.findUniqueOrThrow({
        where: { id },
        select: { username: true },
      });
      if (username !== data.username) {
        await this.recentAuthentication.require(id, sessionId);
      }
    }

    try {
      return await this.prisma.user.update({
        where: { id },
        data,
        select: PUBLIC_PROFILE_SELECT,
      });
    } catch (error) {
      // The handle is the only unique column this update writes, so a unique violation is a taken handle.
      if (isUniqueViolation(error)) {
        throw conflictViolation(
          `Handle ${data.username} is already taken`,
          'username',
          'USERNAME_TAKEN',
        );
      }

      throw error;
    }
  }

  async getUserRole(userId: string): Promise<RoleName> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    return parseRole(user.role);
  }

  async create(createUserDto: CreateUserDto): Promise<User> {
    const hashedPassword = await bcrypt.hash(
      createUserDto.password,
      UserService.BCRYPT_SALT_ROUNDS,
    );

    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: normalizeEmail(createUserDto.email),
          username: createUserDto.username,
          nickname: createUserDto.nickname ?? null,
          password: hashedPassword,
          emailVerifiedAt: null,
        },
      });
      await this.recordSignup(tx, user.id);
      return user;
    });
  }

  /** An account without a password, in the transaction that also writes what signs in to it. */
  async createOAuthUser(account: NewOAuthUser, tx: Prisma.TransactionClient): Promise<User> {
    const user = await tx.user.create({
      data: { ...account, email: normalizeEmail(account.email), password: null },
    });
    await this.recordSignup(tx, user.id);
    return user;
  }

  private recordSignup(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    return this.facts.record(tx, {
      type: AnalyticsFactType.SIGNUP,
      dedupeKey: signupFactKey(),
      actorUserId: userId,
    });
  }

  async updatePassword(
    userId: string,
    plainPassword: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const hashed = await bcrypt.hash(plainPassword, UserService.BCRYPT_SALT_ROUNDS);
    await db.user.update({
      where: { id: userId },
      data: { password: hashed },
    });
  }

  async findAll(params?: {
    skip?: number;
    take?: number;
    where?: Prisma.UserWhereInput;
    orderBy?: Prisma.UserOrderByWithRelationInput;
  }): Promise<User[]> {
    const query: Prisma.UserFindManyArgs = {};
    if (params?.skip !== undefined) {
      query.skip = params.skip;
    }
    if (params?.take !== undefined) {
      query.take = params.take;
    }
    if (params?.where !== undefined) {
      query.where = params.where;
    }
    if (params?.orderBy !== undefined) {
      query.orderBy = params.orderBy;
    }

    return this.prisma.user.findMany(query);
  }

  /** With a session, found only while that session of theirs is open. */
  async findOne(id: string, sessionId?: string): Promise<User> {
    const user = await this.prisma.user.findUnique({
      where: { id, ...inOpenSession(sessionId) },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  async findByEmail(email: string): Promise<User | undefined> {
    const user = await this.prisma.user.findUnique({
      where: { email: normalizeEmail(email) },
    });
    return user ?? undefined;
  }
}
