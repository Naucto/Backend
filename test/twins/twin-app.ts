import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { setupGracefulShutdown } from '@tygra/nestjs-graceful-shutdown';
import cookieParser from 'cookie-parser';

import { createScratchDatabase, emptyTables } from '../../prisma/local-database';
import { ViolationValidationPipe } from '../../src/common/pipes/violation-validation.pipe';
import { databaseUrl } from '../../src/prisma/database-url';
import { PrismaService } from '../../src/prisma/prisma.service';
import { AnalyticsFinalizeService } from '../../src/routes/analytics/analytics-finalize.service';
import { useTextJsonParser } from '../../src/routes/analytics/analytics-ingest-paths';
import { HubSnapshotService } from '../../src/routes/recommendations/hub-snapshot.service';
import { S3Service } from '../../src/routes/s3/s3.service';
import { WEBRTC_SERVER_NAMES } from '../../src/webrtc/server/webrtc.server';
import { WebRTCService } from '../../src/webrtc/webrtc.service';
import { inCi, setEnv } from '../env';

const RELAYS = join(__dirname, '../../config/webrtc.example.json');

const SOCKET_SERVERS = Object.values(WEBRTC_SERVER_NAMES);

/** An object store that holds nothing and takes whatever it is given. */
const EMPTY_STORE = {
  getFileMetadataOrNull: async (): Promise<null> => null,
  fileExists: async (): Promise<boolean> => false,
  listObjects: async (): Promise<never[]> => [],
  uploadFile: async (): Promise<void> => undefined,
  deleteFile: async (): Promise<void> => undefined,
  deleteFiles: async (): Promise<never[]> => [],
  setObjectPublicRead: async (): Promise<void> => undefined,
};

export interface Account {
  id: string;
  email: string;
}

export interface TwinApp {
  nest: NestExpressApplication;
  prisma: PrismaService;
  /** The scratch database, for what looks at it from outside the application. */
  databaseUrl: string;
  notificationsUrl: string;
  tokenOf: (account: Account) => string;
  /** Back to an empty database, between two runs. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

async function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, () => probe.close(() => resolve(true)));
  });
}

/** A port from which as many as there are socket servers are free in a row. */
async function freePortBase(): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * 10_000);
    const free = await Promise.all(SOCKET_SERVERS.map((_, index) => isFree(base + index)));
    if (free.every(Boolean)) {
      return base;
    }
  }
}

/**
 * Time passes when a script says so: a job that ran by itself would speak in the middle of a step,
 * or keep a hub drawn before the script made its games.
 */
function stopTheClock(nest: NestExpressApplication): void {
  const scheduler = nest.get(SchedulerRegistry);
  scheduler.getCronJobs().forEach((job) => void job.stop());
  scheduler.getIntervals().forEach((name) => scheduler.deleteInterval(name));
  // What each of these catches up on a few seconds after the start is a timer of its own.
  nest.get(HubSnapshotService, { strict: false }).onApplicationShutdown();
  nest.get(AnalyticsFinalizeService, { strict: false }).onApplicationShutdown();
}

/**
 * Postgres measures its tables when it likes, and may then read them another way: rows no query
 * puts in order, the people of a game for one, change places in the middle of a script.
 */
async function stopTheUpkeep(prisma: PrismaService): Promise<void> {
  await prisma.$executeRaw`
    DO $$
    DECLARE one regclass;
    BEGIN
      FOR one IN SELECT oid FROM pg_class
        WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace
      LOOP
        EXECUTE format('ALTER TABLE %s SET (autovacuum_enabled = false)', one);
      END LOOP;
    END $$`;
}

/** The application as `main.ts` serves it. Only the object store is replaced. */
async function bootApplication(): Promise<NestExpressApplication> {
  // Loaded once the environment is set: some modules read it as they are evaluated.
  const { AppModule } = await import('../../src/app.module');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(S3Service)
    .useValue(EMPTY_STORE)
    .compile();
  const nest = module.createNestApplication<NestExpressApplication>({ logger: ['error'] });
  nest.use(cookieParser());
  useTextJsonParser(nest);
  nest.useGlobalPipes(
    new ViolationValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  // Closes the socket servers with the rest.
  setupGracefulShutdown({ app: nest });
  try {
    await nest.listen(0);
    stopTheClock(nest);
    // `config/webrtc.json` is not in the repository, and a session is not joined without relays.
    nest.get(WebRTCService).applyConfig(JSON.parse(readFileSync(RELAYS, 'utf-8')), RELAYS);
  } catch (error) {
    // What failed is the start; closing what half started may fail too, and would hide it.
    await nest.close().catch(() => undefined);
    throw error;
  }

  return nest;
}

async function startTwinApp(): Promise<TwinApp> {
  const scratch = await createScratchDatabase(
    databaseUrl(),
    `naucto_twins_${process.pid}`,
    'The twin runs',
  );
  const portBase = await freePortBase();
  const restoreEnv = setEnv({
    DATABASE_URL: scratch.url,
    BACKEND_WEBRTC_PORT_BASE: String(portBase),
    BACKEND_WEBRTC_HOSTNAME: 'localhost',
    JWT_SECRET: 'twin-runs-only',
    FRONTEND_URL: 'http://localhost:3001',
    EDGE_ENDPOINT: 'http://localhost:9000/twins',
    S3_BUCKET_NAME: 'twins',
  });
  // A connection left open would keep Jest from ever exiting, so a start that fails gives it back.
  const release = async (): Promise<void> => {
    await scratch.drop();
    restoreEnv();
  };
  const nest = await bootApplication().catch(async (error: unknown) => {
    await release();
    throw error;
  });

  const prisma = nest.get(PrismaService);
  await stopTheUpkeep(prisma);
  const jwt = nest.get(JwtService, { strict: false });

  return {
    nest,
    prisma,
    databaseUrl: scratch.url,
    notificationsUrl: `ws://localhost:${portBase + SOCKET_SERVERS.indexOf(WEBRTC_SERVER_NAMES.user)}`,
    tokenOf: ({ id, email }) => jwt.sign({ sub: id, email }),
    reset: () => emptyTables(prisma),
    close: async () => {
      await nest.close();
      await release();
    },
  };
}

/**
 * A mocked database proves neither a query nor a count, and without a real one these specs prove
 * nothing: they are skipped on a machine whose environment names none, and never in CI.
 */
export const describeWithDatabase = databaseUrl() || inCi() ? describe : describe.skip;

/** Starts the application for the specs of a `describe`, and stops it after them. */
export function useTwinApp(): () => TwinApp {
  let app: TwinApp | undefined;

  beforeAll(async () => {
    app = await startTwinApp();
  }, 120_000);
  afterAll(() => app?.close(), 30_000);

  return () => {
    if (!app) {
      throw new Error('The application is only there once the tests run');
    }
    return app;
  };
}
