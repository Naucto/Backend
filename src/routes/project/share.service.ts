import { Injectable } from '@nestjs/common';

import { siteUrls } from '../../common/site-urls';
import { PrismaService } from '../../prisma/prisma.service';
import { readImageSize } from '../../util/image-size';
import { S3Service } from '../s3/s3.service';
import { HubService } from './hub.service';
import { projectKeys } from './project-keys';
import { PUBLISHED } from './project-select';

/** What one sitemap file may list, by the sitemaps.org protocol. */
const SITEMAP_MAX_URLS = 50_000;

/** Where a PNG, GIF or WebP states its size, and where nearly every JPEG does. */
const IMAGE_HEADER_BYTES = 64 * 1024;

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
    // Its size is left out: clips were recorded at several, and a card measures the file itself.
    const [clipType, coverSize] = await Promise.all([
      release.clipUrl
        ? this.s3Service
            .getFileMetadataOrNull(projectKeys.clip(release.id))
            .then((head) => head?.ContentType?.split(';')[0]?.trim())
        : undefined,
      release.coverUrl
        ? this.s3Service
            .readFileStart(projectKeys.cover(release.id), IMAGE_HEADER_BYTES)
            .then((bytes) => (bytes ? readImageSize(bytes) : null))
        : null,
    ]);
    const video = release.clipUrl && clipType ? release.clipUrl : null;

    const tags: [string, string, string][] = [
      ['name', 'description', description],
      ['name', 'author', release.creator.username],
      ['property', 'og:site_name', 'Naucto'],
      ['property', 'og:type', video ? 'video.other' : 'website'],
      ['property', 'og:title', release.name],
      ['property', 'og:description', description],
      ['property', 'og:url', address],
      ['name', 'twitter:card', release.coverUrl ? 'summary_large_image' : 'summary'],
    ];
    if (video && clipType) {
      tags.push(
        ['property', 'og:video', video],
        ['property', 'og:video:secure_url', video],
        ['property', 'og:video:type', clipType],
      );
    }
    // The cover is also the frame a card shows over its video before it plays. Discord takes it
    // only once it knows its size, which the tags give rather than leave it to measure.
    if (release.coverUrl) {
      tags.push(
        ['property', 'og:image', release.coverUrl],
        ['property', 'og:image:alt', `Cover of ${release.name}`],
      );
      if (coverSize) {
        tags.push(
          ['property', 'og:image:width', String(coverSize.width)],
          ['property', 'og:image:height', String(coverSize.height)],
        );
      }
      tags.push(['name', 'twitter:image', release.coverUrl]);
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
