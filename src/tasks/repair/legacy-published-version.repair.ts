import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { GAME_CONTENT_TYPE, RELEASE_VERSION } from '../../routes/project/project-content.service';
import { projectKeys } from '../../routes/project/project-keys';
import { S3Service } from '../../routes/s3/s3.service';

/** The version the web app once rewrote on every publication, which read as the game's state. */
const LEGACY_NAME = 'published';

/**
 * Renames the legacy `published` version to a release version, so a game unpublished since does not
 * keep showing it and the releases that follow are numbered after it. It becomes `release 1`, or
 * `release 0` when the game has been released again since the deploy: it is older than those.
 * Idempotent: a renamed project no longer holds the legacy version, and a run stopped between the
 * copy and the removal finds the copy already there.
 */
@Injectable()
export class LegacyPublishedVersionRepair {
  private readonly logger = new Logger(LegacyPublishedVersionRepair.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
  ) {}

  async run(): Promise<string[]> {
    const projects = await this.prisma.project.findMany({
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const renamed: string[] = [];

    for (const { id } of projects) {
      const legacyKey = projectKeys.checkpoint(id, LEGACY_NAME);
      const legacy = await this.s3.getFileMetadataOrNull(legacyKey);
      if (!legacy) {
        continue;
      }

      const releases = (await this.s3.listObjects({ prefix: projectKeys.checkpoints(id) }))
        .map((object) => object.Key!.split('/').pop()!)
        .filter((name) => RELEASE_VERSION.test(name));
      const copied =
        releases.includes('release 1') &&
        (await this.s3.getFileMetadataOrNull(projectKeys.checkpoint(id, 'release 1')))?.ETag ===
          legacy.ETag;
      const target = copied || releases.length === 0 ? 'release 1' : 'release 0';

      if (!copied) {
        await this.s3.uploadFile({
          file: await this.s3.downloadFile({ key: legacyKey }),
          keyName: projectKeys.checkpoint(id, target),
          contentType: GAME_CONTENT_TYPE,
        });
      }
      await this.s3.deleteFile({ key: legacyKey });
      this.logger.log(`Project ${id}: version '${LEGACY_NAME}' renamed '${target}'`);
      renamed.push(id);
    }

    this.logger.log(`Checked ${projects.length} projects, renamed ${renamed.length}`);
    return renamed;
  }
}
