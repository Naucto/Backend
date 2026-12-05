import { Readable } from 'node:stream';

import { ConflictException, UnprocessableEntityException } from '@nestjs/common';

import { uuidOf } from '../../../test/uuid';
import { PrismaService } from '../../prisma/prisma.service';
import { ProjectContentService } from '../project/project-content.service';
import { S3Service } from '../s3/s3.service';
import { AiService } from './ai.service';
import { AiWorkspaceService, GameBlob } from './ai-workspace.service';

const PROJECT = uuidOf(5);
const USER = uuidOf(1);
const blob = (text: string): GameBlob => ({
  buffer: Buffer.from(text),
  mimetype: 'application/octet-stream',
  originalname: 'state',
  size: Buffer.byteLength(text),
});

describe('AiWorkspaceService', () => {
  /** The bucket, by key. */
  let bucket: Map<string, Buffer>;
  const tx = {
    aiWorkspace: { updateManyAndReturn: jest.fn() },
    project: { updateMany: jest.fn() },
  };
  const prisma = {
    aiWorkspace: { findUnique: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)),
  };
  const ai = { authorize: jest.fn() };
  const content = { fetchLastVersion: jest.fn() };
  const s3 = {
    uploadFile: jest.fn(async ({ file, keyName }: { file: GameBlob; keyName: string }) => {
      bucket.set(keyName, file.buffer);
    }),
    downloadFile: jest.fn(async ({ key }: { key: string }) => {
      const bytes = bucket.get(key) ?? Buffer.alloc(0);
      return {
        body: Readable.from([bytes]),
        contentType: 'application/octet-stream',
        contentLength: bytes.length,
      };
    }),
    deleteFiles: jest.fn(async ({ keys }: { keys: string[] }) => {
      keys.forEach((key) => bucket.delete(key));
      return [];
    }),
  };
  const service = new AiWorkspaceService(
    prisma as unknown as PrismaService,
    ai as unknown as AiService,
    content as unknown as ProjectContentService,
    s3 as unknown as S3Service,
  );
  const DRAFT = `ai/${PROJECT}/draft/old`;
  const BASE = `ai/${PROJECT}/base/old`;
  const held = {
    projectId: PROJECT,
    revision: 3,
    draftKey: DRAFT,
    baseKey: BASE,
    updatedAt: new Date(),
  };
  const text = async (file: { body: Readable }): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of file.body) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString();
  };
  /** What the last row update pointed at. */
  const written = (): { draftKey: string; baseKey?: string } =>
    (
      tx.aiWorkspace.updateManyAndReturn.mock.calls[
        tx.aiWorkspace.updateManyAndReturn.mock.calls.length - 1
      ] as [{ data: { draftKey: string; baseKey?: string } }]
    )[0].data;

  beforeEach(() => {
    jest.clearAllMocks();
    bucket = new Map([
      [DRAFT, Buffer.from('draft')],
      [BASE, Buffer.from('base')],
    ]);
    prisma.aiWorkspace.findUnique.mockResolvedValue(held);
    tx.aiWorkspace.updateManyAndReturn.mockResolvedValue([
      { revision: 4, updatedAt: held.updatedAt },
    ]);
  });

  it('starts the assistant from the latest user save, kept in the bucket', async () => {
    prisma.aiWorkspace.findUnique.mockResolvedValueOnce(null);
    content.fetchLastVersion.mockResolvedValue({ body: Readable.from([Buffer.from('saved')]) });
    prisma.aiWorkspace.upsert.mockImplementation(
      ({ create }: { create: { draftKey: string; baseKey: string } }) => ({
        ...held,
        ...create,
        revision: 1,
      }),
    );
    const read = await service.read(PROJECT);
    expect(await text(read.file)).toBe('saved');
    expect(read.revision).toBe(1);
    const { create } = (
      prisma.aiWorkspace.upsert.mock.calls[0] as [{ create: Record<string, unknown> }]
    )[0];
    // The row says where the blobs are, and holds none of the game.
    expect(Object.keys(create).sort()).toEqual(['baseKey', 'draftKey', 'projectId']);
    expect(bucket.get(create['draftKey'] as string)?.toString()).toBe('saved');
  });

  it('writes a new draft beside the old, then lets the old go', async () => {
    await expect(
      service.write(PROJECT, { revision: 3, draft: blob('mine') }),
    ).resolves.toMatchObject({ revision: 4 });
    const { draftKey, baseKey } = written();
    expect(baseKey).toBeUndefined();
    expect(draftKey).toMatch(new RegExp(`^ai/${PROJECT}/draft/`));
    expect(bucket.get(draftKey)?.toString()).toBe('mine');
    expect(bucket.has(DRAFT)).toBe(false);
    expect(bucket.has(BASE)).toBe(true);
  });

  it('refuses a write made against a revision since replaced, and leaves nothing behind', async () => {
    await expect(
      service.write(PROJECT, { revision: 2, draft: blob('late') }),
    ).rejects.toBeInstanceOf(ConflictException);
    // Lost the race after uploading: its own blobs go, the winner's stay.
    tx.aiWorkspace.updateManyAndReturn.mockResolvedValue([]);
    await expect(
      service.write(PROJECT, { revision: 3, draft: blob('raced') }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect([...bucket.keys()].sort()).toEqual([BASE, DRAFT].sort());
  });

  it('refuses an empty state', async () => {
    await expect(service.write(PROJECT, { revision: 3, draft: blob('') })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });

  it('hands a review its own document as the next base, and adds what the kept changes touched', async () => {
    await service.review(PROJECT, USER, {
      revision: 3,
      base: blob('reviewed'),
      draft: blob('pending'),
      categories: ['CODE', 'MAPS'],
    });
    expect(ai.authorize).toHaveBeenCalledWith(PROJECT, USER);
    const { draftKey, baseKey } = written();
    expect(bucket.get(baseKey ?? '')?.toString()).toBe('reviewed');
    expect(bucket.get(draftKey)?.toString()).toBe('pending');
    expect(tx.project.updateMany).toHaveBeenCalledTimes(2);
  });

  it('shows the editor nothing before the assistant wrote anything, and makes nothing', async () => {
    prisma.aiWorkspace.findUnique.mockResolvedValue(null);
    await expect(service.forEditor(PROJECT, USER)).resolves.toEqual({
      revision: 0,
      updatedAt: null,
    });
    await expect(service.partForEditor(PROJECT, USER, 'draft')).resolves.toBeNull();
    expect(prisma.aiWorkspace.upsert).not.toHaveBeenCalled();
  });

  it('hands the editor each part as it is kept', async () => {
    const draft = await service.partForEditor(PROJECT, USER, 'draft');
    const base = await service.partForEditor(PROJECT, USER, 'base');
    expect([await text(draft!), await text(base!)]).toEqual(['draft', 'base']);
  });
});
