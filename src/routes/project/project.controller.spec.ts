import {
  ExecutionContext,
  HttpStatus,
  INestApplication,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { Response } from 'express';
import { Readable, Writable } from 'stream';
import request from 'supertest';

import { withEnv } from '../../../test/env';
import { pngOf } from '../../../test/image-headers';
import { uuidOf } from '../../../test/uuid';
import { ACCESS_KEY } from '../../auth/access/access.decorators';
import { AccessGuard } from '../../auth/access/access.guard';
import { RecentAuthentication } from '../../auth/access/recent-authentication';
import { ACCOUNT_SUSPENDED } from '../../auth/access/suspension';
import { RequestWithOptionalUser } from '../../auth/auth.types';
import { ProjectCollaboratorGuard, ProjectCreatorGuard } from '../../auth/guards/project.guard';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { BlocksService } from '../../visibility/blocks.service';
import { VisibilityService } from '../../visibility/visibility.service';
import { AnalyticsFactService } from '../analytics/analytics-fact.service';
import { EdgeService } from '../s3/edge.service';
import { S3DownloadException, S3ObjectNotFoundException } from '../s3/s3.error';
import { S3Service } from '../s3/s3.service';
import { UserService } from '../user/user.service';
import { PROJECT_BLOB_MAX_BYTES } from './content-size';
import { DISK_FINISHES, DISK_GRAD_DIRS } from './dto/disk-style-limits';
import { PROJECT_CLIP_MAX_BYTES, PROJECT_IMPORT_FIELD_MAX_BYTES } from './dto/project-field-limits';
import { HubController } from './hub.controller';
import type { ReleaseWindow } from './hub.service';
import { HubService } from './hub.service';
import { ProjectController } from './project.controller';
import { ProjectModule } from './project.module';
import { ProjectService } from './project.service';
import { ProjectContentController } from './project-content.controller';
import { ProjectContentService } from './project-content.service';
import { projectIdOf } from './project-id.decorator';
import { ShareService } from './share.service';

// The signature detector is an ES module this Jest setup cannot load, and the upload validator
// refuses every file without it. This one knows the two containers a clip may come in.
jest.mock('load-esm', () => ({
  loadEsm: async (): Promise<unknown> => ({
    fileTypeFromBuffer: async (buffer: Buffer): Promise<{ mime: string } | undefined> => {
      if (buffer.subarray(0, 4).toString('hex') === '1a45dfa3') {
        return { mime: 'video/webm' };
      }
      return buffer.subarray(4, 8).toString('latin1') === 'ftyp'
        ? { mime: 'video/mp4' }
        : undefined;
    },
  }),
}));

const SIGNED_IN_USER = uuidOf(7);
const ANYONE = { user: null } as RequestWithOptionalUser;
const OWN_PROJECT = uuidOf(12);

const WEBM = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('webm clip')]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.from('mp4 clip')]);

/** The controllers in the order the module registers them, which is the order Express tries them. */
const CONTROLLERS = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ProjectModule) as Array<
  typeof HubController | typeof ProjectContentController | typeof ProjectController
>;

describe('project controllers', () => {
  let module: TestingModule;
  let projectController: ProjectController;
  let contentController: ProjectContentController;
  let hubController: HubController;
  let projectService: ProjectService;
  let contentService: ProjectContentService;
  let hubService: HubService;

  const prisma = {
    project: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    user: {},
    workSession: {},
    $connect: jest.fn(),
    $disconnect: jest.fn(),
  };
  const s3 = {
    uploadFile: jest.fn(),
    downloadFile: jest.fn(),
    setObjectPublicRead: jest.fn(),
    getFileMetadataOrNull: jest.fn(),
  };
  const edge = {
    getCDNUrl: jest.fn((key: string) => `https://cdn.test/${key}`),
  };

  const stored = (): { body: Readable; contentType: string; contentLength: number } => ({
    body: Readable.from(['blob']),
    contentType: 'application/octet-stream',
    contentLength: 4,
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    withEnv({
      JWT_SECRET: 'jwt-secret',
      S3_MAX_VERSIONS: '10',
      S3_AUTO_HISTORY_DELAY: '10',
    });
    edge.getCDNUrl.mockImplementation((key: string) => `https://cdn.test/${key}`);
    // The signed-in user collaborates on, and created, one project only.
    prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === OWN_PROJECT
        ? {
            id: OWN_PROJECT,
            collaborators: [{ id: SIGNED_IN_USER }],
            creator: { id: SIGNED_IN_USER },
          }
        : { id: where.id, collaborators: [], creator: { id: uuidOf(8) } },
    );

    // A project of theirs, any project by its id alone, and none on the hub or withheld.
    prisma.project.count.mockImplementation(
      async ({ where }: { where: Prisma.ProjectWhereInput }) =>
        (where.collaborators ? where.id === OWN_PROJECT : Object.keys(where).length === 1) ? 1 : 0,
    );

    module = await Test.createTestingModule({
      controllers: CONTROLLERS,
      providers: [
        ProjectService,
        ProjectContentService,
        HubService,
        ShareService,
        VisibilityService,
        BlocksService,
        { provide: PrismaService, useValue: prisma },
        { provide: S3Service, useValue: s3 },
        { provide: EdgeService, useValue: edge },
        { provide: AnalyticsFactService, useValue: { record: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: APP_GUARD,
          useValue: {
            canActivate: (context: ExecutionContext): boolean => {
              context.switchToHttp().getRequest().user = { id: SIGNED_IN_USER };
              return true;
            },
          },
        },
      ],
    }).compile();

    projectController = module.get<ProjectController>(ProjectController);
    contentController = module.get<ProjectContentController>(ProjectContentController);
    hubController = module.get<HubController>(HubController);
    projectService = module.get<ProjectService>(ProjectService);
    contentService = module.get<ProjectContentService>(ProjectContentService);
    hubService = module.get<HubService>(HubService);
  });

  describe('authorization', () => {
    const guardsOf = (method: string): unknown[] => {
      const owner = CONTROLLERS.find((controller) => method in controller.prototype);
      const handler = (owner?.prototype as Record<string, object> | undefined)?.[method];
      return (handler ? (Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) : []) as unknown[];
    };

    it.each([
      'findOne',
      'getSize',
      'update',
      'setDisk',
      'uploadClip',
      'removeClip',
      'saveProjectContent',
      'uploadProjectImage',
      'getProjectImage',
      'fetchProjectContent',
      'saveCheckpoint',
      'deleteCheckpoint',
      'publish',
      'unpublish',
      'updateRelease',
      'getVersions',
      'getCheckpoints',
      'deleteVersion',
      'getVersion',
      'getCheckpoint',
    ] as const)('%s is open to every collaborator, not the creator alone', (method) => {
      expect(guardsOf(method)).toContain(ProjectCollaboratorGuard);
      expect(guardsOf(method)).not.toContain(ProjectCreatorGuard);
    });

    it.each(['addCollaborator', 'removeCollaborator', 'remove'] as const)(
      "%s is the creator's alone",
      (method) => {
        expect(guardsOf(method)).toContain(ProjectCreatorGuard);
      },
    );

    it('reads every :id as the URL spells it, so a handler and its guard agree on the project', () => {
      const handlers = CONTROLLERS.flatMap((controller) => {
        const prototype = controller.prototype as unknown as Record<string, object>;
        return Object.getOwnPropertyNames(prototype)
          .filter((name) =>
            String(Reflect.getMetadata(PATH_METADATA, prototype[name]!) ?? '').includes(':id'),
          )
          .map((name) => ({ controller, name }));
      });
      expect(handlers.length).toBeGreaterThan(0);

      const lenient = handlers
        .filter(({ controller, name }) => {
          const args = Object.values(
            Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) as Record<
              string,
              { factory?: unknown }
            >,
          );
          return !args.some((arg) => arg.factory === projectIdOf);
        })
        .map(({ controller, name }) => `${controller.name}.${name}`);

      expect(lenient).toEqual([]);
    });

    it('reads an id in the lower case the database answers ids in', () => {
      const context = {
        switchToHttp: () => ({
          getRequest: () => ({ params: { id: 'ABCDEF01-2345-4678-9ABC-DEF012345678' } }),
        }),
      } as unknown as ExecutionContext;

      expect(projectIdOf(undefined, context)).toBe('abcdef01-2345-4678-9abc-def012345678');
    });
  });

  describe('catalogue filters', () => {
    it('should ignore a release window it does not know', async () => {
      const fetchPage = jest
        .spyOn(hubService, 'fetchPublishedGamesPaginated')
        .mockResolvedValue({ projects: [], total: 0, page: 1, limit: 24 });
      const count = jest.spyOn(hubService, 'countPublishedGames').mockResolvedValue(0);
      const unknown = '1y' as ReleaseWindow;

      await hubController.getPaginatedReleases(
        ANYONE,
        undefined,
        undefined,
        undefined,
        undefined,
        unknown,
      );
      await hubController.countReleasedProjects(ANYONE, undefined, undefined, unknown);

      expect(fetchPage.mock.calls[0]![3]).toEqual({});
      expect(count).toHaveBeenCalledWith(null, {});
    });

    it('should list and count for the person whose token came with the request', async () => {
      const fetchPage = jest
        .spyOn(hubService, 'fetchPublishedGamesPaginated')
        .mockResolvedValue({ projects: [], total: 0, page: 1, limit: 24 });
      const count = jest.spyOn(hubService, 'countPublishedGames').mockResolvedValue(0);
      const signedIn = { user: { id: SIGNED_IN_USER } } as RequestWithOptionalUser;

      await hubController.getPaginatedReleases(signedIn);
      await hubController.countReleasedProjects(signedIn);

      expect(fetchPage.mock.calls[0]![0]).toBe(SIGNED_IN_USER);
      expect(count).toHaveBeenCalledWith(SIGNED_IN_USER, {});
    });

    it('should keep a release window it knows', async () => {
      const count = jest.spyOn(hubService, 'countPublishedGames').mockResolvedValue(0);

      await hubController.countReleasedProjects(ANYONE, undefined, undefined, '30d');

      expect(count).toHaveBeenCalledWith(null, { releaseWindow: '30d' });
    });

    it('should fall back to the default page and limit when they are not numbers', async () => {
      const findAll = jest
        .spyOn(projectService, 'findAll')
        .mockResolvedValue({ projects: [], total: 0, page: 1, limit: 24 });

      await projectController.findAll(
        { user: { id: SIGNED_IN_USER } } as Parameters<ProjectController['findAll']>[0],
        'abc',
        'many',
      );

      expect(findAll).toHaveBeenCalledWith(SIGNED_IN_USER, undefined, undefined);
    });
  });

  describe('getReleaseTags', () => {
    it('should keep a suggestion list to a handful however many are asked for', async () => {
      const fetchTags = jest.spyOn(hubService, 'fetchPublishedTags').mockResolvedValue([]);

      await hubController.getReleaseTags(ANYONE, 'sn', '500');

      expect(fetchTags).toHaveBeenCalledWith(null, 'sn', 12);
    });

    it('should keep to a handful when the limit is not a number', async () => {
      const fetchTags = jest.spyOn(hubService, 'fetchPublishedTags').mockResolvedValue([]);

      await hubController.getReleaseTags(ANYONE, 'sn', 'abc');

      expect(fetchTags).toHaveBeenCalledWith(null, 'sn', 12);
    });

    it('should ask for every tag when nothing was typed', async () => {
      const fetchTags = jest
        .spyOn(hubService, 'fetchPublishedTags')
        .mockResolvedValue([{ tag: 'snake', count: 4 }]);

      const result = await hubController.getReleaseTags(ANYONE);

      expect(fetchTags).toHaveBeenCalledWith(null, '', 12);
      expect(result).toEqual({ tags: [{ tag: 'snake', count: 4 }] });
    });
  });

  describe('uploadProjectImage', () => {
    it("sends nothing of the file's own name to the store", async () => {
      const file = {
        originalname: 'écran.png',
        mimetype: 'image/png',
        buffer: pngOf(450, 360),
      } as Express.Multer.File;

      await projectController.uploadProjectImage(OWN_PROJECT, file, {
        user: { id: SIGNED_IN_USER },
      } as Parameters<ProjectController['uploadProjectImage']>[2]);

      const { metadata } = s3.uploadFile.mock.calls[0]![0] as {
        metadata: Record<string, string>;
      };
      expect(Object.values(metadata)).not.toContain('écran.png');
    });
  });

  describe('getPublishedProjectImage', () => {
    it('does not hand out the cover of a project the hub does not carry', async () => {
      prisma.project.findFirst.mockResolvedValue(null);

      await expect(hubController.getPublishedProjectImage(OWN_PROJECT)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(s3.getFileMetadataOrNull).not.toHaveBeenCalled();
    });
  });

  describe('downloads', () => {
    it('closes the connection when the stored stream fails mid-download', async () => {
      const body = new Readable({
        read(): void {
          this.push('partial');
          this.destroy(new Error('ECONNRESET mid-stream'));
        },
      });
      jest.spyOn(contentService, 'fetchLastVersion').mockResolvedValue({ ...stored(), body });
      const res = Object.assign(
        new Writable({
          write(_chunk, _encoding, done): void {
            done();
          },
        }),
        { set: jest.fn() },
      );

      await contentController.fetchProjectContent(OWN_PROJECT, res as unknown as Response);
      await new Promise((resolve) => setImmediate(resolve));

      expect(res.destroyed).toBe(true);
    });
  });

  describe('over HTTP', () => {
    let app: INestApplication;
    const http = (): ReturnType<typeof request> => request(app.getHttpServer());

    beforeEach(async () => {
      app = module.createNestApplication({ logger: false });
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    // A segment that starts as the id of the user's own project names no project at all.
    it.each([
      ['get', `/projects/${OWN_PROJECT}.34e2`, 'open'],
      ['put', `/projects/${OWN_PROJECT}.34e2`, 'update'],
      ['delete', `/projects/${OWN_PROJECT}.34e2`, 'remove'],
      ['patch', `/projects/${OWN_PROJECT}.34e2/add-collaborator`, 'addCollaborator'],
      ['delete', `/projects/${OWN_PROJECT}.34e2/remove-collaborator`, 'removeCollaborator'],
      ['post', `/projects/${OWN_PROJECT}.34e2/image`, 'uploadImage'],
      ['patch', `/projects/${OWN_PROJECT}.34e2/disk`, 'setDisk'],
      ['post', `/projects/${OWN_PROJECT}.34e2/clip`, 'uploadClip'],
      ['delete', `/projects/${OWN_PROJECT}.34e2/clip`, 'removeClip'],
    ] as const)(
      '%s %s never reaches a project other than the one the guard checked',
      async (verb, path, method) => {
        const reached = jest.spyOn(projectService, method).mockResolvedValue(undefined as never);
        const pending = http()[verb](path);
        if (method === 'uploadImage' || method === 'uploadClip') {
          pending.attach('file', Buffer.from('blob'), 'game.bin');
        } else if (verb !== 'get') {
          pending.send({ name: 'Renamed', shortDesc: '', userId: uuidOf(3) });
        }

        const response = await pending;

        expect(reached).not.toHaveBeenCalled();
        expect([HttpStatus.BAD_REQUEST, HttpStatus.FORBIDDEN]).toContain(response.status);
      },
    );

    it.each([
      ['get', `/projects/${OWN_PROJECT}.34e2/size`, 'getContentSize'],
      ['patch', `/projects/${OWN_PROJECT}.34e2/content`, 'save'],
      ['get', `/projects/${OWN_PROJECT}.34e2/content`, 'fetchLastVersion'],
      ['post', `/projects/${OWN_PROJECT}.34e2/publish`, 'publish'],
      ['post', `/projects/${OWN_PROJECT}.34e2/unpublish`, 'unpublish'],
      ['post', `/projects/${OWN_PROJECT}.34e2/update-release`, 'updateRelease'],
      ['get', `/projects/${OWN_PROJECT}.34e2/versions`, 'listVersions'],
      ['get', `/projects/${OWN_PROJECT}.34e2/checkpoints`, 'listCheckpoints'],
      ['delete', `/projects/${OWN_PROJECT}.34e2/versions/1`, 'deleteVersion'],
      ['get', `/projects/${OWN_PROJECT}.34e2/versions/1`, 'fetchSavedVersion'],
      ['delete', `/projects/${OWN_PROJECT}.34e2/checkpoints/x`, 'removeCheckpoint'],
      ['get', `/projects/${OWN_PROJECT}.34e2/checkpoints/x`, 'fetchCheckpoint'],
      ['post', `/projects/${OWN_PROJECT}.34e2/checkpoints/x`, 'save'],
    ] as const)(
      '%s %s never reaches a project other than the one the guard checked',
      async (verb, path, method) => {
        const reached = jest.spyOn(contentService, method).mockResolvedValue(undefined as never);
        const pending = http()[verb](path);
        if (method === 'save') {
          pending.attach('file', Buffer.from('blob'), 'game.bin');
        } else if (verb !== 'get') {
          pending.send({ name: 'Renamed', shortDesc: '', userId: uuidOf(3) });
        }

        const response = await pending;

        expect(reached).not.toHaveBeenCalled();
        expect([HttpStatus.BAD_REQUEST, HttpStatus.FORBIDDEN]).toContain(response.status);
      },
    );

    it.each([
      ['get', '/projects/releases/abc'],
      ['get', '/projects/releases/abc/content'],
      ['get', '/projects/releases/abc/content-url'],
      ['post', '/projects/releases/abc/like'],
      ['delete', '/projects/releases/abc/like'],
      ['get', '/projects/releases/abc/like-status'],
      ['get', '/projects/releases/12'],
    ] as const)('%s %s refuses an id that is not one', async (verb, path) => {
      await http()[verb](path).expect(HttpStatus.BAD_REQUEST);
    });

    it('refuses an update from someone who is not on the project', async () => {
      const update = jest.spyOn(projectService, 'update');

      await http()
        .put(`/projects/${uuidOf(99)}`)
        .send({ name: 'Taken over', shortDesc: '' })
        .expect(HttpStatus.FORBIDDEN);

      expect(update).not.toHaveBeenCalled();
    });

    describe('PATCH /projects/:id/disk', () => {
      let setDisk: jest.SpyInstance;

      beforeEach(() => {
        setDisk = jest
          .spyOn(projectService, 'setDisk')
          .mockImplementation(async (_id, disk) => disk);
      });

      it('sets the disk of a project the caller is on, and answers it', async () => {
        const disk = { color: '#ff8426', finish: 'gradient', color2: '#ffd100', gradDir: 'r' };

        const response = await http()
          .patch(`/projects/${OWN_PROJECT}/disk`)
          .send({ disk })
          .expect(200);

        expect(setDisk).toHaveBeenCalledWith(OWN_PROJECT, disk);
        expect(response.body).toEqual({ disk });
      });

      it('takes any colour, whatever palette the game draws with', async () => {
        const disk = { color: '#123456', finish: 'stripes', color2: '#ABCDEF' };

        await http().patch(`/projects/${OWN_PROJECT}/disk`).send({ disk }).expect(200);

        expect(setDisk).toHaveBeenCalledWith(OWN_PROJECT, disk);
      });

      it('clears it with null', async () => {
        const response = await http()
          .patch(`/projects/${OWN_PROJECT}/disk`)
          .send({ disk: null })
          .expect(200);

        expect(setDisk).toHaveBeenCalledWith(OWN_PROJECT, null);
        expect(response.body).toEqual({ disk: null });
      });

      it.each([
        ['no disk at all', {}],
        ['a colour by its name', { disk: { color: 'red', finish: 'solid' } }],
        ['a colour of three digits', { disk: { color: '#f80', finish: 'solid' } }],
        ['a colour with an alpha', { disk: { color: '#ff8426cc', finish: 'solid' } }],
        ['a colour without its hash', { disk: { color: 'ff8426', finish: 'solid' } }],
        ['a colour that is not hexadecimal', { disk: { color: '#gg8426', finish: 'solid' } }],
        ['a finish it does not know', { disk: { color: '#ff8426', finish: 'glitter' } }],
        ['no finish', { disk: { color: '#ff8426' } }],
        ['no colour', { disk: { finish: 'gold' } }],
        [
          'a second colour that is not `#rrggbb`',
          { disk: { color: '#ff8426', finish: 'stripes', color2: 'black' } },
        ],
        [
          'a direction it does not know',
          { disk: { color: '#ff8426', finish: 'gradient', gradDir: 'up' } },
        ],
        ['a field a disk does not have', { disk: { color: '#ff8426', finish: 'solid', glow: 1 } }],
        ['a list', { disk: [{ color: '#ff8426', finish: 'solid' }] }],
        ['the columns themselves', { diskColor: '#ff8426', diskFinish: 'solid' }],
      ])('refuses %s', async (_case, body) => {
        await http()
          .patch(`/projects/${OWN_PROJECT}/disk`)
          .send(body)
          .expect(HttpStatus.BAD_REQUEST);

        expect(setDisk).not.toHaveBeenCalled();
      });

      it('refuses someone who is not on the project', async () => {
        await http()
          .patch(`/projects/${uuidOf(99)}/disk`)
          .send({ disk: { color: '#ff8426', finish: 'solid' } })
          .expect(HttpStatus.FORBIDDEN);

        expect(setDisk).not.toHaveBeenCalled();
      });

      it('takes every finish and every direction the disk draws', async () => {
        for (const finish of DISK_FINISHES) {
          for (const gradDir of DISK_GRAD_DIRS) {
            await http()
              .patch(`/projects/${OWN_PROJECT}/disk`)
              .send({ disk: { color: '#16171a', finish, gradDir } })
              .expect(HttpStatus.OK);
          }
        }
      });
    });

    describe('the clip of a project', () => {
      let uploadClip: jest.SpyInstance;
      let removeClip: jest.SpyInstance;

      const upload = (project: string, file: Buffer, contentType: string): request.Test =>
        http().post(`/projects/${project}/clip`).attach('file', file, {
          filename: 'clip',
          contentType,
        });

      beforeEach(() => {
        uploadClip = jest
          .spyOn(projectService, 'uploadClip')
          .mockResolvedValue(`https://cdn.test/projects/${OWN_PROJECT}/clip?v=1`);
        removeClip = jest.spyOn(projectService, 'removeClip').mockResolvedValue(undefined);
      });

      it.each([
        ['WebM', WEBM, 'video/webm'],
        ['MP4', MP4, 'video/mp4'],
      ])(
        'stores a %s clip for a collaborator and answers its address',
        async (_name, file, type) => {
          const response = await upload(OWN_PROJECT, file, type).expect(HttpStatus.CREATED);

          expect(response.body).toEqual({
            clipUrl: `https://cdn.test/projects/${OWN_PROJECT}/clip?v=1`,
          });
          expect(uploadClip).toHaveBeenCalledWith(
            OWN_PROJECT,
            expect.objectContaining({ mimetype: type, buffer: file }),
            SIGNED_IN_USER,
          );
        },
      );

      it.each([
        ['a video declared as an image', WEBM, 'image/png'],
        ['a video declared as a container it does not take', WEBM, 'video/quicktime'],
        ['a page declared as a video', Buffer.from('<script>alert(1)</script>'), 'video/webm'],
        ['an image declared as a video', Buffer.from('\x89PNG\r\n', 'latin1'), 'video/mp4'],
        ['nothing but a declared type', Buffer.alloc(0), 'video/webm'],
      ])('refuses %s with 422', async (_case, file, type) => {
        await upload(OWN_PROJECT, file, type).expect(HttpStatus.UNPROCESSABLE_ENTITY);

        expect(uploadClip).not.toHaveBeenCalled();
      });

      it('refuses a clip over 4 MiB with 413, and takes one just under', async () => {
        const most = Buffer.concat([WEBM, Buffer.alloc(PROJECT_CLIP_MAX_BYTES - WEBM.length - 1)]);

        await upload(OWN_PROJECT, Buffer.concat([most, Buffer.alloc(2)]), 'video/webm').expect(
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
        expect(uploadClip).not.toHaveBeenCalled();

        await upload(OWN_PROJECT, most, 'video/webm').expect(HttpStatus.CREATED);
      });

      it('refuses a request without a file', async () => {
        await http().post(`/projects/${OWN_PROJECT}/clip`).expect(HttpStatus.UNPROCESSABLE_ENTITY);

        expect(uploadClip).not.toHaveBeenCalled();
      });

      it('removes the clip for a collaborator', async () => {
        await http().delete(`/projects/${OWN_PROJECT}/clip`).expect(HttpStatus.NO_CONTENT);

        expect(removeClip).toHaveBeenCalledWith(OWN_PROJECT);
      });

      it('refuses someone who is not on the project, to store as to remove', async () => {
        await upload(uuidOf(99), WEBM, 'video/webm').expect(HttpStatus.FORBIDDEN);
        await http()
          .delete(`/projects/${uuidOf(99)}/clip`)
          .expect(HttpStatus.FORBIDDEN);

        expect(uploadClip).not.toHaveBeenCalled();
        expect(removeClip).not.toHaveBeenCalled();
      });
    });

    it('refuses a palette, which a project no longer keeps', async () => {
      const update = jest.spyOn(projectService, 'update').mockResolvedValue({} as never);

      await http()
        .put(`/projects/${OWN_PROJECT}`)
        .send({ name: 'Renamed', shortDesc: '', palette: ['#16171a'] })
        .expect(HttpStatus.BAD_REQUEST);

      expect(update).not.toHaveBeenCalled();
    });

    it('does not let the whole-project update set the disk', async () => {
      const update = jest.spyOn(projectService, 'update');

      await http()
        .put(`/projects/${OWN_PROJECT}`)
        .send({ name: 'Renamed', shortDesc: '', diskColor: '#ff8426' })
        .expect(HttpStatus.BAD_REQUEST);

      expect(update).not.toHaveBeenCalled();
    });

    const downloads = [
      [`/projects/releases/${OWN_PROJECT}/content`, 'fetchReleaseContent'],
      [`/projects/${OWN_PROJECT}/content`, 'fetchLastVersion'],
      [`/projects/${OWN_PROJECT}/versions/1`, 'fetchSavedVersion'],
      [`/projects/${OWN_PROJECT}/checkpoints/x`, 'fetchCheckpoint'],
    ] as const;

    it.each(downloads)('GET %s streams what the store holds', async (path, method) => {
      jest.spyOn(contentService, method).mockResolvedValue(stored());

      const response = await http().get(path).expect(HttpStatus.OK);

      expect(response.body.toString()).toBe('blob');
    });

    it.each(downloads)(
      'GET %s serves a game kept as text/html as bytes nobody sniffs into a page',
      async (path, method) => {
        jest
          .spyOn(contentService, method)
          .mockResolvedValue({ ...stored(), contentType: 'text/html' });

        const response = await http().get(path).expect(HttpStatus.OK);

        expect(response.headers['content-type']).toBe('application/octet-stream');
        expect(response.headers['x-content-type-options']).toBe('nosniff');
      },
    );

    it.each(downloads)(
      'GET %s answers 404 for an object the store does not hold',
      async (path, method) => {
        jest
          .spyOn(contentService, method)
          .mockRejectedValue(new S3ObjectNotFoundException('bucket', 'key'));

        await http().get(path).expect(HttpStatus.NOT_FOUND);
      },
    );

    it.each(downloads)(
      'GET %s does not pass a storage failure off as a missing file',
      async (path, method) => {
        jest
          .spyOn(contentService, method)
          .mockRejectedValue(new S3DownloadException('bucket', 'key', new Error('timeout')));

        await http().get(path).expect(HttpStatus.INTERNAL_SERVER_ERROR);
      },
    );

    it('downloads a checkpoint whose name is not plain ASCII', async () => {
      jest.spyOn(contentService, 'fetchCheckpoint').mockResolvedValue(stored());

      const response = await http()
        .get(`/projects/${OWN_PROJECT}/checkpoints/${encodeURIComponent('v1 – final')}`)
        .expect(HttpStatus.OK);

      expect(response.headers['content-disposition']).toContain(
        "filename*=UTF-8''v1%20%E2%80%93%20final",
      );
      expect(response.headers['content-type']).toBe('application/octet-stream');
      expect(response.headers).not.toHaveProperty('etag');
    });

    it('answers 400, not 500, for a checkpoint name the store would not accept', async () => {
      await http()
        .get(`/projects/${OWN_PROJECT}/checkpoints/${encodeURIComponent('a/b')}`)
        .expect(HttpStatus.BAD_REQUEST);
    });

    it.each([
      ['patch', `/projects/${OWN_PROJECT}/content`, PROJECT_BLOB_MAX_BYTES],
      ['post', `/projects/${OWN_PROJECT}/checkpoints/x`, PROJECT_BLOB_MAX_BYTES],
      ['post', `/projects/${OWN_PROJECT}/image`, 5 * 1024 * 1024],
    ] as const)('%s %s stops reading an upload past its size limit', async (verb, path, limit) => {
      const save = jest.spyOn(contentService, 'save');

      await http()
        [verb](path)
        .attach('file', Buffer.alloc(limit + 1), {
          filename: 'a.png',
          contentType: 'image/png',
        })
        .expect(HttpStatus.PAYLOAD_TOO_LARGE);

      expect(save).not.toHaveBeenCalled();
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('answers the status it documents when a checkpoint is deleted', async () => {
      jest.spyOn(contentService, 'removeCheckpoint').mockResolvedValue();

      const response = await http()
        .delete(`/projects/${OWN_PROJECT}/checkpoints/x`)
        .expect(HttpStatus.OK);

      expect(response.body).toEqual({
        message: 'Checkpoint deleted successfully',
        id: OWN_PROJECT,
      });
    });

    it.each([
      ['/projects/releases/paginated', 'fetchPublishedGamesPaginated'],
      ['/projects/releases/tags', 'fetchPublishedTags'],
      ['/projects/releases/count', 'countPublishedGames'],
    ] as const)('GET %s answers from its own route, not from an :id one', async (path, method) => {
      const findOne = jest.spyOn(projectService, 'findOne');
      const fetchRelease = jest.spyOn(hubService, 'fetchRelease');
      const reached = jest.spyOn(hubService, method).mockResolvedValue(undefined as never);

      await http().get(path).expect(HttpStatus.OK);

      expect(reached).toHaveBeenCalledTimes(1);
      expect(findOne).not.toHaveBeenCalled();
      expect(fetchRelease).not.toHaveBeenCalled();
    });

    it('GET /projects/limits answers from its own route, not from the :id one', async () => {
      const findOne = jest.spyOn(projectService, 'findOne');
      const getLimits = jest.spyOn(contentService, 'getLimits');

      await http().get('/projects/limits').expect(HttpStatus.OK);

      expect(getLimits).toHaveBeenCalledTimes(1);
      expect(findOne).not.toHaveBeenCalled();
    });

    describe('GET /projects/legacy/:number', () => {
      it('answers the id of the project the number once named, to anyone', async () => {
        const findOne = jest.spyOn(projectService, 'findOne');
        prisma.project.findUnique.mockResolvedValue({ id: OWN_PROJECT });

        const response = await http().get('/projects/legacy/12').expect(HttpStatus.OK);

        expect(response.body).toEqual({ id: OWN_PROJECT });
        expect(prisma.project.findUnique).toHaveBeenCalledWith({
          where: { legacyId: 12 },
          select: { id: true },
        });
        expect(findOne).not.toHaveBeenCalled();
      });

      it('answers 404 for a number no project was known by', async () => {
        prisma.project.findUnique.mockResolvedValue(null);

        await http().get('/projects/legacy/12').expect(HttpStatus.NOT_FOUND);
      });

      it('answers 400 for anything but a number', async () => {
        await http().get(`/projects/legacy/${OWN_PROJECT}`).expect(HttpStatus.BAD_REQUEST);

        expect(prisma.project.findUnique).not.toHaveBeenCalled();
      });

      it('asks for no account', () => {
        expect(
          Reflect.getMetadata(ACCESS_KEY, ProjectController.prototype.findLegacy as object),
        ).toEqual({ kind: 'public' });
      });
    });

    it('POST /projects/import answers from its own route, not from an :id one', async () => {
      const findOne = jest.spyOn(projectService, 'findOne');
      const imported = jest
        .spyOn(contentService, 'import')
        .mockResolvedValue({ id: uuidOf(60) } as never);

      await http()
        .post('/projects/import')
        .field('name', 'Snake')
        .attach('file', Buffer.from('blob'), 'snake.ncto')
        .expect(HttpStatus.CREATED);

      expect(imported).toHaveBeenCalledTimes(1);
      expect(findOne).not.toHaveBeenCalled();
    });

    it('GET /projects/count answers from its own route, not from the :id one', async () => {
      const findOne = jest.spyOn(projectService, 'findOne');
      const count = jest.spyOn(projectService, 'countUserProjects').mockResolvedValue(3);

      const response = await http().get('/projects/count').expect(HttpStatus.OK);

      expect(response.body).toEqual({ total: 3 });
      expect(count).toHaveBeenCalledWith(SIGNED_IN_USER, {});
      expect(findOne).not.toHaveBeenCalled();
    });
  });
});

describe('POST /projects/import', () => {
  const SECRET = 'import-spec-secret';
  const IMPORTER = uuidOf(7);
  const SUSPENDED = uuidOf(8);
  const DOCUMENT = Buffer.from([0x01, 0x02, 0x00, 0xff, 0x7f]);

  let app: INestApplication;
  const contentService = { import: jest.fn() };
  const userService = { findOne: jest.fn(), getUserRole: jest.fn() };
  const tokenFor = (userId: string): string =>
    `Bearer ${new JwtService({ secret: SECRET }).sign({ sub: userId, email: 'someone@example.com' })}`;
  const importAs = (userId: string): request.Test =>
    request(app.getHttpServer()).post('/projects/import').set('Authorization', tokenFor(userId));

  beforeEach(async () => {
    jest.clearAllMocks();
    withEnv({ JWT_SECRET: SECRET });
    contentService.import.mockResolvedValue({ id: uuidOf(60), name: 'Snake' });
    userService.findOne.mockImplementation(async (id: string) => ({
      id,
      password: 'hash',
      deletedAt: null,
      suspendedAt: id === SUSPENDED ? new Date('2026-01-01') : null,
      suspendedUntil: null,
    }));

    // The real access guard, so the refusals are the ones a caller meets.
    const module = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [ProjectContentController],
      providers: [
        JwtStrategy,
        { provide: UserService, useValue: userService },
        { provide: ProjectContentService, useValue: contentService },
        // The other routes of the controller check ownership; this one has no project yet.
        { provide: PrismaService, useValue: {} },
        RecentAuthentication,
        { provide: APP_GUARD, useClass: AccessGuard },
      ],
    }).compile();

    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('creates the draft from the file and the texts sent with it, and answers it', async () => {
    const response = await importAs(IMPORTER)
      .field('name', '  Snake  ')
      .field('shortDesc', 'Eat the apples')
      .field('longDesc', 'Arrow keys to turn.')
      .field('tags', 'Arcade')
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.CREATED);

    expect(response.body).toEqual({ id: uuidOf(60), name: 'Snake' });
    expect(contentService.import).toHaveBeenCalledWith(
      IMPORTER,
      {
        name: 'Snake',
        shortDesc: 'Eat the apples',
        longDesc: 'Arrow keys to turn.',
        tags: ['Arcade'],
      },
      expect.objectContaining({ buffer: DOCUMENT, size: DOCUMENT.length }),
    );
  });

  it('takes several tags as the field repeated', async () => {
    await importAs(IMPORTER)
      .field('name', 'Snake')
      .field('tags', 'Arcade')
      .field('tags', 'Classic, retro')
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.CREATED);

    expect(contentService.import).toHaveBeenCalledWith(
      IMPORTER,
      expect.objectContaining({ tags: ['Arcade', 'Classic, retro'] }),
      expect.anything(),
    );
  });

  it('takes a game with nothing but a name', async () => {
    await importAs(IMPORTER)
      .field('name', 'Snake')
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.CREATED);

    expect(contentService.import).toHaveBeenCalledWith(
      IMPORTER,
      { name: 'Snake', shortDesc: undefined, longDesc: undefined, tags: undefined },
      expect.anything(),
    );
  });

  it('takes texts longer than a project holds, which the service fits', async () => {
    await importAs(IMPORTER)
      .field('name', 'n'.repeat(200))
      .field('shortDesc', 's'.repeat(500))
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.CREATED);
  });

  it('refuses a text field over the size an import takes, before the service is asked', async () => {
    await importAs(IMPORTER)
      .field('name', 'Snake')
      .field('tags', 't'.repeat(PROJECT_IMPORT_FIELD_MAX_BYTES + 1))
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.BAD_REQUEST);

    expect(contentService.import).not.toHaveBeenCalled();
  });

  it('refuses a caller who is not signed in', async () => {
    await request(app.getHttpServer())
      .post('/projects/import')
      .field('name', 'Snake')
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.UNAUTHORIZED);

    expect(contentService.import).not.toHaveBeenCalled();
  });

  it('refuses a suspended account, and names the refusal', async () => {
    const response = await importAs(SUSPENDED)
      .field('name', 'Snake')
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.FORBIDDEN);

    expect(response.body).toMatchObject({ code: ACCOUNT_SUSPENDED });
    expect(contentService.import).not.toHaveBeenCalled();
  });

  it('refuses a file over the size of a game document with 413', async () => {
    await importAs(IMPORTER)
      .field('name', 'Snake')
      .attach('file', Buffer.alloc(PROJECT_BLOB_MAX_BYTES + 1), 'snake.ncto')
      .expect(HttpStatus.PAYLOAD_TOO_LARGE);

    expect(contentService.import).not.toHaveBeenCalled();
  });

  it('refuses a request without a file with 422', async () => {
    await importAs(IMPORTER).field('name', 'Snake').expect(HttpStatus.UNPROCESSABLE_ENTITY);

    expect(contentService.import).not.toHaveBeenCalled();
  });

  it.each([
    ['no name', {}],
    ['an empty name', { name: '' }],
    ['a name of spaces only', { name: '   ' }],
  ])('refuses %s with 400', async (_case, fields: Record<string, string>) => {
    let pending = importAs(IMPORTER);
    for (const [key, value] of Object.entries(fields)) {
      pending = pending.field(key, value);
    }

    await pending.attach('file', DOCUMENT, 'snake.ncto').expect(HttpStatus.BAD_REQUEST);

    expect(contentService.import).not.toHaveBeenCalled();
  });

  it.each(['name', 'shortDesc', 'longDesc'])(
    'refuses a %s sent twice, which is no longer a text',
    async (field) => {
      let pending = importAs(IMPORTER);
      if (field !== 'name') {
        pending = pending.field('name', 'Snake');
      }

      await pending
        .field(field, 'one')
        .field(field, 'two')
        .attach('file', DOCUMENT, 'snake.ncto')
        .expect(HttpStatus.BAD_REQUEST);

      expect(contentService.import).not.toHaveBeenCalled();
    },
  );

  it('refuses a field it does not know', async () => {
    await importAs(IMPORTER)
      .field('name', 'Snake')
      .field('status', 'COMPLETED')
      .attach('file', DOCUMENT, 'snake.ncto')
      .expect(HttpStatus.BAD_REQUEST);

    expect(contentService.import).not.toHaveBeenCalled();
  });
});
