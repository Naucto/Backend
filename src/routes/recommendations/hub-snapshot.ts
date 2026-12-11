import { compareIds } from '../../common/ids';
import { HUB_COLLECTION_MIN_GAMES, HUB_COLLECTIONS_SIZE, HUB_SHELF_SIZE } from './hub-limits';
import { HUB_PERIODS, HubPeriod } from './hub-period';
import { releasePoints, REPEAT_OPENER_WEIGHT, spreadAuthors, weightedOrder } from './hub-scoring';

/** Pages of a shelf the day's draw is made in: enough to rotate, few enough to stay the best. */
const POOL_PAGES = 3;

/** Pages a ranking over a period keeps: what bounds a row, whatever the catalogue grows to. */
const RANKING_PAGES = 20;

/** Pages trending keeps: a game further down is not one that moves. */
const TRENDING_PAGES = 3;

const MAX_GAMES_PER_AUTHOR = 2;

/** A tag gets a shelf once this many games on the hub carry it. */
const TAG_SHELF_MIN_GAMES = 3;

/** Tag shelves a day offers; the draw decides which when more tags qualify. */
const TAG_SHELVES_MAX = 60;

/** What the engine knows of a game on the hub when it composes a day. */
export interface HubCandidate {
  id: string;
  authorId: string;
  tags: string[];
  /** What it scores over each period, and nothing over one too few people played it in. */
  popularity: Record<HubPeriod, number>;
  /** Decayed engagement over the trending window. */
  activity: number;
  /** How much it moves now against its usual weeks, and nothing without a score this week. */
  trending: number;
  /**
   * What its counters hold since it came out, which orders the games no period scores. They are
   * kept for display and are not cleared of what its authors did.
   */
  allTime: number;
  /** Days since the game first reached the hub. */
  daysOut: number;
}

/** What the engine knows of a collection of the public list. */
export interface HubCollectionCandidate {
  id: string;
  ownerId: string;
  /** Its games on the hub. */
  games: string[];
}

/** A shelf as a snapshot keeps it: the day's order of its pool, and how many games it lists. */
export interface ShelfPool {
  total: number;
  games: string[];
}

/** One UTC day of the hub, as project ids. */
export interface HubSnapshotPayload {
  /**
   * The games ranked over each period, the best first: those with a score over it, then those
   * with one over each longer period in turn, then the others.
   */
  popular: Record<HubPeriod, string[]>;
  /** The games that move most now, the best first. */
  trending: string[];
  /** The games the hero chooses from: a page of them, the best when the day starts first. */
  hero: HeroCandidate[];
  /** The best score of the week when the day starts, which the points of a release are counted in. */
  heroBest: number;
  /** The tag shelves of the day, in the order the page offers them. */
  tags: (ShelfPool & { tag: string })[];
  /**
   * The collections put forward, one per owner, and how many the public list holds. Twice what
   * the shelf shows are kept, so one that leaves during the day has another to take its place.
   */
  collections: { total: number; ids: string[] };
}

/** A game the hero may stack, as the day keeps it. */
export interface HeroCandidate {
  id: string;
  authorId: string;
  /** What it scores over the week. */
  score: number;
  /** Days since it first reached the hub when the day starts; under zero when it came out since. */
  daysOut: number;
}

type Scored = { id: string; authorId: string; score: number };

/**
 * The day's order of one shelf: its best pages by score, drawn by weight, the game that opened
 * the shelf yesterday at a reduced weight. The pool takes no more of an author than its pages can
 * show, so a prolific author does not crowd the others out of it.
 */
function drawPool(
  candidates: Scored[],
  seed: string,
  yesterdayOpener: string | undefined,
): Scored[] {
  const size = POOL_PAGES * HUB_SHELF_SIZE;
  const pool = spreadAuthors(
    [...candidates].sort((a, b) => b.score - a.score || compareIds(a.id, b.id)),
    size,
    POOL_PAGES * MAX_GAMES_PER_AUTHOR,
  ).slice(0, size);

  return weightedOrder(
    pool,
    seed,
    (game) => game.id,
    (game) => (game.id === yesterdayOpener ? game.score * REPEAT_OPENER_WEIGHT : game.score),
  );
}

/**
 * The games a score ranks, the best first, over `pages` pages at most. Nothing is drawn: a game
 * comes before another because it scores more, and one without a score is not listed.
 */
function ranked(
  games: HubCandidate[],
  scoreOf: (game: HubCandidate) => number,
  pages: number,
): string[] {
  return spreadAuthors(
    games
      .map((game): Scored => ({ id: game.id, authorId: game.authorId, score: scoreOf(game) }))
      .filter((game) => game.score > 0)
      .sort((a, b) => b.score - a.score || compareIds(a.id, b.id)),
    HUB_SHELF_SIZE,
    MAX_GAMES_PER_AUTHOR,
  )
    .slice(0, pages * HUB_SHELF_SIZE)
    .map((game) => game.id);
}

/**
 * Every game in the order a period ranks it: those with a score over it first, by that score,
 * then those with one over the next longer period, and so on to those no period scores, by what
 * their counters hold. A period few games were played in is completed by the longer ones, so a
 * list is as long whatever the week was.
 */
function widened(games: HubCandidate[], period: HubPeriod): Scored[] {
  const periods = HUB_PERIODS.slice(HUB_PERIODS.indexOf(period));

  return games
    .map((game) => {
      const scored = periods.findIndex((wider) => game.popularity[wider] > 0);
      const wider = periods[scored];

      return {
        id: game.id,
        authorId: game.authorId,
        rank: wider ? scored : periods.length,
        score: wider ? game.popularity[wider] : game.allTime,
      };
    })
    .sort((a, b) => a.rank - b.rank || b.score - a.score || compareIds(a.id, b.id));
}

/**
 * The shelves of `day` (`YYYY-MM-DD`) over the games on the hub. Popular and trending are ranked
 * by score alone. The other shelves are drawn, the day and the shelf seeding every draw, so
 * composing a day again gives the same shelves and the next day gives others; `yesterday` is what
 * opened them the day before.
 */
export function composeSnapshot(
  games: HubCandidate[],
  collections: HubCollectionCandidate[],
  day: string,
  yesterday: Pick<HubSnapshotPayload, 'tags' | 'collections'> | null,
): HubSnapshotPayload {
  const seed = (shelf: string): string => `${day}:${shelf}`;
  const paged = (ordered: Scored[]): string[] =>
    spreadAuthors(ordered, HUB_SHELF_SIZE, MAX_GAMES_PER_AUTHOR).map((game) => game.id);

  const popular = Object.fromEntries(
    HUB_PERIODS.map((period) => [
      period,
      paged(widened(games, period)).slice(0, RANKING_PAGES * HUB_SHELF_SIZE),
    ]),
  ) as Record<HubPeriod, string[]>;
  const trending = ranked(games, (game) => game.trending, TRENDING_PAGES);

  const [week] = HUB_PERIODS;
  const daysOutOf = new Map(games.map((game) => [game.id, game.daysOut]));
  const weekOf = new Map(games.map((game) => [game.id, game.popularity[week]]));
  const heroBest = Math.max(0, ...weekOf.values());
  // The sort is stable: games the week and their release say nothing of keep the widened order.
  const hero = spreadAuthors(
    widened(games, week)
      .map(({ id, authorId }) => ({
        id,
        authorId,
        score: weekOf.get(id) ?? 0,
        daysOut: daysOutOf.get(id) ?? 0,
      }))
      .sort(
        (a, b) =>
          b.score +
          releasePoints(b.daysOut, heroBest) -
          (a.score + releasePoints(a.daysOut, heroBest)),
      ),
    HUB_SHELF_SIZE,
    MAX_GAMES_PER_AUTHOR,
  ).slice(0, HUB_SHELF_SIZE);

  const tagged = new Map<string, HubCandidate[]>();
  for (const game of games) {
    for (const tag of new Set(game.tags)) {
      const carriers = tagged.get(tag) ?? [];
      carriers.push(game);
      tagged.set(tag, carriers);
    }
  }
  const tags = weightedOrder(
    [...tagged].filter(([, carriers]) => carriers.length >= TAG_SHELF_MIN_GAMES),
    seed('tags'),
    ([tag]) => tag,
    // Every tag keeps a chance to open the list; a busy one gets more of them.
    ([, carriers]) => 1 + carriers.reduce((sum, game) => sum + game.activity, 0),
  )
    .slice(0, TAG_SHELVES_MAX)
    .map(([tag, carriers]) => ({
      tag,
      total: carriers.length,
      games: paged(
        drawPool(
          // What moves now leads, and what was played over the year orders the quiet games.
          carriers.map((game) => ({
            ...game,
            score: game.activity + Math.log1p(game.popularity['365d']),
          })),
          seed(`tag:${tag}`),
          yesterday?.tags.find((shelf) => shelf.tag === tag)?.games[0],
        ),
      ),
    }));

  const activityOf = new Map(games.map((game) => [game.id, game.activity]));
  const owners = new Set<string>();
  const putForward = weightedOrder(
    collections.filter((collection) => collection.games.length >= HUB_COLLECTION_MIN_GAMES),
    seed('collections'),
    (collection) => collection.id,
    (collection) => {
      // Every collection keeps a chance to open the shelf; one whose games move gets more.
      const weight = 1 + collection.games.reduce((sum, id) => sum + (activityOf.get(id) ?? 0), 0);

      return collection.id === yesterday?.collections.ids[0]
        ? weight * REPEAT_OPENER_WEIGHT
        : weight;
    },
  ).filter(({ ownerId }) => {
    const first = !owners.has(ownerId);
    owners.add(ownerId);
    return first;
  });

  return {
    popular,
    trending,
    hero,
    heroBest,
    tags,
    collections: {
      total: collections.length,
      ids: putForward.slice(0, 2 * HUB_COLLECTIONS_SIZE).map((collection) => collection.id),
    },
  };
}
