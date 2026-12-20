import { ExecutionContext, HttpStatus, INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { uuidOf } from '../../../test/uuid';
import { ProjectHiddenException } from './project.error';
import { ShareController } from './share.controller';
import { ShareService } from './share.service';

const GAME = uuidOf(3);

describe('share routes', () => {
  let app: INestApplication;
  const share = { gamePreview: jest.fn(), gamesSitemap: jest.fn(), oembed: jest.fn() };
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeEach(async () => {
    jest.resetAllMocks();
    const module = await Test.createTestingModule({
      controllers: [ShareController],
      providers: [
        { provide: ShareService, useValue: share },
        {
          provide: APP_GUARD,
          useValue: { canActivate: (_context: ExecutionContext): boolean => true },
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    // As main.ts sets it, so the query is validated and its numbers parsed.
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves the preview of a game as a page a cache may keep', async () => {
    share.gamePreview.mockResolvedValue('<!doctype html>');

    const response = await http().get(`/share/play/${GAME.toUpperCase()}`);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.headers['content-type']).toMatch(/^text\/html/);
    expect(response.headers['cache-control']).toBe('public, max-age=3600');
    expect(response.text).toBe('<!doctype html>');
    expect(share.gamePreview).toHaveBeenCalledWith(GAME);
  });

  it('refuses an address that is not an id, and passes on a withheld game', async () => {
    expect((await http().get('/share/play/42')).status).toBe(HttpStatus.BAD_REQUEST);

    share.gamePreview.mockRejectedValue(new ProjectHiddenException());
    expect((await http().get(`/share/play/${GAME}`)).status).toBe(HttpStatus.FORBIDDEN);
  });

  it('serves the sitemap as XML', async () => {
    share.gamesSitemap.mockResolvedValue('<?xml version="1.0"?><urlset/>');

    const response = await http().get('/share/sitemap.xml');

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.headers['content-type']).toMatch(/^application\/xml/);
    expect(response.text).toBe('<?xml version="1.0"?><urlset/>');
  });

  it('answers oEmbed in JSON for the room the consumer has, and refuses XML', async () => {
    share.oembed.mockResolvedValue({ version: '1.0', type: 'rich' });
    const url = `https://naucto.net/play/${GAME}`;

    const response = await http().get('/share/oembed').query({ url, maxwidth: '400' });

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.body).toEqual({ version: '1.0', type: 'rich' });
    expect(share.oembed).toHaveBeenCalledWith({ url, maxWidth: 400, maxHeight: undefined });

    const xml = await http().get('/share/oembed').query({ url, format: 'xml' });
    expect(xml.status).toBe(HttpStatus.NOT_IMPLEMENTED);
    expect((await http().get('/share/oembed')).status).toBe(HttpStatus.BAD_REQUEST);
  });
});
