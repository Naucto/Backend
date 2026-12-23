import { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Reads JSON bodies and no other kind, on an application created with `bodyParser: false`.
 *
 * A page of any site can post a form here with no preflight, and the browser keeps the cookies of
 * the answer: with forms read, it could sign its visitor in to an account of its choosing. JSON
 * from another origin is asked about first, and CORS refuses it.
 */
export function readJsonBodiesOnly(app: NestExpressApplication): void {
  app.useBodyParser('json');
}
