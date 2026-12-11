import { uuidOf, uuidsOf as games } from '../../../test/uuid';
import { HUB_COLLECTIONS_SIZE, HUB_SHELF_SIZE } from './hub-limits';
import { HUB_PERIODS, HubPeriod } from './hub-period';
import {
  composeSnapshot,
  HubCandidate,
  HubCollectionCandidate,
  HubSnapshotPayload,
} from './hub-snapshot';

const DAY = '2026-11-20';
const NEXT_DAY = '2026-11-21';

/** The same score over every period. */
const over = (score: number): Record<HubPeriod, number> => ({
  '7d': score,
  '30d': score,
  '90d': score,
  '365d': score,
});

/** A game on the hub with an author of its own, a little of every score and no tag. */
const game = (id: number, overrides: Partial<HubCandidate> = {}): HubCandidate => ({
  id: uuidOf(id),
  authorId: uuidOf(1000 + id),
  tags: [],
  popularity: over(50),
  activity: 5,
  trending: 5,
  allTime: 0,
  daysOut: 200,
  ...overrides,
});

const catalogue = (
  count: number,
  overrides: (id: number) => Partial<HubCandidate> = () => ({}),
): HubCandidate[] =>
  Array.from({ length: count }, (_, index) => game(index + 1, overrides(index + 1)));

const firstPage = (shelf: string[]): string[] => shelf.slice(0, HUB_SHELF_SIZE);

/** A public collection of three games on the hub, with an owner of its own. */
const collection = (
  index: number,
  overrides: Partial<HubCollectionCandidate> = {},
): HubCollectionCandidate => ({
  id: `c${index}`,
  ownerId: uuidOf(2000 + index),
  games: games(1, 2, 3),
  ...overrides,
});

/** The snapshots of `days` consecutive days, each composed over the one before. */
function consecutiveDays(
  candidates: HubCandidate[],
  days: number,
  collections: HubCollectionCandidate[] = [],
): HubSnapshotPayload[] {
  const snapshots: HubSnapshotPayload[] = [];
  const start = Date.UTC(2026, 0, 1);

  for (let offset = 0; offset < days; offset++) {
    const day = new Date(start + offset * 86_400_000).toISOString().slice(0, 10);
    snapshots.push(composeSnapshot(candidates, collections, day, snapshots[offset - 1] ?? null));
  }

  return snapshots;
}

describe('composeSnapshot', () => {
  it('draws a day the same way however often it is composed', () => {
    const candidates = catalogue(60, (id) => ({ tags: [id % 2 ? 'arcade' : 'puzzle'] }));

    expect(composeSnapshot(candidates, [], DAY, null)).toEqual(
      composeSnapshot(candidates, [], DAY, null),
    );
  });

  it('draws the shelves it draws on other games the next day, when the pool is larger than a page', () => {
    const candidates = catalogue(60, () => ({ tags: ['arcade'], daysOut: 10 }));

    const today = composeSnapshot(candidates, [], DAY, null);
    const tomorrow = composeSnapshot(candidates, [], NEXT_DAY, today);

    expect(firstPage(tomorrow.tags[0]!.games)).not.toEqual(firstPage(today.tags[0]!.games));
  });

  describe('popular and trending', () => {
    it('rank the games by score, the best first, and the same way the next day', () => {
      const candidates = catalogue(60, (id) => ({ popularity: over(id), trending: 100 - id }));

      const today = composeSnapshot(candidates, [], DAY, null);
      const tomorrow = composeSnapshot(candidates, [], NEXT_DAY, today);

      expect(firstPage(today.popular['30d'])).toEqual(
        Array.from({ length: HUB_SHELF_SIZE }, (_, index) => uuidOf(60 - index)),
      );
      expect(firstPage(today.trending)).toEqual(
        Array.from({ length: HUB_SHELF_SIZE }, (_, index) => uuidOf(1 + index)),
      );
      expect(tomorrow.popular).toEqual(today.popular);
      expect(tomorrow.trending).toEqual(today.trending);
    });

    it('rank each period by the score of that period', () => {
      const candidates = [
        game(1, { popularity: { '7d': 9, '30d': 20, '90d': 20, '365d': 400 } }),
        game(2, { popularity: { '7d': 5, '30d': 30, '90d': 30, '365d': 30 } }),
        game(3, { popularity: { '7d': 0, '30d': 0, '90d': 80, '365d': 90 } }),
      ];

      const { popular } = composeSnapshot(candidates, [], DAY, null);

      expect(popular).toEqual({
        '7d': games(1, 2, 3),
        '30d': games(2, 1, 3),
        '90d': games(3, 2, 1),
        '365d': games(1, 3, 2),
      });
    });

    it('complete a period few games were played in with the longer ones, then with the counters', () => {
      const none = over(0);
      const candidates = [
        game(1, { popularity: { ...none, '7d': 9, '365d': 9 } }),
        game(2, { popularity: { ...none, '30d': 40, '365d': 40 } }),
        game(3, { popularity: { ...none, '30d': 5, '365d': 900 } }),
        game(4, { popularity: none, allTime: 7 }),
        game(5, { popularity: none, allTime: 30 }),
        game(6, { popularity: { ...none, '90d': 1 } }),
      ];

      const { popular } = composeSnapshot(candidates, [], DAY, null);

      expect(popular['7d']).toEqual(games(1, 2, 3, 6, 5, 4));
      for (const period of HUB_PERIODS) {
        expect(popular[period]).toHaveLength(candidates.length);
      }
    });

    it('leave out of trending a game that does not trend, whatever it scores elsewhere', () => {
      const candidates = [game(1, { trending: 0 }), game(2, { popularity: over(0) }), game(3)];

      expect(composeSnapshot(candidates, [], DAY, null).trending).toEqual(games(2, 3));
    });

    it('let one game lead both when it leads both scores', () => {
      const candidates = catalogue(60, (id) => ({ popularity: over(id), trending: id }));

      const { popular, trending } = composeSnapshot(candidates, [], DAY, null);

      expect(trending[0]).toBe(uuidOf(60));
      expect(popular['30d'][0]).toBe(uuidOf(60));
    });

    it('keep twenty pages of a period and three of trending', () => {
      const candidates = catalogue(600);

      const { popular, trending } = composeSnapshot(candidates, [], DAY, null);

      expect(popular['365d']).toHaveLength(20 * HUB_SHELF_SIZE);
      expect(trending).toHaveLength(3 * HUB_SHELF_SIZE);
    });

    it('hold at most two games of an author on a page, however many of them lead the scores', () => {
      const candidates = catalogue(120, (id) =>
        id <= 20 ? { authorId: uuidOf(7), popularity: over(500), trending: 500 } : {},
      );
      const authorOf = new Map(candidates.map((candidate) => [candidate.id, candidate.authorId]));

      const { popular, trending } = composeSnapshot(candidates, [], DAY, null);

      // The catalogue fills three pages with other authors. Its last page takes who is left.
      for (const shelf of [popular['30d'], trending]) {
        for (let start = 0; start < 3 * HUB_SHELF_SIZE; start += HUB_SHELF_SIZE) {
          const prolific = shelf
            .slice(start, start + HUB_SHELF_SIZE)
            .filter((id) => authorOf.get(id) === uuidOf(7));
          expect(prolific.length).toBeLessThanOrEqual(2);
        }
      }
    });
  });

  it('halves the chances of the game that opened a shelf the day before', () => {
    const openers = consecutiveDays(
      catalogue(3, () => ({ tags: ['arcade'] })),
      600,
    ).map((snapshot) => snapshot.tags[0]!.games[0]);
    const repeats = openers.filter(
      (opener, index) => index > 0 && opener === openers[index - 1],
    ).length;

    // Three games of equal weight: one opens again a day in three without the penalty, one in
    // five with it.
    expect(repeats).toBeGreaterThan(90);
    expect(repeats).toBeLessThan(150);
  });

  describe('hero', () => {
    const heroOf = (candidates: HubCandidate[]): string[] =>
      composeSnapshot(candidates, [], DAY, null).hero.map(({ id }) => id);

    it('ranks a game just out ahead of one long out that scores more, the same way the next day', () => {
      const candidates = [
        game(1, { popularity: over(50), daysOut: 200 }),
        game(2, { popularity: over(20), daysOut: 0.5 }),
        game(3, { popularity: over(10), daysOut: 40 }),
      ];

      const today = composeSnapshot(candidates, [], DAY, null);

      expect(today.hero.map(({ id }) => id)).toEqual(games(2, 1, 3));
      expect(composeSnapshot(candidates, [], NEXT_DAY, today).hero).toEqual(today.hero);
    });

    it('ranks ahead of every game played one that came out hours before and nobody played yet', () => {
      expect(
        heroOf([
          game(1, { popularity: over(60), daysOut: 3 }),
          game(2, { popularity: over(0), daysOut: 0.2 }),
        ]),
      ).toEqual(games(2, 1));
    });

    it('gives a release nothing once it has been out a week', () => {
      expect(
        heroOf([
          game(1, { popularity: over(0), daysOut: 7 }),
          game(2, { popularity: over(1), daysOut: 90 }),
        ]),
      ).toEqual(games(2, 1));
    });

    it('completes the stack with games the week says nothing of, as the longer periods rank them', () => {
      const none = over(0);

      expect(
        heroOf([
          game(1, { popularity: { ...none, '30d': 30 } }),
          game(2, { popularity: { ...none, '7d': 5 } }),
          game(3, { popularity: none, allTime: 9 }),
          game(4, { popularity: { ...none, '30d': 80 } }),
        ]),
      ).toEqual(games(2, 4, 1, 3));
    });

    it('keeps what a game scores over the week without the points of its release, and the best of them', () => {
      const { hero, heroBest } = composeSnapshot(
        [
          game(1, { popularity: over(8), daysOut: 0.5 }),
          game(2, { popularity: over(12), daysOut: 7 }),
        ],
        [],
        DAY,
        null,
      );

      expect(hero).toEqual([
        { id: uuidOf(1), authorId: uuidOf(1001), score: 8, daysOut: 0.5 },
        { id: uuidOf(2), authorId: uuidOf(1002), score: 12, daysOut: 7 },
      ]);
      expect(heroBest).toBe(12);
    });

    it('counts the points of a release in the best score of every game, not of the page kept', () => {
      const candidates = [
        ...Array.from({ length: 30 }, (_, index) =>
          game(index + 1, { authorId: uuidOf(7), popularity: over(100 - index) }),
        ),
        ...catalogue(60).slice(30),
      ];

      expect(composeSnapshot(candidates, [], DAY, null).heroBest).toBe(100);
    });

    it('keeps a page of games to choose from', () => {
      expect(heroOf(catalogue(40))).toHaveLength(HUB_SHELF_SIZE);
    });
  });

  describe('tag shelves', () => {
    it('exist for a tag three games carry, and hold only its games', () => {
      const candidates = [
        game(1, { tags: ['arcade', 'solo'] }),
        game(2, { tags: ['arcade'] }),
        game(3, { tags: ['arcade', 'solo'] }),
        game(4, { tags: ['puzzle'] }),
        game(5, { tags: ['puzzle', 'puzzle'] }),
      ];

      const { tags } = composeSnapshot(candidates, [], DAY, null);

      expect(tags).toHaveLength(1);
      expect(tags[0]).toMatchObject({ tag: 'arcade', total: 3 });
      expect([...tags[0]!.games].sort()).toEqual(games(1, 2, 3));
    });

    it('come in another order the next day, the busiest tags first more often', () => {
      const names = ['arcade', 'puzzle', 'race', 'solo', 'duel', 'story'];
      const candidates = catalogue(36, (id) => ({
        tags: [names[id % 6]!],
        activity: id % 6 === 0 ? 400 : 1,
      }));

      const days = consecutiveDays(candidates, 200).map((snapshot) =>
        snapshot.tags.map((shelf) => shelf.tag),
      );

      expect(days[0]).toHaveLength(6);
      expect(new Set(days.map((order) => order.join())).size).toBeGreaterThan(20);
      expect(days.filter(([first]) => first === 'arcade').length).toBeGreaterThan(150);
    });

    it('open on the game something happens to most days, and on a quiet one now and then', () => {
      const candidates = catalogue(6, (id) => ({
        tags: ['arcade'],
        activity: id === 6 ? 300 : 0,
        popularity: over(10),
      }));

      const openers = consecutiveDays(candidates, 200).map(
        (snapshot) => snapshot.tags[0]!.games[0],
      );
      const busy = openers.filter((opener) => opener === uuidOf(6)).length;

      expect(busy).toBeGreaterThan(160);
      expect(busy).toBeLessThan(200);
    });
  });

  it('answers empty shelves for an empty hub', () => {
    expect(composeSnapshot([], [], DAY, null)).toEqual({
      popular: { '7d': [], '30d': [], '90d': [], '365d': [] },
      trending: [],
      hero: [],
      heroBest: 0,
      tags: [],
      collections: { total: 0, ids: [] },
    });
  });

  describe('collections', () => {
    const candidates = catalogue(12);
    const idsOf = (collections: HubCollectionCandidate[], day = DAY): string[] =>
      composeSnapshot(candidates, collections, day, null).collections.ids;

    it('are put forward from three games on the hub, and all counted', () => {
      const { collections } = composeSnapshot(
        candidates,
        [
          collection(1),
          collection(2, { games: games(1, 2) }),
          collection(3, { games: games(4, 5, 6, 7) }),
        ],
        DAY,
        null,
      );

      expect([...collections.ids].sort()).toEqual(['c1', 'c3']);
      expect(collections.total).toBe(3);
    });

    it('come one per owner, an owner of several showing another of theirs on other days', () => {
      const collections = [
        ...[1, 2, 3, 4].map((index) => collection(index, { ownerId: uuidOf(7) })),
        collection(5),
        collection(6),
      ];

      const days = consecutiveDays(candidates, 60, collections).map((snapshot) =>
        snapshot.collections.ids.filter((id) => id <= 'c4'),
      );

      expect(days.every((ofOwner) => ofOwner.length === 1)).toBe(true);
      expect(new Set(days.flat()).size).toBe(4);
    });

    it('are drawn the same way however often a day is composed, and otherwise the next day', () => {
      const collections = Array.from({ length: 10 }, (_, index) => collection(index));

      expect(idsOf(collections)).toEqual(idsOf(collections));
      expect(idsOf(collections, NEXT_DAY)).not.toEqual(idsOf(collections));
    });

    it('open on the one whose games move most days, and on a quiet one now and then', () => {
      const moving = catalogue(12, (id) => ({ activity: id <= 3 ? 100 : 0 }));
      const collections = [
        collection(1),
        ...[2, 3, 4, 5].map((index) => collection(index, { games: games(4, 5, 6) })),
      ];

      const openers = consecutiveDays(moving, 200, collections).map(
        (snapshot) => snapshot.collections.ids[0],
      );
      const busy = openers.filter((opener) => opener === 'c1').length;

      expect(busy).toBeGreaterThan(160);
      expect(busy).toBeLessThan(200);
    });

    it('open less often on the one that opened the shelf the day before', () => {
      const openers = consecutiveDays(candidates, 300, [collection(1), collection(2)]).map(
        (snapshot) => snapshot.collections.ids[0],
      );

      // Two of equal weight would repeat every other day; at half weight, one day in three.
      const repeats = openers.filter((opener, index) => index > 0 && opener === openers[index - 1]);
      expect(repeats.length).toBeGreaterThan(70);
      expect(repeats.length).toBeLessThan(130);
    });

    it('keep twice what the shelf shows', () => {
      const collections = Array.from({ length: 60 }, (_, index) => collection(index));

      expect(idsOf(collections)).toHaveLength(2 * HUB_COLLECTIONS_SIZE);
    });
  });
});
