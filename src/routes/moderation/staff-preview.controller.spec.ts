import { HttpStatus, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NextFunction, Request, Response } from 'express';
import { Readable } from 'stream';
import request from 'supertest';

import { uuidOf } from '../../../test/uuid';
import { MODERATOR } from '../../auth/access/roles';
import { StaffPreviewController } from './staff-preview.controller';
import { StaffPreviewService } from './staff-preview.service';

describe('StaffPreviewController', () => {
  let app: INestApplication;
  const previews = {
    preview: jest.fn(),
    content: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module = await Test.createTestingModule({
      controllers: [StaffPreviewController],
      providers: [{ provide: StaffPreviewService, useValue: previews }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user: unknown }).user = { id: uuidOf(7), role: MODERATOR };
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it.each(['draft', 'release'] as const)(
    'serves the %s of a game kept as text/html as bytes nobody sniffs into a page',
    async (source) => {
      previews.content.mockResolvedValue({
        body: Readable.from(['blob']),
        contentType: 'text/html',
        contentLength: 4,
      });

      const response = await request(app.getHttpServer())
        .get(`/moderation/projects/${uuidOf(1)}/preview/content?source=${source}`)
        .expect(HttpStatus.OK);

      expect(response.headers['content-type']).toBe('application/octet-stream');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(previews.content).toHaveBeenCalledWith(
        { id: uuidOf(7), role: MODERATOR },
        uuidOf(1),
        source,
      );
    },
  );

  it('answers 204 when the game has nothing saved or released yet', async () => {
    previews.content.mockResolvedValue(null);

    await request(app.getHttpServer())
      .get(`/moderation/projects/${uuidOf(1)}/preview/content`)
      .expect(HttpStatus.NO_CONTENT);
  });
});
