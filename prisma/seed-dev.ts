/**
 * Development seed: people, friendships, pending requests, a block and shared game sessions, so the lists
 * and panels that stay hidden on an empty database have rows to draw, 80 days of usage
 * analytics for the admin console (`seed-dev-analytics.ts`), a disk style on a few games,
 * collections of the published games (`seed-dev-collections.ts`), and a month of views, likes, comments and plays for the hub to
 * rank the published games on (`seed-dev-hub.ts`), and notifications of every kind for the bell
 * (`seed-dev-notifications.ts`).
 *
 *   npm run seed:dev                              everything
 *   npm run seed:dev -- --no-analytics            everything but the analytics
 *   npm run seed:dev -- --clear-analytics         only removes the analytics it wrote
 *   npm run seed:dev -- --only notifications      only the notifications, on people already seeded
 *
 * Games are seeded separately, by `npm run seed:content` in the Frontend: their content is a Yjs
 * document only the engine can build. Two drafts shared with the person blocked are here, empty.
 *
 * Safe to re-run: every row is matched on a key and updated in place, never duplicated.
 */
import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

import { compareIds } from '../src/common/ids';
import { getOptionalEnv } from '../src/config/env';
import { databaseUrl } from '../src/prisma/database-url';
import { DiskStyleDto } from '../src/routes/project/dto/disk-style.dto';
import { keepEditTime } from '../src/routes/project/keep-edit-time';
import { clearAnalytics, seedAnalytics } from './seed-dev-analytics';
import { seedCollections } from './seed-dev-collections';
import { seedHubSignals } from './seed-dev-hub';
import { seedNotifications } from './seed-dev-notifications';

const connectionString = databaseUrl();
if (!connectionString) {
  throw new ReferenceError(
    'Set DATABASE_URL, or POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB in .env',
  );
}
// Prisma 7 takes the driver adapter, the same way PrismaService does.
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }),
});

/** Everyone shares one password locally; this script refuses to run anywhere but a local database. */
const DEV_PASSWORD = 'Naucto!dev1';

interface SeedUser {
  username: string;
  nickname?: string;
  description?: string;
  friendCode: string;
}

/** Names are the design's own cast, so a screenshot lines up with the artboard. */
const USERS: SeedUser[] = [
  {
    username: 'alexis',
    description: 'Building the console the console deserves.',
    friendCode: 'A1EX1S01',
  },
  {
    username: 'louis',
    description: 'I love making games',
    friendCode: '10V1S002',
  },
  {
    username: 'edgar',
    description: 'Ferries, mostly.',
    friendCode: 'EDGAR003',
  },
  {
    username: 'thea',
    nickname: 'théodore',
    description: 'Moon lander enthusiast.',
    friendCode: 'THEA0004',
  },
  {
    username: 'ulysse',
    description: 'Snake, but eight-bit.',
    friendCode: 'V1YSSE05',
  },
  { username: 'vincent', friendCode: 'V1NCEN06' },
  { username: 'marie', friendCode: 'MAR1E007' },
  { username: 'julien', description: 'New here.', friendCode: 'JV11EN08' },
  { username: 'kenza', friendCode: 'KENZA009' },
  { username: 'sacha', friendCode: 'SACHA010' },
  { username: 'robin', description: 'You will not see me again.', friendCode: 'R0B1N011' },
];

const FRIENDS_OF_ALEXIS = ['louis', 'edgar', 'thea', 'ulysse', 'vincent', 'marie', 'robin'];
/** A friend too: signed in as them, `alexis` is in the list and always offline. */
const BLOCKED_BY_ALEXIS = ['robin'];

const LINKED_TO_ALEXIS = [
  { provider: 'google', label: 'alexis@naucto.local' },
  { provider: 'github', label: 'alexis' },
] as const;
/**
 * Two drafts of `robin`, who `alexis` blocked. One was shared before: both still work on it, and only
 * `alexis` is told that they blocked somebody there. They were added to the other since: `robin` sees
 * them on it, and `alexis` finds it nowhere until they unblock.
 */
const DRAFTS_WITH_ROBIN = [
  { name: 'Night Bus', addedWhileBlocked: false },
  { name: 'Last Stop', addedWhileBlocked: true },
];
/** Left pending on purpose: the REQUESTS panel is unreachable without one. */
const PENDING_TO_ALEXIS = ['julien', 'kenza'];

/**
 * `sacha` is deliberately not a friend: the one case where the recent-players list offers to add
 * someone. Times are hours before the run rather than dates, so every run lands them inside the
 * recent-players window.
 */
const SHARED_SESSIONS: {
  with: string;
  hoursAgo: number;
  players: number;
  /** Must match a project name from the Frontend's `tools/seed-content.ts` exactly, or the session is skipped (with a warning). */
  game: string;
  /**
   * True when the other person hosted: the recent-players lookup matches the caller as host or
   * as player, and each side needs a row.
   */
  hostedByThem?: boolean;
}[] = [
  {
    with: 'ulysse',
    hoursAgo: 3,
    players: 2,
    game: 'Snake 8-bit',
    hostedByThem: true,
  },
  { with: 'sacha', hoursAgo: 27, players: 4, game: 'Duel' },
  { with: 'louis', hoursAgo: 76, players: 2, game: 'Moon Lander' },
  {
    with: 'thea',
    hoursAgo: 199,
    players: 3,
    game: 'Ferry Click',
    hostedByThem: true,
  },
];

/**
 * Disks their authors chose, by project name as the Frontend's `tools/seed-content.ts` spells it.
 * The other games keep the colour a client derives from their id, so a local hub shows both.
 */
const DISK_STYLES: Record<string, DiskStyleDto> = {
  'Snake 8-bit': { color: '#10d275', finish: 'stripes', color2: '#bfff3c' },
  'Moon Lander': { color: '#234975', finish: 'gradient', color2: '#430067', gradDir: 'v' },
  Duel: { color: '#ffd100', finish: 'gold' },
};

function assertLocalDatabase(url: string): void {
  // A deployment reaches its database under a compose service name too, so the host alone does
  // not tell it apart from a laptop.
  if (getOptionalEnv('NODE_ENV') === 'production') {
    throw new Error('seed:dev refuses to run with NODE_ENV=production.');
  }

  const host = URL.canParse(url) ? new URL(url).hostname : '';
  const local = ['localhost', '127.0.0.1', '::1', 'db', 'postgres'];
  if (!local.includes(host)) {
    throw new Error(
      `seed:dev refuses to touch a non-local database (host "${host}"). ` +
        'It writes fixed passwords and fake people; that belongs on a laptop, nowhere else.',
    );
  }
}

async function seedUsers(): Promise<Map<string, string>> {
  const password = await bcrypt.hash(DEV_PASSWORD, 10);
  const ids = new Map<string, string>();
  for (const user of USERS) {
    const row = await prisma.user.upsert({
      where: { email: `${user.username}@naucto.local` },
      update: {
        nickname: user.nickname ?? null,
        description: user.description ?? null,
        friendCode: user.friendCode,
        // Reset on every run, so the documented password also works on a row that predates this seed.
        password,
      },
      create: {
        email: `${user.username}@naucto.local`,
        username: user.username,
        nickname: user.nickname ?? null,
        description: user.description ?? null,
        friendCode: user.friendCode,
        password,
      },
      select: { id: true },
    });
    ids.set(user.username, row.id);
  }
  return ids;
}

/** The people a previous run seeded, for the parts that must not write them again. */
async function findSeededUsers(): Promise<Map<string, string>> {
  const rows = await prisma.user.findMany({
    where: { email: { in: USERS.map((user) => `${user.username}@naucto.local`) } },
    select: { id: true, username: true },
  });
  if (rows.length < USERS.length) {
    throw new Error('The people are not all seeded yet: run seed:dev once without --only.');
  }
  return new Map(rows.map((row) => [row.username, row.id]));
}

/** Outside accounts nobody can sign in with, for the settings to list and unlink. */
async function seedLinkedAccounts(alexis: string): Promise<void> {
  for (const { provider, label } of LINKED_TO_ALEXIS) {
    const link = { userId: alexis, label };
    await prisma.linkedAccount.upsert({
      where: { provider_subject: { provider, subject: `seed-${label}` } },
      update: link,
      create: { provider, subject: `seed-${label}`, ...link },
    });
  }
}

async function seedSocialGraph(ids: Map<string, string>, alexis: string): Promise<void> {
  for (const name of FRIENDS_OF_ALEXIS) {
    const other = ids.get(name);
    if (other === undefined) {
      continue;
    }
    // FriendsService stores the pair in the order of `compareIds`; match that or lookups miss.
    const [userAId, userBId] = compareIds(alexis, other) < 0 ? [alexis, other] : [other, alexis];
    await prisma.friendship.upsert({
      where: { userAId_userBId: { userAId, userBId } },
      update: {},
      create: { userAId, userBId },
    });
  }

  for (const name of PENDING_TO_ALEXIS) {
    const from = ids.get(name);
    if (from === undefined) {
      continue;
    }
    await prisma.friendRequest.upsert({
      where: { fromId_toId: { fromId: from, toId: alexis } },
      update: {},
      create: { fromId: from, toId: alexis },
    });
  }

  for (const name of BLOCKED_BY_ALEXIS) {
    const blockedId = ids.get(name);
    if (blockedId === undefined) {
      continue;
    }
    await prisma.userBlock.upsert({
      where: { blockerId_blockedId: { blockerId: alexis, blockedId } },
      update: {},
      create: { blockerId: alexis, blockedId },
    });
  }
}

/**
 * Matched on their name among the projects of `robin`. The one added since is put under the block on
 * every run: unblocking `robin` to try it takes it out, and the next run blocks them again.
 */
async function seedDraftsWithRobin(robin: string, alexis: string): Promise<void> {
  for (const { name, addedWhileBlocked } of DRAFTS_WITH_ROBIN) {
    const draft =
      (await prisma.project.findFirst({ where: { userId: robin, name }, select: { id: true } })) ??
      (await prisma.project.create({
        data: {
          name,
          shortDesc: 'Everybody out',
          userId: robin,
          collaborators: { connect: [{ id: robin }, { id: alexis }] },
        },
        select: { id: true },
      }));
    if (addedWhileBlocked) {
      await prisma.userBlock.update({
        where: { blockerId_blockedId: { blockerId: alexis, blockedId: robin } },
        data: { addedTo: { connect: { id: draft.id } } },
      });
    }
  }
}

/**
 * Returns null while none of the games of `SHARED_SESSIONS` exists: they come from the Frontend's
 * `npm run seed:content`, so a first run has nothing to attach a session to.
 *
 * `GameSession` has no natural key, so (host, project, guest) identifies a seeded session and a
 * re-run refreshes its times instead of inserting a duplicate.
 */
async function seedGameSessions(
  ids: Map<string, string>,
  alexis: string,
): Promise<{ total: number; made: number } | null> {
  const projects = await prisma.project.findMany({
    where: { name: { in: SHARED_SESSIONS.map((session) => session.game) } },
    select: { id: true, name: true },
  });
  if (projects.length === 0) {
    return null;
  }
  const byName = new Map(projects.map((project) => [project.name, project]));

  let made = 0;
  for (const session of SHARED_SESSIONS) {
    const other = ids.get(session.with);
    const project = byName.get(session.game);
    if (project === undefined) {
      console.warn(`seed:dev: no project named "${session.game}", skipping its shared session`);
      continue;
    }
    if (other === undefined) {
      continue;
    }

    const [hostId, guestId] = session.hostedByThem ? [other, alexis] : [alexis, other];
    const startedAt = new Date(Date.now() - session.hoursAgo * 60 * 60 * 1000);

    // Every one of these is over; a row with no endedAt reads as a session still running.
    const endedAt = new Date(startedAt.getTime() + 45 * 60 * 1000);

    const existing = await prisma.gameSession.findFirst({
      where: {
        hostId,
        projectId: project.id,
        otherUsers: { some: { id: guestId } },
      },
      select: { id: true },
    });

    if (existing !== null) {
      await prisma.gameSession.update({
        where: { id: existing.id },
        data: {
          startedAt,
          endedAt,
          title: project.name,
          maxPlayers: session.players,
        },
      });
      continue;
    }

    await prisma.gameSession.create({
      data: {
        hostId,
        projectId: project.id,
        title: project.name,
        maxPlayers: session.players,
        startedAt,
        endedAt,
        otherUsers: { connect: { id: guestId } },
      },
    });
    made++;
  }
  const total = await prisma.gameSession.count({
    where: {
      OR: [{ hostId: alexis }, { otherUsers: { some: { id: alexis } } }],
    },
  });
  return { total, made };
}

/** Answers how many games it styled; none while the Frontend's games are not seeded. */
async function seedDiskStyles(): Promise<number> {
  const games = await prisma.project.findMany({
    where: { name: { in: Object.keys(DISK_STYLES) } },
    select: { id: true, name: true, updatedAt: true },
  });

  for (const game of games) {
    const disk = DISK_STYLES[game.name];
    if (!disk) {
      continue;
    }
    await prisma.project.update({
      where: { id: game.id },
      data: {
        diskColor: disk.color,
        diskFinish: disk.finish,
        diskColor2: disk.color2 ?? null,
        diskGradDir: disk.gradDir ?? null,
        ...keepEditTime(game),
      },
    });
  }
  return games.length;
}

async function main(): Promise<void> {
  assertLocalDatabase(connectionString);
  if (process.argv.includes('--clear-analytics')) {
    console.log(await clearAnalytics(prisma));
    return;
  }
  if (process.argv.includes('--only')) {
    const part = process.argv[process.argv.indexOf('--only') + 1];
    if (part !== 'notifications') {
      throw new Error(`--only takes "notifications", not "${part ?? ''}".`);
    }
    const seeded = await findSeededUsers();
    const alexisId = seeded.get('alexis');
    if (alexisId === undefined) {
      throw new Error('alexis missing from the seeded users');
    }
    // The pending requests are what the friend-request notifications point at.
    await seedSocialGraph(seeded, alexisId);
    console.log(`notifications: ${await seedNotifications(prisma, seeded)}`);
    return;
  }
  const ids = await seedUsers();
  const alexis = ids.get('alexis');
  const robin = ids.get('robin');
  if (alexis === undefined || robin === undefined) {
    throw new Error('alexis or robin missing from the seeded users');
  }

  await seedLinkedAccounts(alexis);
  await seedSocialGraph(ids, alexis);
  await seedDraftsWithRobin(robin, alexis);
  const sessions = await seedGameSessions(ids, alexis);
  const styled = await seedDiskStyles();

  console.log(`seeded ${String(ids.size)} people`);
  console.log(`  sign in as any of them: <name>@naucto.local / ${DEV_PASSWORD}`);
  console.log(
    `  alexis (id ${alexis}) has ${String(FRIENDS_OF_ALEXIS.length)} friends and ` +
      `${String(PENDING_TO_ALEXIS.length)} pending requests, and blocked ` +
      `${BLOCKED_BY_ALEXIS.join(', ')}, with a draft shared before that and one since`,
  );
  console.log(
    sessions === null
      ? '  no games yet, so no shared sessions — run seed:content, then this again'
      : `  ${String(sessions.total)} shared game sessions (${String(sessions.made)} new), ` +
          'so PLAYED WITH RECENTLY has rows',
  );
  console.log(`  ${String(styled)} games with a disk their author chose`);
  if (!process.argv.includes('--no-analytics')) {
    console.log(`analytics: ${await seedAnalytics(prisma)}`);
  }
  // After the analytics, which create the sample games again on every run, and with the hub
  // signals last: they have the hub of the day drawn again, over the collections too.
  console.log(`collections: ${await seedCollections(prisma, ids)}`);
  console.log(`hub: ${await seedHubSignals(prisma, [...ids.values()])}`);
  console.log(`notifications: ${await seedNotifications(prisma, ids)}`);
  console.log('next: npm run seed:content in the Frontend, for games with playable content');
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
