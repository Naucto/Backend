import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  ConflictException,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AiWorkspace } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { ProjectContentService } from '../project/project-content.service';
import { projectKeys } from '../project/project-keys';
import { DownloadedFile } from '../s3/s3.interface';
import { S3Service } from '../s3/s3.service';
import { AiService } from './ai.service';
import { AiCategory, AiSaveDto, AiSaveSource, AiWorkspaceDto, AiWorkspacePart } from './dto/ai.dto';

/** A game document as it arrives: a multipart file, never read here. */
export type GameBlob = Pick<Express.Multer.File, 'buffer' | 'mimetype' | 'originalname' | 'size'>;

/** What a write sends: the revision it read, the draft, and a new base where it took a save in. */
export interface AiSaveWrite {
  revision: number;
  draft: GameBlob;
  base?: GameBlob;
}

/** What a person kept and left: the document they now have, and the draft still to review. */
export interface AiReview {
  revision: number;
  base: GameBlob;
  draft: GameBlob;
  categories: AiCategory[];
}

const STALE = 'The AI save changed since it was read: read it again';
const EMPTY = 'A game document cannot be empty';

const blobOf = (bytes: Buffer): GameBlob => ({
  buffer: bytes,
  mimetype: 'application/octet-stream',
  originalname: 'state',
  size: bytes.length,
});

/**
 * The assistant's isolated copy of a project: two game documents kept in the bucket like every
 * other, as opaque blobs, and a row that says which are current. The server only keeps and hands
 * them out: what a state holds is read and written by the engine, in the MCP and in the editor.
 *
 * The assistant writes its draft; a person sets it against the open document in the editor's diff
 * mode, keeps changes one at a time and writes the result through the ordinary editing session.
 * The review then hands back the document as it now stands as the new base, and what was left
 * pending as the new draft, so a change is offered again only until it is decided.
 *
 * A write puts its blobs at keys of its own, then moves the row onto them only if no one wrote
 * since it read: a stale write leaves nothing behind, and the blobs it replaced go once it won.
 */
@Injectable()
export class AiWorkspaceService {
  private readonly logger = new Logger(AiWorkspaceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
    private readonly content: ProjectContentService,
    private readonly s3: S3Service,
  ) {}

  private async put(projectId: string, part: AiWorkspacePart, blob: GameBlob): Promise<string> {
    if (blob.size === 0) {
      throw new UnprocessableEntityException(EMPTY);
    }
    const keyName = projectKeys.aiState(projectId, part, randomUUID());
    await this.s3.uploadFile({
      file: { ...blob, mimetype: 'application/octet-stream' } as Express.Multer.File,
      keyName,
    });
    return keyName;
  }

  /** Blobs no row points at any more. One left behind costs space, never correctness. */
  private drop(keys: string[]): void {
    if (keys.length) {
      void this.s3.deleteFiles({ keys }).catch((error: unknown) => {
        this.logger.warn(`Old AI states left in the bucket: ${String(error)}`);
      });
    }
  }

  /** The newest user save, or null for a project never saved. */
  private async latest(projectId: string): Promise<Buffer | null> {
    const file = await this.content.fetchLastVersion(projectId);
    const chunks: Buffer[] = [];
    for await (const chunk of file.body as Readable) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    const bytes = Buffer.concat(chunks);
    return bytes.length ? bytes : null;
  }

  /** The workspace, made from the latest save the first time the assistant opens it. */
  private async open(projectId: string): Promise<AiWorkspace> {
    const held = await this.prisma.aiWorkspace.findUnique({ where: { projectId } });
    if (held) {
      return held;
    }
    const latest = await this.latest(projectId);
    if (!latest) {
      throw new ConflictException('This project has never been saved: open it once in the editor');
    }
    const draftKey = await this.put(projectId, 'draft', blobOf(latest));
    const baseKey = await this.put(projectId, 'base', blobOf(latest));
    const made = await this.prisma.aiWorkspace.upsert({
      where: { projectId },
      create: { projectId, draftKey, baseKey },
      update: {},
    });
    if (made.draftKey !== draftKey) {
      // Another request opened it first: its blobs are the ones kept.
      this.drop([draftKey, baseKey]);
    }
    return made;
  }

  /**
   * Moves the workspace onto new blobs if it is still at `revision`, and answers the row as it
   * then is; a stale write takes its own blobs back out.
   */
  private async replace(
    projectId: string,
    revision: number,
    blobs: { draft: GameBlob; base?: GameBlob },
    alongside?: (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => Promise<void>,
  ): Promise<Pick<AiWorkspace, 'revision' | 'updatedAt'>> {
    const held = await this.prisma.aiWorkspace.findUnique({ where: { projectId } });
    if (held?.revision !== revision) {
      throw new ConflictException(STALE);
    }
    const draftKey = await this.put(projectId, 'draft', blobs.draft);
    const baseKey = blobs.base ? await this.put(projectId, 'base', blobs.base) : undefined;
    const fresh = [draftKey, ...(baseKey ? [baseKey] : [])];
    try {
      const written = await this.prisma.$transaction(async (tx) => {
        const [row] = await tx.aiWorkspace.updateManyAndReturn({
          where: { projectId, revision },
          data: { draftKey, ...(baseKey ? { baseKey } : {}), revision: { increment: 1 } },
          select: { revision: true, updatedAt: true },
        });
        if (!row) {
          throw new ConflictException(STALE);
        }
        await alongside?.(tx);
        return row;
      });
      this.drop([held.draftKey, ...(baseKey ? [held.baseKey] : [])]);
      return written;
    } catch (error) {
      this.drop(fresh);
      throw error;
    }
  }

  /** Where the editor stands: the revision a review must name. Nothing is made for one who looks. */
  async forEditor(projectId: string, userId: string): Promise<AiWorkspaceDto> {
    await this.ai.authorize(projectId, userId);
    const held = await this.prisma.aiWorkspace.findUnique({ where: { projectId } });
    return { revision: held?.revision ?? 0, updatedAt: held?.updatedAt ?? null };
  }

  /** One part of the workspace, for the editor; null before the assistant wrote anything. */
  async partForEditor(
    projectId: string,
    userId: string,
    part: AiWorkspacePart,
  ): Promise<DownloadedFile | null> {
    await this.ai.authorize(projectId, userId);
    const held = await this.prisma.aiWorkspace.findUnique({ where: { projectId } });
    return held
      ? this.s3.downloadFile({ key: part === 'draft' ? held.draftKey : held.baseKey })
      : null;
  }

  /**
   * A review the editor made: `base` is the document once the kept changes are in it, `draft` the
   * same with the changes still waiting. What was refused is in neither, so it is not offered
   * again. Its categories join the game's for good.
   */
  async review(projectId: string, userId: string, review: AiReview): Promise<AiWorkspaceDto> {
    await this.ai.authorize(projectId, userId);
    return this.replace(
      projectId,
      review.revision,
      { draft: review.draft, base: review.base },
      async (tx) => {
        for (const category of review.categories) {
          await tx.project.updateMany({
            where: { id: projectId, NOT: { aiCategories: { has: category } } },
            data: { aiCategories: { push: category } },
          });
        }
      },
    );
  }

  /** What the assistant reads, with the revision its next write names. */
  async read(
    projectId: string,
    source: AiSaveSource = 'draft',
  ): Promise<{ file: DownloadedFile; revision: number; updatedAt: Date }> {
    const held = await this.open(projectId);
    const of = { revision: held.revision, updatedAt: held.updatedAt };
    if (source === 'latest') {
      const latest = await this.latest(projectId);
      if (latest) {
        return {
          file: {
            body: Readable.from([latest]),
            contentType: 'application/octet-stream',
            contentLength: latest.length,
          },
          ...of,
        };
      }
    }
    const key = source === 'draft' ? held.draftKey : held.baseKey;
    return { file: await this.s3.downloadFile({ key }), ...of };
  }

  /**
   * The assistant's write: its draft, and a new base where it took a user save in. Never the
   * user's project, which only a person changes, in the editor.
   */
  async write(projectId: string, write: AiSaveWrite): Promise<AiSaveDto> {
    await this.open(projectId);
    return this.replace(projectId, write.revision, {
      draft: write.draft,
      ...(write.base ? { base: write.base } : {}),
    });
  }
}
