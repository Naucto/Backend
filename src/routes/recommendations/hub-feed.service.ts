import { BadRequestException, Injectable } from '@nestjs/common';

import { compareIds, NO_RELEASE_ID } from '../../common/ids';
import { pageWindow } from '../../common/page-window';
import { PresenceService } from '../../presence/presence.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CollectionsService } from '../collections/collections.service';
import { FriendsService } from '../friends/friends.service';
import { HubGameDto } from '../project/dto/hub-game.dto';
import { HubService } from '../project/hub.service';
import { toHubGame } from '../project/hub-fields';
import { publishedFor } from '../project/project-select';
import {
  HubHeroSlotDto,
  HubResponseDto,
  HubShelfDto,
  HubShelfPageDto,
  HubShelfPageQueryDto,
} from './dto/hub.dto';
import {
  HUB_COLLECTION_MIN_GAMES,
  HUB_COLLECTIONS_SIZE,
  HUB_HERO_SIZE,
  HUB_SHELF_SIZE,
} from './hub-limits';
import { HUB_POPULAR_PERIOD, HubPeriod } from './hub-period';
import { NEW_MAX_AGE_DAYS, releasePoints, spreadAuthors } from './hub-scoring';
import { COLLECTIONS_SHELF_KEY, formatShelfKey, HubShelfKey, parseShelfKey } from './hub-shelf-key';
import { HeroCandidate, HubSnapshotPayload, ShelfPool } from './hub-snapshot';
import { HubSnapshotService } from './hub-snapshot.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back a friend's play still puts a game on "your friends play". */
const FRIENDS_WINDOW_DAYS = 14;

type Viewer = string | null;

/** The snapshot of a day as one reader is shown it. */
interface ReaderDay {
  viewer: Viewer;
  day: string;
  payload: HubSnapshotPayload;
  /** The games on the hub this reader is not shown, taken out of `payload` already. */
  hidden: ReadonlySet<string>;
}

type FriendsGame = { id: string; live: boolean; friends: number; activeMs: bigint };

/** The games of a shelf in order, with the period they are ranked over when it has one. */
type Listing = ShelfPool & Pick<HubShelfDto, 'period'>;

const listing = (games: string[]): Listing => ({ total: games.length, games });

function shelfHead(key: HubShelfKey): Pick<HubShelfDto, 'key' | 'kind' | 'tag'> {
  return {
    key: formatShelfKey(key),
    kind: key.kind,
    ...(key.kind === 'TAG' ? { tag: key.tag } : {}),
  };
}

/**
 * The hub as one reader gets it: the snapshot of the day, and over it what only this reader is
 * shown, the shelf of what their friends play. It is read when asked and from two places only:
 * the play history an account has because its browser consented to analytics, and what friends
 * already see of each other live. The hero is the same for everyone at a given hour. Whoever
 * blocked someone gets all of it without that person's games and collections.
 */
@Injectable()
export class HubFeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: HubSnapshotService,
    private readonly hubService: HubService,
    private readonly friendsService: FriendsService,
    private readonly presence: PresenceService,
    private readonly collections: CollectionsService,
  ) {}

  private requireKey(raw: string): HubShelfKey {
    const key = parseShelfKey(raw);
    if (!key) {
      throw new BadRequestException(`"${raw}" names no shelf`);
    }

    return key;
  }

  /**
   * The snapshot of the day without the games the reader is not shown. Everyone is served from the
   * same one, so this is a copy of it, made only for a reader something is hidden from. The day was
   * drawn this morning and what is hidden is read now, so the total of a tag is short by each hidden
   * game that came out since.
   */
  private async dayFor(viewer: Viewer, now: Date): Promise<ReaderDay> {
    const [{ day, payload }, tagsOfHidden] = await Promise.all([
      this.snapshots.today(now),
      this.hubService.gamesHiddenFrom(viewer),
    ]);
    const hidden = new Set(tagsOfHidden.keys());
    if (hidden.size === 0) {
      return { viewer, day, payload, hidden };
    }

    const shown = (ids: string[]): string[] => ids.filter((id) => !hidden.has(id));
    const hiddenUnder = (tag: string): number =>
      [...tagsOfHidden.values()].filter((tags) => tags.includes(tag)).length;

    return {
      viewer,
      day,
      hidden,
      payload: {
        ...payload,
        popular: Object.fromEntries(
          Object.entries(payload.popular).map(([period, games]) => [period, shown(games)]),
        ) as HubSnapshotPayload['popular'],
        trending: shown(payload.trending),
        hero: payload.hero.filter((game) => !hidden.has(game.id)),
        tags: payload.tags.map((shelf) => ({
          tag: shelf.tag,
          total: Math.max(0, shelf.total - hiddenUnder(shelf.tag)),
          games: shown(shelf.games),
        })),
      },
    };
  }

  private async gamesById(viewer: Viewer, ids: string[]): Promise<Map<string, HubGameDto>> {
    const releases = await this.hubService.fetchReleasesByIds(viewer, [...new Set(ids)]);

    return new Map(releases.map((release) => [release.id, toHubGame(release)]));
  }

  /**
   * Games the reader's friends are in right now, then those they played lately: the more friends
   * on a game, the earlier it comes.
   */
  private async friendsPool(
    userId: string,
    hidden: ReadonlySet<string>,
    now: Date,
  ): Promise<Listing> {
    const friendIds = await this.friendsService.friendIdsOf(userId, 'activity');
    if (friendIds.length === 0) {
      return listing([]);
    }

    const played = await this.prisma.analyticsUserDaily.groupBy({
      by: ['releaseId', 'userId'],
      where: {
        userId: { in: friendIds },
        releaseId: { not: NO_RELEASE_ID },
        day: { gte: new Date(now.getTime() - FRIENDS_WINDOW_DAYS * DAY_MS) },
      },
      _sum: { activeMs: true },
    });

    const ranked = new Map<string, FriendsGame>();
    const entry = (id: string): FriendsGame => {
      const game = ranked.get(id) ?? { id, live: false, friends: 0, activeMs: 0n };
      ranked.set(id, game);
      return game;
    };
    for (const row of played) {
      const game = entry(row.releaseId);
      game.friends += 1;
      game.activeMs += row._sum.activeMs ?? 0n;
    }
    for (const friendId of friendIds) {
      const releaseId = this.presence.get(friendId)?.releaseId;
      if (releaseId) {
        entry(releaseId).live = true;
      }
    }

    return listing(
      [...ranked.values()]
        .filter((game) => !hidden.has(game.id))
        .sort(
          (a, b) =>
            Number(b.live) - Number(a.live) ||
            b.friends - a.friends ||
            Number(b.activeMs - a.activeMs) ||
            compareIds(a.id, b.id),
        )
        .map((game) => game.id),
    );
  }

  /**
   * The games a shelf holds today for this reader, none for a shelf the day does not have.
   * `period` is the one popular is asked over, and says nothing to the other shelves.
   */
  private async pool(
    key: HubShelfKey,
    { viewer, payload, hidden }: ReaderDay,
    now: Date,
    period: HubPeriod = HUB_POPULAR_PERIOD,
  ): Promise<Listing> {
    switch (key.kind) {
      case 'POPULAR':
        return { ...listing(payload.popular[period]), period };
      case 'TRENDING':
        return listing(payload.trending);
      case 'FRIENDS':
        return viewer === null ? listing([]) : this.friendsPool(viewer, hidden, now);
      case 'TAG':
        return payload.tags.find((shelf) => shelf.tag === key.tag) ?? listing([]);
    }
  }

  /** The first page of a shelf, or nothing when no game of it is on the hub any more. */
  private toShelf(key: HubShelfKey, pool: Listing, games: Map<string, HubGameDto>): HubShelfDto[] {
    const shown = pool.games.slice(0, HUB_SHELF_SIZE).flatMap((id) => games.get(id) ?? []);
    if (shown.length === 0) {
      return [];
    }

    return [
      {
        ...shelfHead(key),
        ...(pool.period ? { period: pool.period } : {}),
        total: pool.total,
        games: shown,
      },
    ];
  }

  /**
   * The games the hero stacks now, the best first, with spares for one that left the hub: those
   * the day kept and those that came out since it was drawn, each with the points its release
   * still gives it at this hour, counted in the best score the day kept. Games neither the week
   * nor their release says anything of stay in the order the day kept them in. One game of an
   * author at most, while other authors have one.
   */
  private async heroPool(
    { viewer, day, payload: { hero: kept, heroBest: best } }: ReaderDay,
    now: Date,
  ): Promise<(HeroCandidate & { isNew: boolean })[]> {
    const drawnAt = new Date(`${day}T00:00:00Z`);
    const sinceDrawn = (now.getTime() - drawnAt.getTime()) / DAY_MS;
    const released = await this.prisma.project.findMany({
      where: { ...publishedFor(viewer), firstPublishedAt: { gte: drawnAt } },
      orderBy: [{ firstPublishedAt: 'desc' }, { id: 'asc' }],
      take: HUB_SHELF_SIZE,
      select: { id: true, userId: true, firstPublishedAt: true },
    });
    const known = new Set(kept.map((game) => game.id));
    const candidates = [
      ...kept.map((game) => ({ ...game, daysOut: game.daysOut + sinceDrawn })),
      ...released
        .filter((game) => !known.has(game.id))
        .map((game) => ({
          id: game.id,
          authorId: game.userId,
          score: 0,
          daysOut: (now.getTime() - (game.firstPublishedAt ?? now).getTime()) / DAY_MS,
        })),
    ].map((game) => ({
      ...game,
      score: game.score + releasePoints(game.daysOut, best),
      isNew: game.daysOut <= NEW_MAX_AGE_DAYS,
    }));

    // The sort is stable, so games of one score keep the order they came in.
    return spreadAuthors(
      candidates.sort((a, b) => b.score - a.score),
      HUB_HERO_SIZE,
      1,
    ).slice(0, 2 * HUB_HERO_SIZE);
  }

  async feed(viewer: Viewer, now = new Date()): Promise<HubResponseDto> {
    const today = await this.dayFor(viewer, now);
    const { day, payload } = today;
    const [popular, friends, putForward, hiddenCollections, heroPool] = await Promise.all([
      this.pool({ kind: 'POPULAR' }, today, now),
      this.pool({ kind: 'FRIENDS' }, today, now),
      this.collections.listedByIds(viewer, payload.collections.ids),
      this.collections.countHiddenFrom(viewer),
      this.heroPool(today, now),
    ]);
    // Drawn this morning: one may have lost games to an unpublish since.
    const collections = putForward
      .filter((collection) => collection.gameCount >= HUB_COLLECTION_MIN_GAMES)
      .slice(0, HUB_COLLECTIONS_SIZE);
    const games = await this.gamesById(viewer, [
      ...popular.games.slice(0, HUB_SHELF_SIZE),
      ...payload.trending.slice(0, HUB_SHELF_SIZE),
      ...heroPool.map(({ id }) => id),
      ...friends.games.slice(0, HUB_SHELF_SIZE),
    ]);

    const hero = heroPool
      .flatMap(({ id, isNew }): HubHeroSlotDto[] => {
        const game = games.get(id);

        return game ? [{ reason: isNew ? 'NEW_AND_RISING' : 'TRENDING', game }] : [];
      })
      .slice(0, HUB_HERO_SIZE);

    return {
      day,
      hero,
      shelves: [
        ...this.toShelf({ kind: 'POPULAR' }, popular, games),
        ...this.toShelf({ kind: 'FRIENDS' }, friends, games),
        ...this.toShelf({ kind: 'TRENDING' }, listing(payload.trending), games),
        ...(collections.length > 0
          ? [
              {
                key: COLLECTIONS_SHELF_KEY,
                kind: 'COLLECTIONS' as const,
                total: Math.max(collections.length, payload.collections.total - hiddenCollections),
                games: [],
                collections,
              },
            ]
          : []),
      ],
      more: payload.tags.map(({ tag }) => formatShelfKey({ kind: 'TAG', tag })),
    };
  }

  /** The shelves `rawKeys` name, in that order, for a page that fetches them as it scrolls. */
  async shelves(rawKeys: string[], viewer: Viewer, now = new Date()): Promise<HubShelfDto[]> {
    const keys = rawKeys.map((raw) => this.requireKey(raw));
    const today = await this.dayFor(viewer, now);
    const asked = await Promise.all(
      keys.map(async (key) => ({ key, pool: await this.pool(key, today, now) })),
    );
    const games = await this.gamesById(
      viewer,
      asked.flatMap(({ pool }) => pool.games.slice(0, HUB_SHELF_SIZE)),
    );

    return asked.flatMap(({ key, pool }) => this.toShelf(key, pool, games));
  }

  /**
   * One page of a shelf's "see all". Without a sort, a shelf the day ranked or drew keeps that
   * order, popular over the period asked. A tag's shelf, and popular once a sort is asked, list a
   * whole part of the catalogue and are paged from the catalogue itself, the most played first.
   */
  async shelfPage(
    rawKey: string,
    viewer: Viewer,
    query: HubShelfPageQueryDto,
    now = new Date(),
  ): Promise<HubShelfPageDto> {
    const key = this.requireKey(rawKey);
    if (query.period && (key.kind !== 'POPULAR' || query.sort)) {
      throw new BadRequestException('Only "popular" is ranked over a period, and not once sorted');
    }

    const shelf = shelfHead(key);
    const drawn =
      key.kind === 'TAG' || (key.kind === 'POPULAR' && query.sort)
        ? null
        : await this.pool(key, await this.dayFor(viewer, now), now, query.period);

    if (drawn && !query.sort) {
      const window = pageWindow(query.page, query.limit, HUB_SHELF_SIZE);
      const releases = await this.hubService.fetchReleasesByIds(
        viewer,
        drawn.games.slice(window.skip, window.skip + window.take),
      );

      return {
        ...shelf,
        ...(drawn.period ? { period: drawn.period } : {}),
        total: drawn.total,
        page: window.page,
        limit: window.limit,
        games: releases.map(toHubGame),
      };
    }

    const page = await this.hubService.fetchPublishedGamesPaginated(
      viewer,
      query.page,
      query.limit ?? HUB_SHELF_SIZE,
      drawn ? { ids: drawn.games } : key.kind === 'TAG' ? { tags: [key.tag] } : {},
      query.sort ?? 'popular',
    );

    return {
      ...shelf,
      total: page.total,
      page: page.page,
      limit: page.limit,
      games: page.projects.map(toHubGame),
    };
  }
}
