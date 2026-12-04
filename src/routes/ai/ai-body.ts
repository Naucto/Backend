import express, { NextFunction, Request, Response } from 'express';

import { PROJECT_BLOB_MAX_BYTES } from '../project/content-size';

/**
 * What a workspace write may weigh: the two whole game states a review or a merge sends, each at
 * the project blob limit and a third more in base64, and room for the JSON around them.
 */
export const AI_BODY_MAX_BYTES = 2 * 4 * Math.ceil(PROJECT_BLOB_MAX_BYTES / 3) + 64 * 1024;

const aiJson = express.json({ limit: AI_BODY_MAX_BYTES });

/** The routes a game state is sent to; the other `/ai` routes keep Nest's own limit. */
export const AI_BODY_PATHS = ['/ai/mcp/workspace', '/ai/projects/:id/workspace/review'];

/**
 * The body parser of the `/ai` routes that carry whole game states, larger than Nest's default.
 *
 * Named on purpose: Nest skips its own JSON parser when it finds an Express layer called
 * `jsonParser`, so an anonymous `express.json()` would leave every other route without a body.
 */
export function aiJsonParser(req: Request, res: Response, next: NextFunction): void {
  aiJson(req, res, next);
}
