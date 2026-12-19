import { Readable } from 'node:stream';

import { ExecutionContext, HttpStatus, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { uuidOf } from '../../../test/uuid';
import { ProjectCollaboratorGuard } from '../../auth/guards/project.guard';
import { ViolationValidationPipe } from '../../common/pipes/violation-validation.pipe';
import { AiMcpController, AiProjectController } from './ai.controller';
import { AiService } from './ai.service';
import { AiProvenanceService } from './ai-provenance.service';
import { AiWorkspaceService } from './ai-workspace.service';

const PROJECT = uuidOf(5);
const USER = uuidOf(1);
const GRANT = { id: uuidOf(9), expiresAt: new Date('2026-12-06T00:00:00.000Z') };

describe('the AI workspace over HTTP', () => {
  let app: INestApplication;
  const workspace = {
    forEditor: jest.fn(),
    partForEditor: jest.fn(),
    review: jest.fn(),
    read: jest.fn(),
    write: jest.fn(),
  };
  const ai = { connection: jest.fn(), reachable: jest.fn() };
  const collaborator = { canActivate: jest.fn((): boolean => true) };
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeEach(async () => {
    jest.clearAllMocks();
    ai.connection.mockResolvedValue({
      projectId: PROJECT,
      userId: USER,
      name: 'Cave',
      expiresAt: null,
    });
    const module = await Test.createTestingModule({
      controllers: [AiProjectController, AiMcpController],
      providers: [
        { provide: AiWorkspaceService, useValue: workspace },
        { provide: AiService, useValue: ai },
        { provide: AiProvenanceService, useValue: {} },
        {
          provide: APP_GUARD,
          useValue: {
            canActivate: (context: ExecutionContext): boolean => {
              const req = context.switchToHttp().getRequest();
              req.user = { id: USER };
              req.authInfo = { staff: false, assistantGrant: GRANT };
              return true;
            },
          },
        },
      ],
    })
      .overrideGuard(ProjectCollaboratorGuard)
      .useValue(collaborator)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ViolationValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('takes a review as two files and its fields, and adds no category it was not given', async () => {
    workspace.review.mockResolvedValue({ revision: 5, updatedAt: null });
    await http()
      .post(`/ai/projects/${PROJECT}/workspace/review`)
      .field('revision', '4')
      .field('categories', 'CODE')
      .field('categories', 'MAPS')
      .attach('base', Buffer.from('reviewed'), 'base.bin')
      .attach('draft', Buffer.from('pending'), 'draft.bin')
      .expect(HttpStatus.CREATED, { revision: 5, updatedAt: null });
    const [, review] = workspace.review.mock.calls[0] as [
      string,
      {
        revision: number;
        categories: string[];
        base: { buffer: Buffer };
        draft: { buffer: Buffer };
      },
    ];
    expect(review.revision).toBe(4);
    expect(review.categories).toEqual(['CODE', 'MAPS']);
    expect([review.base.buffer.toString(), review.draft.buffer.toString()]).toEqual([
      'reviewed',
      'pending',
    ]);

    await http()
      .post(`/ai/projects/${PROJECT}/workspace/review`)
      .field('revision', '5')
      .attach('base', Buffer.from('b'), 'base.bin')
      .attach('draft', Buffer.from('d'), 'draft.bin')
      .expect(HttpStatus.CREATED);
    expect(
      (workspace.review.mock.calls[1] as [string, { categories: string[] }])[1].categories,
    ).toEqual([]);
  });

  it('opens a project’s workspace only to whoever works on it', async () => {
    collaborator.canActivate.mockReturnValueOnce(false);
    await http().get(`/ai/projects/${PROJECT}/workspace`).expect(HttpStatus.FORBIDDEN);
    expect(workspace.forEditor).not.toHaveBeenCalled();
  });

  it('refuses a review without its documents, or with a category that is none', async () => {
    await http()
      .post(`/ai/projects/${PROJECT}/workspace/review`)
      .field('revision', '4')
      .attach('base', Buffer.from('b'), 'base.bin')
      .expect(HttpStatus.UNPROCESSABLE_ENTITY);
    await http()
      .post(`/ai/projects/${PROJECT}/workspace/review`)
      .field('revision', '4')
      .field('categories', 'PASSWORDS')
      .attach('base', Buffer.from('b'), 'base.bin')
      .attach('draft', Buffer.from('d'), 'draft.bin')
      .expect(HttpStatus.BAD_REQUEST);
    expect(workspace.review).not.toHaveBeenCalled();
  });

  it('hands the editor a part of the workspace as bytes', async () => {
    workspace.partForEditor.mockResolvedValue({
      body: Readable.from([Buffer.from('draft')]),
      contentType: 'application/octet-stream',
      contentLength: 5,
    });
    const response = await http()
      .get(`/ai/projects/${PROJECT}/workspace/draft`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(HttpStatus.OK);
    expect((response.body as Buffer).toString()).toBe('draft');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    await http().get(`/ai/projects/${PROJECT}/workspace/elsewhere`).expect(HttpStatus.BAD_REQUEST);
  });

  it('serves the assistant its draft with the revision to send back, and takes its write as files', async () => {
    workspace.read.mockResolvedValue({
      file: { body: Readable.from([Buffer.from('mine')]), contentType: 'x', contentLength: 4 },
      revision: 7,
      updatedAt: new Date('2026-12-05T10:00:00.000Z'),
    });
    const read = await http().get('/ai/mcp/workspace?source=base').expect(HttpStatus.OK);
    expect(read.headers['x-naucto-revision']).toBe('7');
    expect(ai.connection).toHaveBeenCalledWith(USER, GRANT, undefined);
    expect(workspace.read).toHaveBeenCalledWith(PROJECT, 'base');

    workspace.write.mockResolvedValue({ revision: 8, updatedAt: null });
    await http()
      .post('/ai/mcp/workspace')
      .set('X-Naucto-Project', PROJECT)
      .field('revision', '7')
      .attach('draft', Buffer.from('next'), 'draft.bin')
      .expect(HttpStatus.CREATED, { revision: 8, updatedAt: null });
    const [, write] = workspace.write.mock.calls[0] as [
      string,
      { revision: number; draft: { buffer: Buffer }; base?: unknown },
    ];
    expect(write.revision).toBe(7);
    expect(write.draft.buffer.toString()).toBe('next');
    expect(write.base).toBeUndefined();
    expect(ai.connection).toHaveBeenLastCalledWith(USER, GRANT, PROJECT);
  });
});
