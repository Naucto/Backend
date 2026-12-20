import { Injectable } from '@nestjs/common';

import { siteUrls } from '../../common/site-urls';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { HubService } from './hub.service';
import { projectKeys } from './project-keys';
import { PUBLISHED } from './project-select';

/** What one sitemap file may list, by the sitemaps.org protocol. */
const SITEMAP_MAX_URLS = 50_000;

/** A clip is recorded at the console's native screen. */
const CLIP_WIDTH = 320;
const CLIP_HEIGHT = 180;

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text and addresses as they may stand in an attribute or between tags of HTML or XML. */
const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

/**
 * What a published game looks like from outside the app: the card a chat or a social network
 * draws for a link to it, and the list of games given to search engines. Both are read from the
 * row and the stored cover and clip as they are; nothing is rendered or stored for them.
 */
@Injectable()
export class ShareService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly hubService: HubService,
  ) {}

  /**
   * A page holding only the Open Graph and Twitter tags of a game, for the crawlers of link
   * previews, which run no script and so never see what the web app writes into its page. A
   * 404 for a draft or a gap and a 403 for a withheld game, as the hub answers.
   */
  async gamePreview(projectId: string): Promise<string> {
    const release = await this.hubService.fetchRelease(projectId);
    const address = siteUrls.play(release.id);
    const description =
      release.longDesc ||
      release.shortDesc ||
      `A game by ${release.creator.username} on Naucto, the fantasy console in your browser.`;
    // The clip's container decides whether a card can play it; its type is kept with the object.
    const clipType = release.clipUrl
      ? (await this.s3Service.getFileMetadataOrNull(projectKeys.clip(release.id)))?.ContentType
      : undefined;

    const tags: [string, string, string][] = [
      ['name', 'description', description],
      ['name', 'author', release.creator.username],
      ['property', 'og:site_name', 'Naucto'],
      ['property', 'og:type', clipType ? 'video.other' : 'website'],
      ['property', 'og:title', release.name],
      ['property', 'og:description', description],
      ['property', 'og:url', address],
      ['name', 'twitter:card', release.coverUrl ? 'summary_large_image' : 'summary'],
    ];
    if (release.coverUrl) {
      tags.push(
        ['property', 'og:image', release.coverUrl],
        ['property', 'og:image:alt', `Cover of ${release.name}`],
      );
    }
    if (release.clipUrl && clipType) {
      tags.push(
        ['property', 'og:video', release.clipUrl],
        ['property', 'og:video:secure_url', release.clipUrl],
        ['property', 'og:video:type', clipType.split(';')[0]!.trim()],
        ['property', 'og:video:width', String(CLIP_WIDTH)],
        ['property', 'og:video:height', String(CLIP_HEIGHT)],
      );
    }
    // Discord draws the edge of the card in this colour: the game's disk, where it has one.
    if (release.disk) {
      tags.push(['name', 'theme-color', release.disk.color]);
    }

    const head = tags
      .map(([kind, key, value]) => `<meta ${kind}="${key}" content="${escape(value)}">`)
      .join('\n');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escape(release.name)} — Naucto</title>
<link rel="canonical" href="${escape(address)}">
${head}
</head>
<body>
<h1>${escape(release.name)}</h1>
<p>${escape(description)}</p>
<p><a href="${escape(address)}">Play ${escape(release.name)} on Naucto</a></p>
</body>
</html>
`;
  }

  /** The address of every game on the hub, the latest released first, for search engines. */
  async gamesSitemap(): Promise<string> {
    const games = await this.prisma.project.findMany({
      where: PUBLISHED,
      select: { id: true, publishedAt: true },
      orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
      take: SITEMAP_MAX_URLS,
    });
    const urls = games.map(
      ({ id, publishedAt }) =>
        `  <url><loc>${escape(siteUrls.play(id))}</loc>${
          publishedAt ? `<lastmod>${publishedAt.toISOString()}</lastmod>` : ''
        }</url>`,
    );

    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls,
      '</urlset>',
      '',
    ].join('\n');
  }
}
