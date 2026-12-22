import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';

import {
  PERSON_BLOCKED,
  PersonBlockedEvent,
  SIGHT_CHANGED,
  SightChangedEvent,
} from '../common/domain-events';
import { PageRequest, toSkipTake } from '../common/dto/pagination-query.dto';
import { compareIds } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';

/** Its own class of advisory lock: 1 to 3 are those of analytics (`identity-locks.ts`). */
const PAIR_LOCK_CLASS = 4;

export interface BlockedPerson {
  id: string;
  username: string;
  nickname: string | null;
  /** ISO 8601. */
  since: string;
}

export interface BlockedPeoplePage {
  people: BlockedPerson[];
  total: number;
  page: number;
  limit: number;
}

/** The owner of a project adding somebody to it. */
export interface Addition {
  projectId: string;
  ownerId: string;
  memberId: string;
}

/**
 * The only writer of blocks, and it writes nothing else: the friendship and the projects of the two
 * stay, so the person blocked sees no difference and an unblock has nothing to put back.
 */
@Injectable()
export class BlocksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * One change at a time between two people. Without it, two who unblock each other at once would
   * each still find the other's block, and neither would be told that they are visible again.
   */
  private async lockPair(tx: Prisma.TransactionClient, one: string, other: string): Promise<void> {
    const pair = [one, other].sort(compareIds).join();
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAIR_LOCK_CLASS}::int, hashtext(${pair}))`;
  }

  /** Whether the other side blocks too, in which case neither saw the other's activity already. */
  private async isBlockedBack(
    tx: Prisma.TransactionClient,
    blockerId: string,
    blockedId: string,
  ): Promise<boolean> {
    return (
      (await tx.userBlock.count({ where: { blockerId: blockedId, blockedId: blockerId } })) > 0
    );
  }

  /** Those `blockerId` blocked, the latest first. Nobody is ever told who blocked them. */
  async list(blockerId: string, query: PageRequest): Promise<BlockedPeoplePage> {
    const { skip, take } = toSkipTake(query);
    const where = { blockerId, blocked: { deletedAt: null } } satisfies Prisma.UserBlockWhereInput;
    const [blocks, total] = await this.prisma.$transaction([
      this.prisma.userBlock.findMany({
        where,
        select: {
          createdAt: true,
          blocked: { select: { id: true, username: true, nickname: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
      }),
      this.prisma.userBlock.count({ where }),
    ]);

    return {
      people: blocks.map(({ blocked, createdAt }) => ({
        id: blocked.id,
        username: blocked.username,
        nickname: blocked.nickname,
        since: createdAt.toISOString(),
      })),
      total,
      page: query.page ?? 1,
      limit: take,
    };
  }

  /**
   * Blocking someone already blocked changes nothing and tells nobody a second time. It resolves
   * once what hangs on the block is done, so whoever blocks reads it everywhere from then on.
   */
  async block(blockerId: string, blockedId: string): Promise<void> {
    if (blockerId === blockedId) {
      throw new BadRequestException('Cannot block yourself');
    }
    const blocked = await this.prisma.user.findUnique({
      where: { id: blockedId },
      select: { deletedAt: true },
    });
    if (!blocked || blocked.deletedAt) {
      throw new NotFoundException('User not found');
    }

    const { isNew, lost } = await this.prisma.$transaction(async (tx) => {
      await this.lockPair(tx, blockerId, blockedId);
      const { count } = await tx.userBlock.createMany({
        data: [{ blockerId, blockedId }],
        skipDuplicates: true,
      });
      const isNew = count > 0;
      return { isNew, lost: isNew && !(await this.isBlockedBack(tx, blockerId, blockedId)) };
    });

    if (lost) {
      await this.eventEmitter.emitAsync(
        SIGHT_CHANGED,
        new SightChangedEvent(blockerId, blockedId, false),
      );
    }
    if (isNew) {
      await this.eventEmitter.emitAsync(
        PERSON_BLOCKED,
        new PersonBlockedEvent(blockerId, blockedId),
      );
    }
  }

  /** Unblocking someone who is not blocked changes nothing either. */
  async unblock(blockerId: string, blockedId: string): Promise<void> {
    const regained = await this.prisma.$transaction(async (tx) => {
      await this.lockPair(tx, blockerId, blockedId);
      const { count } = await tx.userBlock.deleteMany({ where: { blockerId, blockedId } });
      return count > 0 && !(await this.isBlockedBack(tx, blockerId, blockedId));
    });

    if (regained) {
      this.eventEmitter.emit(SIGHT_CHANGED, new SightChangedEvent(blockerId, blockedId, true));
    }
  }

  /**
   * Keeps with the block, when the member blocked the owner, that they were added while it stood:
   * `worksOn` leaves the project out for them. It goes with the block, so nothing has to undo it.
   *
   * Called in the transaction that adds them. The lock puts the whole addition before or after a
   * block or an unblock made at the same moment.
   */
  async noteAddition(
    tx: Prisma.TransactionClient,
    { projectId, ownerId, memberId }: Addition,
  ): Promise<void> {
    await this.lockPair(tx, ownerId, memberId);
    const block = await tx.userBlock.findUnique({
      where: { blockerId_blockedId: { blockerId: memberId, blockedId: ownerId } },
      select: { id: true },
    });
    if (block) {
      await tx.userBlock.update({
        where: { id: block.id },
        data: { addedTo: { connect: { id: projectId } } },
      });
    }
  }
}
