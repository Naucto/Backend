import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { hidingActivityOf, hidingAnyOf, Look, Pair, Sight, visibleTo } from './visible-to';

/** Somebody added to a project by an owner they had blocked. */
export interface UnawareMember {
  projectId: string;
  memberId: string;
}

/**
 * The rule of `visibleTo`, for a reader that already holds the ids. One that is about to query
 * people puts `visibleTo` in its query instead, which costs nothing more.
 */
@Injectable()
export class VisibilityService {
  constructor(private readonly prisma: PrismaService) {}

  /** Those of `personIds` the viewer may see, in one query whatever their number. */
  async visibleAmong(
    viewerId: string | null,
    personIds: string[],
    sight: Sight,
  ): Promise<Set<string>> {
    if (viewerId === null || personIds.length === 0) {
      return new Set(personIds);
    }

    const visible = await this.prisma.user.findMany({
      where: { id: { in: personIds }, ...visibleTo(viewerId, sight) },
      select: { id: true },
    });

    return new Set(visible.map((person) => person.id));
  }

  async canSee({ viewerId, personId, sight }: Look): Promise<boolean> {
    return (await this.visibleAmong(viewerId, [personId], sight)).has(personId);
  }

  /** Those of `personIds` whose activity the viewer may not see, each with the time it began. */
  async hiddenSince(viewerId: string, personIds: string[]): Promise<Map<string, Date>> {
    if (personIds.length === 0) {
      return new Map();
    }

    const blocks = await this.prisma.userBlock.findMany({
      where: hidingActivityOf(viewerId, personIds),
      select: { blockerId: true, blockedId: true, createdAt: true },
      // The last to write a key is the first of the two blocks.
      orderBy: { createdAt: 'desc' },
    });

    return new Map(
      blocks.map(({ blockerId, blockedId, createdAt }) => [
        blockerId === viewerId ? blockedId : blockerId,
        createdAt,
      ]),
    );
  }

  /** Those of the pairs whose viewer does not see the person, in one query whatever their number. */
  async hiddenAmong(pairs: Pair[]): Promise<Pair[]> {
    if (pairs.length === 0) {
      return [];
    }

    const blocks = await this.prisma.userBlock.findMany({
      where: hidingAnyOf(pairs),
      select: { blockerId: true, blockedId: true },
    });

    return blocks.map(({ blockerId, blockedId }) => ({ viewerId: blockerId, personId: blockedId }));
  }

  /** Those on these projects that `worksOn` leaves out, in one query whatever the number. */
  async unawareMembersOf(projectIds: string[]): Promise<UnawareMember[]> {
    if (projectIds.length === 0) {
      return [];
    }

    const among = { id: { in: projectIds } };
    const blocks = await this.prisma.userBlock.findMany({
      where: { addedTo: { some: among } },
      select: { blockerId: true, addedTo: { where: among, select: { id: true } } },
    });

    return blocks.flatMap(({ blockerId, addedTo }) =>
      addedTo.map(({ id }) => ({ projectId: id, memberId: blockerId })),
    );
  }
}
