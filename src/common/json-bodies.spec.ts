import { Body, Controller, Post } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { readJsonBodiesOnly } from './json-bodies';

@Controller()
class EchoController {
  @Post('echo')
  echo(@Body() body: unknown): { read: unknown } {
    return { read: body ?? null };
  }
}

describe('readJsonBodiesOnly', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    app = module.createNestApplication<NestExpressApplication>({ bodyParser: false });
    readJsonBodiesOnly(app);
    await app.init();
  });

  afterAll(() => app.close());

  it('reads a JSON body', async () => {
    const { body } = await request(app.getHttpServer()).post('/echo').send({ code: 'abc' });

    expect(body).toEqual({ read: { code: 'abc' } });
  });

  // The three encodings a form of another site can choose, none of which asks for a preflight.
  it.each([
    ['application/x-www-form-urlencoded', 'code=abc'],
    ['text/plain', '{"code":"abc"}'],
    [
      'multipart/form-data; boundary=x',
      '--x\r\nContent-Disposition: form-data; name="code"\r\n\r\nabc\r\n--x--',
    ],
  ])('reads nothing of a form sent as %s', async (type, sent) => {
    const { body } = await request(app.getHttpServer())
      .post('/echo')
      .set('Content-Type', type)
      .send(sent);

    expect(body).toEqual({ read: null });
  });
});
