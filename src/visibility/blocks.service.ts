import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';

import {
  PERSON_BLOCKED,
  PersonBlockedEvent,
  SIGHT_CHANGED,
  SightChangedEvent,
} from '../common/domain-events';
import { compareIds } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';

/** Its own class of advisory lock: 1 to 3 are those of analytics (`identity-locks.ts`). */
const PAIR_LOCK_CLASS = 4;

/**
 * The only writer of blocks, and it writes nothing else: the friendship stays, so the person
 * blocked keeps the other in their list and an unblock puts it back.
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

  /** Blocking someone already blocked changes nothing, and tells nobody a second time. */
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

    if (isNew) {
      this.eventEmitter.emit(PERSON_BLOCKED, new PersonBlockedEvent(blockerId, blockedId));
    }
    if (lost) {
      this.eventEmitter.emit(SIGHT_CHANGED, new SightChangedEvent(blockerId, blockedId, false));
    }
  }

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
}
