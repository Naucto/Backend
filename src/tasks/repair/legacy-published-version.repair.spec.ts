import { Test, TestingModule } from '@nestjs/testing';
import { Readable } from 'stream';

import { uuidOf } from '../../../test/uuid';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../../routes/s3/s3.service';
import { LegacyPublishedVersionRepair } from './legacy-published-version.repair';

describe('LegacyPublishedVersionRepair', () => {
  let repair: LegacyPublishedVersionRepair;

  const prismaMock = { project: { findMany: jest.fn() } };
  const s3Mock = {
    getFileMetadataOrNull: jest.fn(),
    listObjects: jest.fn(),
    downloadFile: jest.fn(),
    uploadFile: jest.fn(),
    deleteFile: jest.fn(),
  };

  /** A bucket holding these keys, each with its ETag, that the repair's writes change. */
  const bucket = (objects: Record<string, string>): Map<string, string> => {
    const stored = new Map(Object.entries(objects));
    s3Mock.getFileMetadataOrNull.mockImplementation((key: string) =>
      Promise.resolve(stored.has(key) ? { ETag: stored.get(key) } : null),
    );
    s3Mock.listObjects.mockImplementation(({ prefix }: { prefix: string }) =>
      Promise.resolve(
        [...stored.keys()].filter((Key) => Key.startsWith(prefix)).map((Key) => ({ Key })),
      ),
    );
    s3Mock.downloadFile.mockImplementation(({ key }: { key: string }) =>
      Promise.resolve({ body: Readable.from([]), etag: stored.get(key) }),
    );
    s3Mock.uploadFile.mockImplementation(
      ({ file, keyName }: { file: { etag: string }; keyName: string }) => {
        stored.set(keyName, file.etag);
        return Promise.resolve(undefined);
      },
    );
    s3Mock.deleteFile.mockImplementation(({ key }: { key: string }) => {
      stored.delete(key);
      return Promise.resolve(undefined);
    });
    return stored;
  };
  const checkpoint = (name: string): string => `checkpoint/${uuidOf(1)}/${name}`;

  beforeEach(async () => {
    jest.resetAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LegacyPublishedVersionRepair,
        { provide: PrismaService, useValue: prismaMock },
        { provide: S3Service, useValue: s3Mock },
      ],
    }).compile();

    repair = module.get(LegacyPublishedVersionRepair);
    prismaMock.project.findMany.mockResolvedValue([{ id: uuidOf(1) }, { id: uuidOf(2) }]);
  });

  it('renames the legacy version release 1, and leaves a game without one alone', async () => {
    const stored = bucket({ [checkpoint('published')]: 'a', [checkpoint('alpha')]: 'b' });

    await expect(repair.run()).resolves.toEqual([uuidOf(1)]);

    expect(Object.fromEntries(stored)).toEqual({
      [checkpoint('release 1')]: 'a',
      [checkpoint('alpha')]: 'b',
    });
    expect(s3Mock.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: 'application/octet-stream' }),
    );
  });

  it('names it release 0 when the game was released again since the deploy', async () => {
    const stored = bucket({ [checkpoint('published')]: 'a', [checkpoint('release 1')]: 'b' });

    await repair.run();

    expect(Object.fromEntries(stored)).toEqual({
      [checkpoint('release 0')]: 'a',
      [checkpoint('release 1')]: 'b',
    });
  });

  it('only removes the legacy version when a stopped run already copied it', async () => {
    const stored = bucket({ [checkpoint('published')]: 'a', [checkpoint('release 1')]: 'a' });

    await repair.run();

    expect(s3Mock.uploadFile).not.toHaveBeenCalled();
    expect(Object.fromEntries(stored)).toEqual({ [checkpoint('release 1')]: 'a' });
  });

  it('finds nothing to do on a second run', async () => {
    bucket({ [checkpoint('published')]: 'a' });
    await repair.run();
    jest.clearAllMocks();

    await expect(repair.run()).resolves.toEqual([]);

    expect(s3Mock.uploadFile).not.toHaveBeenCalled();
    expect(s3Mock.deleteFile).not.toHaveBeenCalled();
  });
});
