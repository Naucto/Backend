import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PrismaClient } from '@prisma/client';
import { Client } from 'pg';

const MIGRATIONS = join(__dirname, 'migrations');

/** Hosts a development database is reached on, from the host machine or the compose network. */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', 'db', 'postgres'];

/**
 * Throws unless the connection string targets a local database: the scripts calling it write
 * synthetic data or drop whole databases.
 */
export function assertLocalDatabase(connectionString: string, script: string): void {
  const host = new URL(connectionString).hostname.replace(/^\[|\]$/g, '');
  if (!LOCAL_HOSTS.includes(host)) {
    throw new Error(`${script} refuses to touch a non-local database (host "${host}").`);
  }
}

export interface ScratchDatabase {
  url: string;
  drop: () => Promise<void>;
}

/** An empty database of this name beside the one `base` names, with every migration applied. */
export async function createScratchDatabase(
  base: string,
  name: string,
  script: string,
): Promise<ScratchDatabase> {
  assertLocalDatabase(base, script);
  const url = Object.assign(new URL(base), { pathname: `/${name}` }).toString();

  const admin = new Client({ connectionString: base });
  await admin.connect();
  const drop = async (): Promise<void> => {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  };

  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
    const scratch = new Client({ connectionString: url });
    // Dropping the database under it is how a migration that failed lets go of this connection.
    scratch.on('error', () => undefined);
    await scratch.connect();
    for (const migration of readdirSync(MIGRATIONS)
      .filter((entry) => /^\d/.test(entry))
      .sort()) {
      await scratch.query(readFileSync(join(MIGRATIONS, migration, 'migration.sql'), 'utf-8'));
    }
    await scratch.end();
  } catch (error) {
    await drop();
    throw error;
  }

  return { url, drop };
}

/** Empties every table of a scratch database and starts its sequences again. */
export async function emptyTables(client: PrismaClient): Promise<void> {
  const tables = await client.$queryRaw<{ name: string }[]>`
    SELECT tablename AS name FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await client.$executeRawUnsafe(
    `TRUNCATE ${tables.map((table) => `"${table.name}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );
}
