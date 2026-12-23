import express, { RequestHandler } from 'express';

/** The routes that accept a JSON body sent as text/plain. */
export const ANALYTICS_INGEST_PATHS = [
  '/analytics',
  '/projects/releases/:id/view',
  '/reports/crash',
];

/** Parses JSON sent as text/plain on the routes browsers report usage to. */
export function useTextJsonParser(app: {
  use(paths: string[], handler: RequestHandler): unknown;
}): void {
  app.use(ANALYTICS_INGEST_PATHS, express.json({ type: 'text/plain', limit: '32kb' }));
}
