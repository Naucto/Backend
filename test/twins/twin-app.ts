import { readFileSync } from 'node:fs';
import { createServer, Server } from 'node:net';
import { join } from 'node:path';

import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { setupGracefulShutdown } from '@tygra/nestjs-graceful-shutdown';
import cookieParser from 'cookie-parser';

import { createScratchDatabase, emptyTables } from '../../prisma/local-database';
import { readJsonBodiesOnly } from '../../src/common/json-bodies';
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

/** Listens on the port until it is closed, or `null` when it is taken. */
async function hold(port: number): Promise<Server | null> {
  return new Promise((resolve) => {
    const holder = createServer();
    holder.once('error', () => resolve(null));
    holder.listen(port, () => resolve(holder));
  });
}

async function letGo(holder: Server): Promise<void> {
  await new Promise((resolve) => holder.close(resolve));
}

interface ClaimedPorts {
  base: number;
  release: () => Promise<void>;
}

/**
 * A port from which as many as there are socket servers are free in a row. They are bound seconds
 * later, once the application is up, so the one after them is held until then and beyond: another
 * run that draws the same block finds it taken.
 */
async function claimPorts(): Promise<ClaimedPorts> {
  const blockSize = SOCKET_SERVERS.length + 1;
  for (;;) {
    const base = 20_000 + blockSize * Math.floor((Math.random() * 10_000) / blockSize);
    const claim = await hold(base + SOCKET_SERVERS.length);
    if (!claim) {
      continue;
    }
    const probes = await Promise.all(SOCKET_SERVERS.map((_, index) => hold(base + index)));
    await Promise.all(probes.map((probe) => probe && letGo(probe)));
    if (probes.every(Boolean)) {
      return { base, release: () => letGo(claim) };
    }
    await letGo(claim);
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
  const nest = module.createNestApplication<NestExpressApplication>({
    logger: ['error'],
    bodyParser: false,
  });
  nest.use(cookieParser());
  useTextJsonParser(nest);
  readJsonBodiesOnly(nest);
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
  const ports = await claimPorts();
  const restoreEnv = setEnv({
    DATABASE_URL: scratch.url,
    BACKEND_WEBRTC_PORT_BASE: String(ports.base),
    BACKEND_WEBRTC_HOSTNAME: 'localhost',
    JWT_SECRET: 'twin-runs-only',
    FRONTEND_URL: 'http://localhost:3001',
    EDGE_ENDPOINT: 'http://localhost:9000/twins',
    S3_BUCKET_NAME: 'twins',
  });
  // A connection left open would keep Jest from ever exiting, so a start that fails gives it back.
  const release = async (): Promise<void> => {
    await ports.release();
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
    notificationsUrl: `ws://localhost:${ports.base + SOCKET_SERVERS.indexOf(WEBRTC_SERVER_NAMES.user)}`,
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
