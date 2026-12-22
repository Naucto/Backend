import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { withEnv } from '../../../test/env';
import { uuidOf } from '../../../test/uuid';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { HubService } from './hub.service';
import { ShareService } from './share.service';

const GAME = uuidOf(3);

describe('ShareService', () => {
  let service: ShareService;
  const prisma = { project: { findMany: jest.fn() } };
  const s3 = { readFileStart: jest.fn() };
  const hub = { fetchRelease: jest.fn() };

  const release = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: GAME,
    name: 'Space <Cat>',
    shortDesc: 'Meow in orbit',
    longDesc: null,
    coverUrl: 'https://cdn.example/projects/c/image?v=1',
    clipUrl: null,
    disk: null,
    creator: { id: uuidOf(1), username: 'theo' },
    viewCount: 1234,
    uniquePlayers: 1,
    likes: 0,
    commentCount: 0,
    tags: [],
    ...fields,
  });

  /** The content of the tag `key` names, as the page writes it. */
  const tag = (page: string, key: string): string | null =>
    new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)">`).exec(page)?.[1] ?? null;

  beforeEach(async () => {
    jest.resetAllMocks();
    s3.readFileStart.mockResolvedValue(null);
    withEnv({ FRONTEND_URL: 'https://naucto.net' });
    const module = await Test.createTestingModule({
      providers: [
        ShareService,
        { provide: PrismaService, useValue: prisma },
        { provide: S3Service, useValue: s3 },
        { provide: HubService, useValue: hub },
      ],
    }).compile();
    service = module.get(ShareService);
  });

  describe('gamePreview', () => {
    it('describes the game with its name, its description, its cover and its address', async () => {
      hub.fetchRelease.mockResolvedValue(release());

      const page = await service.gamePreview(GAME);

      expect(hub.fetchRelease).toHaveBeenCalledWith(null, GAME);
      expect(tag(page, 'og:title')).toBe('Space &lt;Cat&gt;');
      expect(tag(page, 'og:description')).toMatch(/\n\nMeow in orbit$/);
      expect(tag(page, 'description')).toBe('Meow in orbit');
      expect(tag(page, 'og:image')).toBe('https://cdn.example/projects/c/image?v=1');
      expect(tag(page, 'og:url')).toBe(`https://naucto.net/play/${GAME}`);
      expect(tag(page, 'twitter:card')).toBe('summary_large_image');
      expect(page).toContain('<title>Space &lt;Cat&gt; — Naucto</title>');
      expect(page).not.toContain('<Cat>');
      expect(tag(page, 'og:video')).toBeNull();
    });

    it('prefers the long description and falls back to who made it', async () => {
      hub.fetchRelease.mockResolvedValueOnce(release({ longDesc: 'A long tale' }));
      expect(tag(await service.gamePreview(GAME), 'description')).toBe('A long tale');

      hub.fetchRelease.mockResolvedValueOnce(release({ shortDesc: '' }));
      expect(tag(await service.gamePreview(GAME), 'description')).toContain('A game by theo');
    });

    it('opens the card with the counts and the tags, which a search engine is not told', async () => {
      hub.fetchRelease.mockResolvedValueOnce(
        release({ tags: ['coop', 'platformer'], likes: 2, commentCount: 15_400 }),
      );
      const page = await service.gamePreview(GAME);

      expect(tag(page, 'og:description')).toBe(
        '👀 1.2k views\u2003🎮 1 player\u2003❤️ 2 likes\u2003💬 15k comments\n#coop #platformer\n\nMeow in orbit',
      );
      expect(tag(page, 'description')).toBe('Meow in orbit');

      hub.fetchRelease.mockResolvedValueOnce(release());
      expect(tag(await service.gamePreview(GAME), 'og:description')).toBe(
        '👀 1.2k views\u2003🎮 1 player\u2003❤️ 0 likes\n\nMeow in orbit',
      );
    });

    it('shows the cover large and offers no clip, which Discord draws black', async () => {
      hub.fetchRelease.mockResolvedValue(release({ clipUrl: 'https://cdn.example/clip?v=2' }));

      const page = await service.gamePreview(GAME);

      expect(tag(page, 'og:type')).toBe('website');
      expect(tag(page, 'og:video')).toBeNull();
      expect(tag(page, 'twitter:card')).toBe('summary_large_image');
      expect(tag(page, 'og:image')).toBe('https://cdn.example/projects/c/image?v=1');
    });

    it('states the size of the cover its header gives, and nothing when it gives none', async () => {
      hub.fetchRelease.mockResolvedValue(release());
      // A PNG signature, then an IHDR of 450×360.
      const png = new Uint8Array(24);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      new DataView(png.buffer).setUint32(16, 450);
      new DataView(png.buffer).setUint32(20, 360);
      s3.readFileStart.mockResolvedValue(png);

      const page = await service.gamePreview(GAME);

      expect(tag(page, 'og:image:width')).toBe('450');
      expect(tag(page, 'og:image:height')).toBe('360');
      expect(tag(page, 'twitter:image')).toBe('https://cdn.example/projects/c/image?v=1');

      s3.readFileStart.mockResolvedValue(null);
      expect(tag(await service.gamePreview(GAME), 'og:image:width')).toBeNull();
    });

    it('colours the card with the disk and draws a small one without a cover', async () => {
      hub.fetchRelease.mockResolvedValue(
        release({ coverUrl: null, disk: { color: '#ff77a8', finish: 'MATTE' } }),
      );

      const page = await service.gamePreview(GAME);

      expect(tag(page, 'theme-color')).toBe('#ff77a8');
      expect(tag(page, 'twitter:card')).toBe('summary');
      expect(tag(page, 'og:image')).toBeNull();
    });

    it('answers what the hub answers for a game that is not on it', async () => {
      hub.fetchRelease.mockRejectedValue(new NotFoundException());

      await expect(service.gamePreview(GAME)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('oembed', () => {
    it('frames a game named by its page or its frame, no larger than the room given', async () => {
      hub.fetchRelease.mockResolvedValue(release());

      const answer = await service.oembed({
        url: `https://naucto.net/embed/${GAME.toUpperCase()}`,
        maxWidth: 400,
      });

      expect(hub.fetchRelease).toHaveBeenCalledWith(null, GAME);
      expect(answer).toMatchObject({
        type: 'rich',
        title: 'Space <Cat>',
        author_name: 'theo',
        author_url: 'https://naucto.net/u/theo',
        provider_url: 'https://naucto.net',
        width: 400,
        height: 360,
        thumbnail_url: 'https://cdn.example/projects/c/image?v=1',
      });
      expect(answer.html).toContain(`src="https://naucto.net/embed/${GAME}"`);
      expect(answer.html).toContain('title="Space &lt;Cat&gt;"');
    });

    it('knows no address but a game of the web app', async () => {
      for (const url of [
        'not a url',
        `https://evil.example/play/${GAME}`,
        'https://naucto.net/hub',
        `https://naucto.net/edit/${GAME}`,
      ]) {
        await expect(service.oembed({ url })).rejects.toBeInstanceOf(NotFoundException);
      }
      expect(hub.fetchRelease).not.toHaveBeenCalled();
    });

    it('is offered by the preview page', async () => {
      hub.fetchRelease.mockResolvedValue(release());
      const page = await service.gamePreview(GAME);
      expect(page).toContain(
        `<link rel="alternate" type="application/json+oembed" href="https://naucto.net/oembed?url=https%3A%2F%2Fnaucto.net%2Fplay%2F${GAME}&amp;format=json"`,
      );
    });
  });

  describe('gamesSitemap', () => {
    it('lists the games on the hub at their address, with their last release', async () => {
      prisma.project.findMany.mockResolvedValue([
        { id: GAME, publishedAt: new Date('2026-12-19T21:04:00Z') },
      ]);

      const sitemap = await service.gamesSitemap();

      expect(prisma.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ hiddenAt: null }) }),
      );
      expect(sitemap).toContain(
        `<url><loc>https://naucto.net/play/${GAME}</loc><lastmod>2026-12-19T21:04:00.000Z</lastmod></url>`,
      );
      expect(sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    });
  });
});
