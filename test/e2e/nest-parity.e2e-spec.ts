import { Controller, Get, INestApplication, Logger, Module } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ProblemDetailException } from '../../src/problem-detail.exception';
import { Rfc9457Module } from '../../src/rfc9457.module';

class FastifyError extends Error {
  code = 'MY_CODE';
  statusCode = 429;
}

const thrown: Record<string, unknown> = {
  'http-error': Object.assign(new Error('too large'), {
    statusCode: 413,
    status: 413,
    expose: true,
  }),
  'fastify-error': new FastifyError('custom'),
  'plain-object': { statusCode: 429, message: 'slow down' },
  'plain-error': new Error('bug'),
};

@Controller()
class ThrowingController {
  @Get('http-error')
  httpError(): never {
    throw thrown['http-error'];
  }
  @Get('fastify-error')
  fastifyError(): never {
    throw thrown['fastify-error'];
  }
  @Get('plain-object')
  plainObject(): never {
    throw thrown['plain-object'];
  }
  @Get('plain-error')
  plainError(): never {
    throw thrown['plain-error'];
  }
  @Get('framing-header')
  framingHeader(): never {
    throw new ProblemDetailException(
      { status: 400 },
      { headers: { 'Transfer-Encoding': 'chunked', 'Retry-After': '1' } },
    );
  }
}

async function createApp(adapter: string, catchAllExceptions: boolean): Promise<INestApplication> {
  @Module({
    imports: [Rfc9457Module.forRoot({ catchAllExceptions })],
    controllers: [ThrowingController],
  })
  class ParityModule {}
  const moduleRef = await Test.createTestingModule({ imports: [ParityModule] }).compile();
  if (adapter === 'express') {
    const app = moduleRef.createNestApplication();
    await app.init();
    return app;
  }
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

// catchAllExceptions changes the format of an error, never its status: Nest's
// own handler is the reference, so a future Nest change surfaces here.
describe.each(['express', 'fastify'])('NestJS status parity (%s)', (adapter) => {
  let nestDefault: INestApplication;
  let catchAll: INestApplication;

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    nestDefault = await createApp(adapter, false);
    catchAll = await createApp(adapter, true);
  });

  afterAll(async () => {
    await nestDefault.close();
    await catchAll.close();
    vi.restoreAllMocks();
  });

  it.each(Object.keys(thrown))('keeps the status NestJS gives a thrown %s', async (path) => {
    const expected = await request(nestDefault.getHttpServer()).get('/' + path);
    const actual = await request(catchAll.getHttpServer()).get('/' + path);
    expect(actual.status).toBe(expected.status);
    expect(actual.headers['content-type']).toMatch(/^application\/problem\+json/);
  });

  it('sends a parseable response when a framing header is supplied', async () => {
    const { headers, body } = await request(catchAll.getHttpServer())
      .get('/framing-header')
      .expect(400);
    expect(headers['transfer-encoding']).toBeUndefined();
    expect(headers['retry-after']).toBe('1');
    expect(body.status).toBe(400);
  });
});
