import express, { Express, Request, Response } from 'express';
import request from 'supertest';

import { PROJECT_BLOB_MAX_BYTES } from '../project/content-size';
import { AI_BODY_PATHS, aiJsonParser } from './ai-body';

describe('aiJsonParser', () => {
  const app = (): Express => {
    const server = express();
    server.use(AI_BODY_PATHS, aiJsonParser);
    server.post('*path', (req: Request, res: Response) => {
      const body = req.body as { base?: string; draft?: string } | undefined;
      res.json({ base: body?.base?.length ?? null, draft: body?.draft?.length ?? null });
    });
    return server;
  };
  const review = '/ai/projects/00000000-0000-4000-8000-000000000005/workspace/review';

  it('takes a review of two states at the project blob limit', async () => {
    const state = Buffer.alloc(PROJECT_BLOB_MAX_BYTES).toString('base64');
    const answer = await request(app()).post(review).send({ base: state, draft: state });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ base: state.length, draft: state.length });
  });

  it('refuses more than that', async () => {
    const state = Buffer.alloc(PROJECT_BLOB_MAX_BYTES + 1024 * 1024).toString('base64');
    const answer = await request(app()).post(review).send({ base: state, draft: state });
    expect(answer.status).toBe(413);
  });

  it('leaves the other routes to Nest', async () => {
    const answer = await request(app()).post('/ai/oauth/device').send({ base: 'x' });
    expect(answer.body).toEqual({ base: null, draft: null });
  });
});
