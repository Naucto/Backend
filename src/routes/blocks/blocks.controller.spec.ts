import { ExecutionContext, HttpStatus, INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

import { uuidOf } from '../../../test/uuid';
import { BlocksService } from '../../visibility/blocks.service';
import { ANALYTICS_THROTTLERS } from '../analytics/analytics-throttler.guard';
import { BlocksController } from './blocks.controller';

const PERSON = '3f2b8c1e-9d4a-4e6f-8a7b-1c2d3e4f5a6b';

describe('blocks routes', () => {
  let app: INestApplication;
  let signedIn: { id: string };
  const blocks = { list: jest.fn(), block: jest.fn(), unblock: jest.fn() };
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeEach(async () => {
    jest.resetAllMocks();
    signedIn = { id: uuidOf(7) };
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: ANALYTICS_THROTTLERS })],
      controllers: [BlocksController],
      providers: [
        { provide: BlocksService, useValue: blocks },
        {
          provide: APP_GUARD,
          useValue: {
            canActivate: (context: ExecutionContext): boolean => {
              context.switchToHttp().getRequest().user = signedIn;
              return true;
            },
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });
  afterEach(() => app.close());

  it('act for the caller, on the person the address names', async () => {
    blocks.list.mockResolvedValue({ people: [], total: 0, page: 2, limit: 5 });

    await http().get('/blocks?page=2&limit=5').expect(HttpStatus.OK);
    await http().put(`/blocks/${PERSON.toUpperCase()}`).expect(HttpStatus.NO_CONTENT);
    await http().delete(`/blocks/${PERSON}`).expect(HttpStatus.NO_CONTENT);

    expect(blocks.list).toHaveBeenCalledWith(uuidOf(7), { page: 2, limit: 5 });
    expect(blocks.block).toHaveBeenCalledWith(uuidOf(7), PERSON);
    expect(blocks.unblock).toHaveBeenCalledWith(uuidOf(7), PERSON);
  });

  it('refuse an account its eleventh block in a minute, never an unblock, and no other account', async () => {
    for (let turn = 0; turn < 10; turn++) {
      await http().put(`/blocks/${PERSON}`).expect(HttpStatus.NO_CONTENT);
    }

    await http().put(`/blocks/${PERSON}`).expect(HttpStatus.TOO_MANY_REQUESTS);
    await http().delete(`/blocks/${PERSON}`).expect(HttpStatus.NO_CONTENT);
    expect(blocks.block).toHaveBeenCalledTimes(10);

    signedIn = { id: uuidOf(8) };
    await http().put(`/blocks/${PERSON}`).expect(HttpStatus.NO_CONTENT);
  });
});
