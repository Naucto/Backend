import { Injectable, NotFoundException } from '@nestjs/common';

import { siteUrls } from '../../common/site-urls';
import { PrismaService } from '../../prisma/prisma.service';
import { readImageSize } from '../../util/image-size';
import { S3Service } from '../s3/s3.service';
import { OembedDto } from './dto/oembed.dto';
import { HubService } from './hub.service';
import { projectKeys } from './project-keys';
import { PUBLISHED, ReleaseProject } from './project-select';

/** What one sitemap file may list, by the sitemaps.org protocol. */
const SITEMAP_MAX_URLS = 50_000;

/** The frame oEmbed offers: the console's screen at twice its size, with the game's name over it. */
const EMBED_WIDTH = 640;
const EMBED_HEIGHT = 440;

/** How long a consumer of oEmbed may keep an answer, in seconds. */
const OEMBED_CACHE_SECONDS = 3600;

/** A page of a game on the web app, or its frame: the two addresses oEmbed is asked about. */
const GAME_PATH = /^\/(?:play|embed)\/([0-9a-f-]{36})\/?$/i;

/** What a consumer of oEmbed asks about: a page of the web app, and the room it has. */
export interface OembedRequest {
  url: string;
  maxWidth?: number | undefined;
  maxHeight?: number | undefined;
}

/** Where a PNG, GIF or WebP states its size, and where nearly every JPEG does. */
const IMAGE_HEADER_BYTES = 64 * 1024;

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** The id of the game a page of the web app shows, or null for any other address. */
function gameIdOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const match = GAME_PATH.exec(parsed.pathname);
  const id = match?.[1]?.toLowerCase();
  // Only the web app's own pages: the id must name a game there, at the origin it is served from.
  if (!id || parsed.origin !== new URL(siteUrls.play(id)).origin) {
    return null;
  }
  return id;
}

/** A count as a card shows it: 980, 1.2k, 12k, 3.4M. */
function compact(count: number): string {
  for (const [size, unit] of [
    [1_000_000, 'M'],
    [1_000, 'k'],
  ] as const) {
    if (count >= size) {
      const value = count / size;
      return `${value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.floor(value))}${unit}`;
    }
  }
  return String(count);
}

/** `count` and its noun, singular for one. */
function counted(count: number, noun: string, plural = `${noun}s`): string {
  return `${compact(count)} ${count === 1 ? noun : plural}`;
}

/**
 * What a card says of a game before its description: its counts on one line, its tags on the
 * next. A card cuts a long description, so these come first. An em space keeps the counts apart
 * where a card collapses runs of ordinary spaces.
 */
function cardSummary(release: ReleaseProject): string {
  const counts = [
    `👀 ${counted(release.viewCount, 'view')}`,
    `🎮 ${counted(release.uniquePlayers, 'player')}`,
    `❤️ ${counted(release.likes, 'like')}`,
    ...(release.forkCount > 0 ? [`🔀 ${counted(release.forkCount, 'remix', 'remixes')}`] : []),
  ].join('\u2003');
  const tags = release.tags.map((tag) => `#${tag}`).join(' ');
  return tags ? `${counts}\n${tags}` : counts;
}

/** Text and addresses as they may stand in an attribute or between tags of HTML or XML. */
const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

/**
 * What a published game looks like from outside the app: the card a chat or a social network
 * draws for a link to it, and the list of games given to search engines. Both are read from the
 * row and the stored cover as they are; nothing is rendered or stored for them.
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
    // The clip is not offered: Discord draws a recorded clip as a black player whatever picture
    // the tags give it, so a card shows the cover, large, wherever there is one.
    const coverSize = release.coverUrl
      ? await this.s3Service
          .readFileStart(projectKeys.cover(release.id), IMAGE_HEADER_BYTES)
          .then((bytes) => (bytes ? readImageSize(bytes) : null))
      : null;

    const tags: [string, string, string][] = [
      ['name', 'description', description],
      ['name', 'author', release.creator.username],
      ['property', 'og:site_name', 'Naucto'],
      ['property', 'og:type', 'website'],
      ['property', 'og:title', release.name],
      ['property', 'og:description', `${cardSummary(release)}\n\n${description}`],
      ['property', 'og:url', address],
      ['name', 'twitter:card', release.coverUrl ? 'summary_large_image' : 'summary'],
    ];
    // Its size lets a card lay it out before fetching it.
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
<link rel="alternate" type="application/json+oembed" href="${escape(siteUrls.oembed(address))}" title="${escape(release.name)}">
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

  /**
   * A game as a frame another site shows, by the oEmbed protocol: the iframe of its /embed/ page,
   * no larger than the consumer has room for. A 404 for an address that names no game of the web
   * app, and what the hub answers for a game that is not on it.
   */
  async oembed({ url, maxWidth, maxHeight }: OembedRequest): Promise<OembedDto> {
    const projectId = gameIdOf(url);
    if (!projectId) {
      throw new NotFoundException('Not the address of a game on Naucto');
    }
    const release = await this.hubService.fetchRelease(projectId);
    const width = Math.min(EMBED_WIDTH, maxWidth ?? EMBED_WIDTH);
    const height = Math.min(EMBED_HEIGHT, maxHeight ?? EMBED_HEIGHT);

    return {
      version: '1.0',
      type: 'rich',
      provider_name: 'Naucto',
      provider_url: new URL(siteUrls.play(release.id)).origin,
      title: release.name,
      author_name: release.creator.username,
      author_url: siteUrls.profile(release.creator.username),
      html: `<iframe src="${escape(siteUrls.embed(release.id))}" title="${escape(release.name)}" width="${String(width)}" height="${String(height)}" frameborder="0" allow="fullscreen; gamepad; autoplay" allowfullscreen></iframe>`,
      width,
      height,
      ...(release.coverUrl ? { thumbnail_url: release.coverUrl } : {}),
      cache_age: OEMBED_CACHE_SECONDS,
    };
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
