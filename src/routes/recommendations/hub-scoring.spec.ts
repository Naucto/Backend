import { uuidOf, uuidsOf as games } from '../../../test/uuid';
import {
  activity,
  AgedSignals,
  draw,
  engagement,
  heroScore,
  MIN_AUDIENCE,
  popularity,
  releasePoints,
  Signals,
  spreadAuthors,
  total,
  trending,
  weightedOrder,
  within,
} from './hub-scoring';

const none: Signals = {
  visits: 0,
  anonymousPlays: 0,
  playMs: 0,
  likes: 0,
  comments: 0,
  saves: 0,
  forks: 0,
};
const MINUTE_MS = 60_000;
const ids = (items: { id: string }[]): string[] => items.map((item) => item.id);

/** One row of signals, `ageDays` before the day computed. */
const aged = (ageDays: number, signals: Partial<Signals>): AgedSignals => ({
  ...none,
  ...signals,
  ageDays,
});

describe('hub scoring', () => {
  describe('engagement', () => {
    it('counts a visit, a like and a save once, a comment and a fork twice', () => {
      expect(engagement({ ...none, visits: 5, likes: 2, comments: 1, saves: 1, forks: 1 })).toBe(
        5 + 2 + 2 + 1 + 2,
      );
    });

    it('counts three minutes played as a visit, so a game played outweighs a game opened', () => {
      const opened = engagement({ ...none, visits: 10 });
      const played = engagement({ ...none, visits: 10, playMs: 30 * MINUTE_MS });

      expect(played).toBe(opened + 10);
    });

    it('counts nothing for a play nobody can be put behind', () => {
      expect(engagement({ ...none, anonymousPlays: 6 })).toBe(0);
    });
  });

  describe('within and total', () => {
    const days = [aged(1, { visits: 2 }), aged(7, { visits: 3, likes: 1 }), aged(8, { visits: 5 })];

    it('keep the rows no older than a span, and add them up', () => {
      expect(total(within(days, 7))).toEqual({ ...none, visits: 5, likes: 1 });
      expect(total(within(days, 30))).toEqual({ ...none, visits: 10, likes: 1 });
    });

    it('add up to nothing without a row', () => {
      expect(total([])).toEqual(none);
    });
  });

  describe('popularity', () => {
    it('is the engagement of a game each player opened once', () => {
      expect(popularity({ ...none, visits: 8, likes: 2, players: 8 })).toBe(8 + 2);
    });

    it('counts a player once, and three times each other day they came back', () => {
      const passing = popularity({ ...none, visits: 30, players: 30 });
      const returning = popularity({ ...none, visits: 30, players: 10 });

      expect(passing).toBe(30);
      expect(returning).toBe(10 + 3 * 20);
    });

    it('is nothing for a game fewer plays reached than the audience a score takes', () => {
      const liked = { ...none, likes: 10, comments: 10, playMs: 600 * MINUTE_MS };

      expect(popularity({ ...liked, visits: 40, players: MIN_AUDIENCE - 1 })).toBe(0);
      expect(
        popularity({ ...liked, visits: 1, anonymousPlays: MIN_AUDIENCE - 2, players: 1 }),
      ).toBe(0);
      expect(popularity({ ...liked, visits: MIN_AUDIENCE, players: MIN_AUDIENCE })).toBeGreaterThan(
        0,
      );
    });

    it('takes plays nobody can be put behind into the audience, and scores what else there is', () => {
      const played = { ...none, playMs: 30 * MINUTE_MS };

      expect(popularity({ ...played, anonymousPlays: MIN_AUDIENCE - 1, players: 0 })).toBe(0);
      expect(popularity({ ...played, anonymousPlays: MIN_AUDIENCE, players: 0 })).toBe(10);
    });
  });

  describe('activity', () => {
    it('halves what a day weighs every three days', () => {
      const today = activity([aged(0, { visits: 8 })]);

      expect(today).toBe(8);
      expect(activity([aged(3, { visits: 8 })])).toBeCloseTo(today / 2);
      expect(activity([aged(6, { visits: 8 })])).toBeCloseTo(today / 4);
    });

    it('adds the days of a window, and is nothing without any', () => {
      expect(activity([aged(3, { likes: 1 }), aged(6, { visits: 2 })])).toBeCloseTo(0.5 + 0.5);
      expect(activity([])).toBe(0);
    });
  });

  describe('trending', () => {
    /** The same visits every day, from `from` days ago back to `to`. */
    const steady = (visits: number, from: number, to: number): AgedSignals[] =>
      Array.from({ length: to - from + 1 }, (_, index) => aged(from + index, { visits }));

    it('is the activity of the week for a game that holds its usual pace', () => {
      const days = steady(10, 1, 28);

      expect(trending(days, 70)).toBeCloseTo(activity(within(days, 7)));
    });

    it('puts a game that grows ahead of a larger one that holds', () => {
      const growing = [...steady(10, 1, 7), ...steady(2, 8, 28)];
      const holding = steady(14, 1, 28);

      expect(trending(growing, 70)).toBeGreaterThan(trending(holding, 98));
    });

    it('puts a game that fades behind one that holds the same week', () => {
      const fading = [...steady(10, 1, 7), ...steady(40, 8, 28)];
      const holding = steady(10, 1, 28);

      expect(trending(fading, 70)).toBeLessThan(trending(holding, 70));
    });

    it('multiplies the activity by three at most, and divides it by three at most', () => {
      const week = steady(50, 1, 7);
      const base = activity(week);

      expect(trending(week, 350)).toBeCloseTo(3 * base);
      expect(trending([...week, ...steady(5000, 8, 28)], 350)).toBeCloseTo(base / 3);
    });

    it('does not take a few plays for a surge', () => {
      const week = [aged(1, { visits: 4 })];

      expect(trending(week, 4)).toBeCloseTo(activity(week) * 1.4);
    });

    it('reads the usual pace from the three weeks before, and nothing older', () => {
      const week = steady(10, 1, 7);

      expect(trending([...week, aged(30, { visits: 9000 })], 70)).toBeCloseTo(trending(week, 70));
    });

    it('is nothing for a game with no score over the week', () => {
      expect(trending(steady(10, 8, 28), 0)).toBe(0);
      expect(trending([aged(1, { visits: 40, likes: 5 })], MIN_AUDIENCE - 1)).toBe(0);
    });
  });

  describe('heroScore', () => {
    it('counts nearly ten times what a game scores once it has been out a day', () => {
      expect(heroScore(12, 1)).toBeCloseTo(12 * (1 + 9 * 0.5 ** (1 / 7)));
    });

    it('halves that lift every week a game has been out', () => {
      expect(heroScore(12, 7)).toBeCloseTo(12 * 5.5);
      expect(heroScore(12, 14)).toBeCloseTo(12 * 3.25);
    });

    it('leaves a game long out the score it has', () => {
      expect(heroScore(12, 365)).toBeCloseTo(12);
    });

    it('multiplies nothing for a game out for less than a day', () => {
      expect(heroScore(12, 0.9)).toBe(12);
      expect(heroScore(12, -0.2)).toBe(12);
    });
  });

  describe('releasePoints', () => {
    it('is four times the best score of the day the instant a game comes out', () => {
      expect(releasePoints(0, 100)).toBe(400);
      expect(releasePoints(-0.3, 100)).toBe(400);
    });

    it('is still something on a hub where nothing scores', () => {
      expect(releasePoints(0, 0)).toBe(4);
    });

    it('is less every hour of the first day, and half after it', () => {
      const hourly = Array.from({ length: 25 }, (_, hour) => releasePoints(hour / 24, 100));

      for (let hour = 1; hour <= 24; hour++) {
        expect(hourly[hour]).toBeLessThan(hourly[hour - 1]!);
      }
      expect(releasePoints(3 / 24, 100)).toBeCloseTo(366.8, 1);
      expect(releasePoints(1, 100)).toBe(200);
    });

    it('halves again every day after, and is nothing after a week', () => {
      expect(releasePoints(2, 100)).toBe(100);
      expect(releasePoints(3, 100)).toBe(50);
      expect(releasePoints(6.9, 100)).toBeGreaterThan(0);
      expect(releasePoints(7, 100)).toBe(0);
    });
  });

  describe('draw', () => {
    it('is the same for the same seed and key, strictly between 0 and 1', () => {
      for (let key = 0; key < 200; key++) {
        const drawn = draw('2026-11-20:popular', uuidOf(key));

        expect(drawn).toBe(draw('2026-11-20:popular', uuidOf(key)));
        expect(drawn).toBeGreaterThan(0);
        expect(drawn).toBeLessThan(1);
      }
    });

    it('changes with the seed and with the key', () => {
      expect(draw('2026-11-20:popular', uuidOf(1))).not.toBe(draw('2026-11-21:popular', uuidOf(1)));
      expect(draw('2026-11-20:popular', uuidOf(1))).not.toBe(
        draw('2026-11-20:trending', uuidOf(1)),
      );
      expect(draw('2026-11-20:popular', uuidOf(1))).not.toBe(draw('2026-11-20:popular', uuidOf(2)));
    });
  });

  describe('weightedOrder', () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ id: uuidOf(index + 1), weight: 1 }));
    const order = (seed: string, weighted = items): string[] =>
      ids(
        weightedOrder(
          weighted,
          seed,
          (item) => item.id,
          (item) => item.weight,
        ),
      );

    it('keeps every item, once', () => {
      expect([...order('a')].sort()).toEqual(ids(items));
    });

    it('gives the same order for the same seed and another for another seed', () => {
      expect(order('a')).toEqual(order('a'));
      expect(order('a')).not.toEqual(order('b'));
    });

    it('does not depend on the order the items came in', () => {
      expect(order('a', [...items].reverse())).toEqual(order('a'));
    });

    it('puts a heavier item first more often, in proportion to its weight', () => {
      const pair = [
        { id: uuidOf(1), weight: 9 },
        { id: uuidOf(2), weight: 1 },
      ];
      const heavyFirst = Array.from({ length: 1000 }, (_, seed) =>
        order(`seed-${seed}`, pair),
      ).filter(([first]) => first === uuidOf(1)).length;

      expect(heavyFirst).toBeGreaterThan(850);
      expect(heavyFirst).toBeLessThan(950);
    });

    it('puts the items without weight after every other', () => {
      const weighted = [
        { id: uuidOf(1), weight: 0 },
        { id: uuidOf(2), weight: 0.001 },
        { id: uuidOf(3), weight: 0 },
        { id: uuidOf(4), weight: 5 },
      ];

      for (let seed = 0; seed < 50; seed++) {
        expect(order(`seed-${seed}`, weighted).slice(0, 2).sort()).toEqual(games(2, 4));
      }
    });
  });

  describe('spreadAuthors', () => {
    const game = (id: number, authorId: number): { id: string; authorId: string } => ({
      id: uuidOf(id),
      authorId: uuidOf(authorId),
    });

    it('leaves an order that already fits as it is', () => {
      const laid = [game(1, 1), game(2, 2), game(3, 1), game(4, 3)];

      expect(spreadAuthors(laid, 4, 2)).toEqual(laid);
    });

    it("moves an author's third game of a page to the next one, keeping the rest in order", () => {
      const laid = [game(1, 9), game(2, 9), game(3, 9), game(4, 1), game(5, 2), game(6, 3)];

      expect(ids(spreadAuthors(laid, 3, 2))).toEqual(games(1, 2, 4, 3, 5, 6));
    });

    it('holds at most two games of an author on every page the catalogue can fill otherwise', () => {
      const laid = [
        ...Array.from({ length: 6 }, (_, index) => game(index + 1, 9)),
        ...Array.from({ length: 12 }, (_, index) => game(index + 100, index + 100)),
      ];

      const laidOut = spreadAuthors(laid, 6, 2);

      expect(laidOut).toHaveLength(laid.length);
      for (let start = 0; start < laidOut.length; start += 6) {
        const prolific = laidOut
          .slice(start, start + 6)
          .filter((item) => item.authorId === uuidOf(9));
        expect(prolific.length).toBeLessThanOrEqual(2);
      }
    });

    it('fills a page with what waits rather than leave it short of games', () => {
      const laid = [game(1, 9), game(2, 9), game(3, 9), game(4, 9), game(5, 1)];

      expect(ids(spreadAuthors(laid, 4, 2))).toEqual(games(1, 2, 5, 3, 4));
    });
  });
});
