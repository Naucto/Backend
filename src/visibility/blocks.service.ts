import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';

import { SIGHT_CHANGED, SightChangedEvent } from '../common/domain-events';
import { PrismaService } from '../prisma/prisma.service';

/**
 * The only writer of blocks. A block touches nothing else: the friendship stays, so the person
 * blocked keeps the other in their list and an unblock puts everything back.
 */
@Injectable()
export class BlocksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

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

    const lost = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.userBlock.createMany({
        data: [{ blockerId, blockedId }],
        skipDuplicates: true,
      });
      return count > 0 && !(await this.isBlockedBack(tx, blockerId, blockedId));
    });

    if (lost) {
      this.eventEmitter.emit(SIGHT_CHANGED, new SightChangedEvent(blockerId, blockedId, false));
    }
  }

  async unblock(blockerId: string, blockedId: string): Promise<void> {
    const regained = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.userBlock.deleteMany({ where: { blockerId, blockedId } });
      return count > 0 && !(await this.isBlockedBack(tx, blockerId, blockedId));
    });

    if (regained) {
      this.eventEmitter.emit(SIGHT_CHANGED, new SightChangedEvent(blockerId, blockedId, true));
    }
  }
}
