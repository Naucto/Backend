import { createHash } from 'crypto';

/** Days after which something a player did weighs half as much. */
const HALF_LIFE_DAYS = 3;

/** Whole days of signals behind "trending". */
export const TRENDING_WINDOW_DAYS = 7;

/** Weeks before the trending window that say what a usual week of a game is. */
const USUAL_WEEKS = 3;

/** How far back trending reads: its window and the weeks it is compared with. */
export const USUAL_DEPTH_DAYS = TRENDING_WINDOW_DAYS + 7 * USUAL_WEEKS;

/** A game stops being new this many days after it first reached the hub. */
export const NEW_MAX_AGE_DAYS = 30;

/** How many times its score a game counts for on the hero once it has been out a day. */
const NEW_LIFT_MAX = 10;

/** Days out after which what a new game is lifted by is half what it was. */
const NEW_LIFT_HALF_LIFE_DAYS = 7;

/**
 * How many times the best score of the day a game is given the instant it comes out. At four, a
 * game out for less than a day still holds twice that score with nobody having played it.
 */
const RELEASE_LEAD = 4;

/** Hours out after which those points are half what they were. */
const RELEASE_POINTS_HALF_LIFE_HOURS = 24;

/** Days out after which a game has none of them left. */
const RELEASE_POINTS_DAYS = 7;

/** What the game that opened a shelf yesterday keeps of its weight today. */
export const REPEAT_OPENER_WEIGHT = 0.5;

/** What one play adds to a day at most, so a game left running does not pass for a game played. */
export const PLAY_MS_MAX = 30 * 60_000;

/** Running time worth what a visit is worth. */
const PLAY_MS_PER_POINT = 3 * 60_000;

/** What a visit is worth once its player is already counted over the span: coming back says most. */
const RETURN_VISIT_POINTS = 3;

const LIKE_POINTS = 1;
const COMMENT_POINTS = 2;
const SAVE_POINTS = 1;
/** Held low: a template is forked to start from it, which says little of it as a game. */
const FORK_POINTS = 2;

/** Plays by other people than its authors below which a game has no score over a span. */
export const MIN_AUDIENCE = 3;

/** Engagement a week added to both sides of the momentum, so a few plays are not a surge. */
const MOMENTUM_PRIOR = 10;

/** How far the momentum multiplies a score, either way. */
const MOMENTUM_MAX = 3;

/** What people other than its authors did with a game over some days. */
export interface Signals {
  /** Days a player opened it on, counted per player, in browsers that accept analytics. */
  visits: number;
  /**
   * Plays started in browsers that declined analytics, where nothing tells two players apart.
   * They say a game has an audience and score nothing: one person may be behind all of them.
   */
  anonymousPlays: number;
  /** Time it ran, in milliseconds. */
  playMs: number;
  likes: number;
  /** Days a person commented on, counted per person. */
  comments: number;
  /** Days a person put it in a collection on, counted per person. */
  saves: number;
  /** Days a person forked it on, counted per person. */
  forks: number;
}

/**
 * Signals with the age of the days they are of: one UTC day, `ageDays` before the day being
 * computed, down to `TRENDING_WINDOW_DAYS`. An older row holds every day up to its age that no
 * younger row holds.
 */
export type AgedSignals = Signals & { ageDays: number };

/** The signals of a span, with how many players its visits are of. */
export type SpanSignals = Signals & { players: number };

/** The rows no older than `span` days. */
export function within(days: AgedSignals[], span: number): AgedSignals[] {
  return days.filter((day) => day.ageDays <= span);
}

export function total(days: Signals[]): Signals {
  const sum: Signals = {
    visits: 0,
    anonymousPlays: 0,
    playMs: 0,
    likes: 0,
    comments: 0,
    saves: 0,
    forks: 0,
  };
  for (const day of days) {
    for (const signal of Object.keys(sum) as (keyof Signals)[]) {
      sum[signal] += day[signal];
    }
  }

  return sum;
}

/**
 * One number for what players did with a game: time played counts beside the visits, so a game
 * opened and left weighs less than one played.
 */
export function engagement(signals: Signals): number {
  return (
    signals.visits +
    signals.playMs / PLAY_MS_PER_POINT +
    LIKE_POINTS * signals.likes +
    COMMENT_POINTS * signals.comments +
    SAVE_POINTS * signals.saves +
    FORK_POINTS * signals.forks
  );
}

/**
 * What a game scores over a span: its engagement, a player counting once for their first visit
 * and `RETURN_VISIT_POINTS` for each other day they came back. A game fewer than `MIN_AUDIENCE`
 * plays reached has no score: so little says nothing of it.
 */
export function popularity({ players, ...signals }: SpanSignals): number {
  if (players + signals.anonymousPlays < MIN_AUDIENCE) {
    return 0;
  }

  return engagement(signals) + (RETURN_VISIT_POINTS - 1) * Math.max(signals.visits - players, 0);
}

/** Engagement over the days given, each weighing half of what a day three days later weighs. */
export function activity(days: AgedSignals[]): number {
  return days.reduce(
    (sum, day) => sum + engagement(day) * 0.5 ** (day.ageDays / HALF_LIFE_DAYS),
    0,
  );
}

/**
 * How much a game moves now: the activity of its week, multiplied by how that week compares with
 * its usual one, up to `MOMENTUM_MAX` either way. A game that grows passes a larger one that
 * holds, and one that fades falls behind. `players` are those of the week. A game with no score
 * over it does not trend.
 */
export function trending(days: AgedSignals[], players: number): number {
  const week = within(days, TRENDING_WINDOW_DAYS);
  if (popularity({ ...total(week), players }) === 0) {
    return 0;
  }

  const before = within(days, USUAL_DEPTH_DAYS).filter((day) => day.ageDays > TRENDING_WINDOW_DAYS);
  const momentum =
    (engagement(total(week)) + MOMENTUM_PRIOR) /
    (engagement(total(before)) / USUAL_WEEKS + MOMENTUM_PRIOR);

  return activity(week) * Math.min(Math.max(momentum, 1 / MOMENTUM_MAX), MOMENTUM_MAX);
}

/**
 * What a game scores for the hero from what players did: how much it moves now, counted up to
 * `NEW_LIFT_MAX` times once it has been out a day and less every day after, down to once for a
 * game long out. Under a day out it is not multiplied: so few hours of play say too little to
 * count many times, and `releasePoints` is what puts it forward then.
 */
export function heroScore(trendingScore: number, daysOut: number): number {
  if (daysOut < 1) {
    return trendingScore;
  }

  return trendingScore * (1 + (NEW_LIFT_MAX - 1) * 0.5 ** (daysOut / NEW_LIFT_HALF_LIFE_DAYS));
}

/**
 * What a game is given on the hero for having come out, added to its score: the most the instant
 * it is out, less every hour, half of it left after a day and half of that after each day more,
 * nothing after `RELEASE_POINTS_DAYS`. The points are counted in `best`, the best score of the
 * day, so they weigh the same however much the hub is played. They move by the hour, so they are
 * read when the hub is asked for and not kept with the day.
 */
export function releasePoints(daysOut: number, best: number): number {
  if (daysOut >= RELEASE_POINTS_DAYS) {
    return 0;
  }

  return (
    RELEASE_LEAD *
    Math.max(best, 1) *
    0.5 ** ((Math.max(daysOut, 0) * 24) / RELEASE_POINTS_HALF_LIFE_HOURS)
  );
}

/**
 * A number strictly between 0 and 1, fixed by the seed and the key: every run of a day, on any
 * instance, draws the same one, and no draw depends on the order the others were made in.
 */
export function draw(seed: string, key: string): number {
  const digest = createHash('sha256').update(`${seed}\n${key}`).digest();

  return (digest.readUIntBE(0, 6) + 1) / (2 ** 48 + 1);
}

/**
 * A weighted sampling without replacement, drawn to the last item: an order in which a heavier
 * item tends to come earlier without ever being sure to (Efraimidis-Spirakis, rank = ln(u) / w).
 * Items without weight come after every other, in the order of their own draw.
 */
export function weightedOrder<T>(
  items: T[],
  seed: string,
  keyOf: (item: T) => string,
  weightOf: (item: T) => number,
): T[] {
  return items
    .map((item) => {
      const drawn = draw(seed, keyOf(item));
      const weight = weightOf(item);

      return { item, drawn, rank: weight > 0 ? Math.log(drawn) / weight : -Infinity };
    })
    .sort((a, b) => (a.rank === b.rank ? b.drawn - a.drawn : b.rank - a.rank))
    .map(({ item }) => item);
}

/**
 * Reorders so that a page holds at most `maxPerAuthor` games of one author: the surplus waits for
 * the next page with room. A page the catalogue cannot fill that way is completed with what
 * waits, in order, rather than left short.
 */
export function spreadAuthors<T extends { authorId: string }>(
  items: T[],
  pageSize: number,
  maxPerAuthor: number,
): T[] {
  const laidOut: T[] = [];
  let waiting = items;

  while (waiting.length > 0) {
    const held = new Map<string, number>();
    const page: T[] = [];
    const deferred: T[] = [];

    for (const item of waiting) {
      const count = held.get(item.authorId) ?? 0;
      if (page.length < pageSize && count < maxPerAuthor) {
        page.push(item);
        held.set(item.authorId, count + 1);
      } else {
        deferred.push(item);
      }
    }

    const room = pageSize - page.length;
    laidOut.push(...page, ...deferred.slice(0, room));
    waiting = deferred.slice(room);
  }

  return laidOut;
}
