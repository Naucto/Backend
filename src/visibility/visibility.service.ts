import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { Look, Sight, visibleTo } from './visible-to';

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
}
