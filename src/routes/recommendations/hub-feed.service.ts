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
import {
  HubHeroSlotDto,
  HubResponseDto,
  HubShelfDto,
  HubShelfPageDto,
  HubShelfPageQueryDto,
} from './dto/hub.dto';
import { HUB_COLLECTION_MIN_GAMES, HUB_COLLECTIONS_SIZE, HUB_SHELF_SIZE } from './hub-limits';
import { HUB_POPULAR_PERIOD, HubPeriod } from './hub-period';
import { COLLECTIONS_SHELF_KEY, formatShelfKey, HubShelfKey, parseShelfKey } from './hub-shelf-key';
import { HubSnapshotPayload, ShelfPool } from './hub-snapshot';
import { HubSnapshotService } from './hub-snapshot.service';
import { RecommendationsService } from './recommendations.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back a friend's play still puts a game on "your friends play". */
const FRIENDS_WINDOW_DAYS = 14;

/** How far back the reader's own plays are read for "because you played". */
const OWN_PLAYS_WINDOW_DAYS = 30;

/** New and rising games read for the hero: enough for its slots not to repeat a game. */
const HERO_RISING_DEPTH = 8;

type Viewer = string | null;

type FriendsGame = { id: string; live: boolean; friends: number; activeMs: bigint };

/** The games of a shelf in order, with the period they are ranked over when it has one. */
type Listing = ShelfPool & Pick<HubShelfDto, 'period'>;

const listing = (games: string[]): Listing => ({ total: games.length, games });

type HeroSource = Pick<HubHeroSlotDto, 'reason' | 'reasonGame'> & { games: HubGameDto[] };

function shelfHead(key: HubShelfKey): Pick<HubShelfDto, 'key' | 'kind' | 'tag'> {
  return {
    key: formatShelfKey(key),
    kind: key.kind,
    ...(key.kind === 'TAG' ? { tag: key.tag } : {}),
  };
}

/**
 * The hub as one reader gets it: the snapshot of the day, and over it what only this reader is
 * shown. Everything personal is read when asked and from two places only: the play history an
 * account has because its browser consented to analytics, and what friends already see of each
 * other live. An account without that history gets the slots anyone gets.
 */
@Injectable()
export class HubFeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: HubSnapshotService,
    private readonly hubService: HubService,
    private readonly recommendations: RecommendationsService,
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

  private async gamesById(ids: string[]): Promise<Map<string, HubGameDto>> {
    const releases = await this.hubService.fetchReleasesByIds([...new Set(ids)]);

    return new Map(releases.map((release) => [release.id, toHubGame(release)]));
  }

  /**
   * Games the reader's friends are in right now, then those they played lately: the more friends
   * on a game, the earlier it comes.
   */
  private async friendsPool(userId: string, now: Date): Promise<Listing> {
    const friendIds = await this.friendsService.friendIdsOf(userId);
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
    payload: HubSnapshotPayload,
    viewer: Viewer,
    now: Date,
    period: HubPeriod = HUB_POPULAR_PERIOD,
  ): Promise<Listing> {
    switch (key.kind) {
      case 'POPULAR':
        return { ...listing(payload.popular[period]), period };
      case 'TRENDING':
        return listing(payload.trending);
      case 'FRIENDS':
        return viewer === null ? listing([]) : this.friendsPool(viewer, now);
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

  /** The trending games carrying a tag of `source` that this reader never opened. */
  private async becauseYouPlayed(
    userId: string,
    source: HubGameDto,
    trending: HubGameDto[],
  ): Promise<HeroSource> {
    const alike = trending.filter((game) => game.tags.some((tag) => source.tags.includes(tag)));
    const opened = new Set(
      (
        await this.prisma.analyticsUserDaily.findMany({
          where: { userId, releaseId: { in: alike.map((game) => game.id) } },
          distinct: ['releaseId'],
          select: { releaseId: true },
        })
      ).map((row) => row.releaseId),
    );

    return {
      reason: 'BECAUSE_YOU_PLAYED',
      reasonGame: { id: source.id, name: source.name },
      games: alike.filter((game) => !opened.has(game.id)),
    };
  }

  async feed(viewer: Viewer, now = new Date()): Promise<HubResponseDto> {
    const { day, payload } = await this.snapshots.today(now);
    const [featured, lastEdited, popular, friends, putForward, [mostPlayed]] = await Promise.all([
      this.recommendations.getCurrent(),
      viewer === null ? null : this.hubService.fetchLastEdited(viewer),
      this.pool({ kind: 'POPULAR' }, payload, viewer, now),
      this.pool({ kind: 'FRIENDS' }, payload, viewer, now),
      this.collections.listedByIds(payload.collections.ids),
      // The game the reader played most over the last weeks; none without a play history.
      viewer === null
        ? []
        : this.prisma.analyticsUserDaily.groupBy({
            by: ['releaseId'],
            where: {
              userId: viewer,
              releaseId: { not: NO_RELEASE_ID },
              day: { gte: new Date(now.getTime() - OWN_PLAYS_WINDOW_DAYS * DAY_MS) },
            },
            _sum: { activeMs: true },
            orderBy: [{ _sum: { activeMs: 'desc' } }, { releaseId: 'asc' }],
            take: 1,
          }),
    ]);
    // Drawn this morning: one may have lost games to an unpublish since.
    const collections = putForward
      .filter((collection) => collection.gameCount >= HUB_COLLECTION_MIN_GAMES)
      .slice(0, HUB_COLLECTIONS_SIZE);
    const games = await this.gamesById([
      ...popular.games.slice(0, HUB_SHELF_SIZE),
      ...payload.trending,
      ...payload.rising.slice(0, HERO_RISING_DEPTH),
      ...friends.games.slice(0, HUB_SHELF_SIZE),
      ...(mostPlayed ? [mostPlayed.releaseId] : []),
    ]);
    const listed = (ids: string[]): HubGameDto[] => ids.flatMap((id) => games.get(id) ?? []);

    const trending: HeroSource = { reason: 'TRENDING', games: listed(payload.trending) };
    const rising: HeroSource = { reason: 'NEW_AND_RISING', games: listed(payload.rising) };
    const played = mostPlayed && games.get(mostPlayed.releaseId);
    const because =
      viewer !== null && played
        ? await this.becauseYouPlayed(viewer, played, trending.games)
        : null;

    // Each slot takes the first game no earlier slot took, from the first of its sources with one.
    const slots: HeroSource[][] = [
      [
        { reason: 'GAME_OF_THE_WEEK', games: featured ? [toHubGame(featured.project)] : [] },
        trending,
        rising,
      ],
      [{ reason: 'CONTINUE', games: lastEdited ? [toHubGame(lastEdited)] : [] }, trending, rising],
      [trending, rising],
      [
        { reason: 'FRIENDS_PLAY', games: listed(friends.games) },
        ...(because ? [because] : []),
        rising,
        trending,
      ],
    ];
    const taken = new Set<string>();
    const hero = slots.flatMap((sources): HubHeroSlotDto[] => {
      for (const { reason, reasonGame, games: candidates } of sources) {
        const game = candidates.find((candidate) => !taken.has(candidate.id));
        if (game) {
          taken.add(game.id);
          return [{ reason, ...(reasonGame ? { reasonGame } : {}), game }];
        }
      }
      return [];
    });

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
                total: payload.collections.total,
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
    const { payload } = await this.snapshots.today(now);
    const asked = await Promise.all(
      keys.map(async (key) => ({ key, pool: await this.pool(key, payload, viewer, now) })),
    );
    const games = await this.gamesById(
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
        : await this.pool(
            key,
            (await this.snapshots.today(now)).payload,
            viewer,
            now,
            query.period,
          );

    if (drawn && !query.sort) {
      const window = pageWindow(query.page, query.limit, HUB_SHELF_SIZE);
      const releases = await this.hubService.fetchReleasesByIds(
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
