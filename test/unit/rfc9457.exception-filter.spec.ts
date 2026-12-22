import { ArgumentsHost, HttpException, Logger, NotFoundException } from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import { Rfc9457ExceptionFilter } from '../../src/rfc9457.exception-filter';
import { ProblemDetailsFactory } from '../../src/problem-details.factory';
import { Rfc9457ModuleOptions } from '../../src/rfc9457.interfaces';
import { ProblemDetailException } from '../../src/problem-detail.exception';
import { ProblemType } from '../../src/problem-type.decorator';
import type { MockInstance } from 'vitest';
import * as http from 'node:http';

function createMocks(options: Rfc9457ModuleOptions = {}) {
  const mockResponse = {};
  const mockRequest = { url: '/test', method: 'GET' };

  const mockHttpAdapter = {
    setHeader: vi.fn(),
    // Records the document the client receives: the filter hands the adapter
    // a pre-serialized string, which is decoded here so assertions can match
    // on members. `rawReply` records the call exactly as the adapter saw it.
    reply: vi.fn(),
    isHeadersSent: vi.fn().mockReturnValue(false),
    end: vi.fn(),
  };
  const rawReply = vi.fn((res: unknown, body: unknown, status: number) =>
    mockHttpAdapter.reply(res, typeof body === 'string' ? JSON.parse(body) : body, status),
  );

  const adapterHost = {
    httpAdapter: { ...mockHttpAdapter, reply: rawReply },
  } as unknown as HttpAdapterHost;
  const factory = new ProblemDetailsFactory(options);
  const filter = new Rfc9457ExceptionFilter(factory, options, adapterHost);

  const mockHost = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => mockRequest,
      getResponse: () => mockResponse,
    }),
  } as unknown as ArgumentsHost;

  return { filter, mockHost, mockHttpAdapter, rawReply, mockResponse, mockRequest };
}

describe('Rfc9457ExceptionFilter', () => {
  it('writes problem details response for HttpException', () => {
    const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks();
    filter.catch(new NotFoundException('Not here'), mockHost);
    expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(
      mockResponse,
      'Content-Type',
      'application/problem+json',
    );
    expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
      mockResponse,
      expect.objectContaining({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: 'Not here',
      }),
      404,
    );
  });

  it('serializes the body itself so a statusCode extension cannot change the media type', () => {
    // Nest's adapters reset Content-Type to application/json when an object
    // body has statusCode >= 400; a string body is sent as-is.
    const { filter, mockHost, rawReply, mockResponse } = createMocks();
    filter.catch(new ProblemDetailException({ status: 400, statusCode: 400 }), mockHost);
    expect(rawReply).toHaveBeenCalledWith(mockResponse, expect.any(String), 400);
    expect(JSON.parse(rawReply.mock.calls[0][1] as string)).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      statusCode: 400,
    });
  });

  it('delegates to super.catch() for non-HttpException when catchAllExceptions is false and no mapper', () => {
    const { filter, mockHost, mockHttpAdapter } = createMocks({ catchAllExceptions: false });
    try {
      filter.catch(new TypeError('unexpected'), mockHost);
    } catch {
      // Expected: BaseExceptionFilter.catch fails in test environment
    }
    expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
  });

  it('handles non-HttpException when catchAllExceptions is true', () => {
    const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks({
      catchAllExceptions: true,
    });
    filter.catch(new TypeError('unexpected'), mockHost);
    expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(
      mockResponse,
      'Content-Type',
      'application/problem+json',
    );
    expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
      mockResponse,
      expect.objectContaining({
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
      }),
      500,
    );
  });

  it('response body does not contain stack trace for catch-all exceptions', () => {
    const { filter, mockHost, mockHttpAdapter } = createMocks({ catchAllExceptions: true });
    filter.catch(new Error('secret info'), mockHost);
    const responseBody = mockHttpAdapter.reply.mock.calls[0][1];
    expect(JSON.stringify(responseBody)).not.toContain('secret');
    expect(responseBody.detail).toBeUndefined();
  });

  it('exceptionMapper handles non-HttpException even without catchAllExceptions', () => {
    class DatabaseException extends Error {
      constructor() {
        super('connection refused');
      }
    }

    const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks({
      catchAllExceptions: false,
      exceptionMapper: (exception) => {
        if (exception instanceof DatabaseException) {
          return { type: 'https://example.com/db-error', status: 503, title: 'Database Error' };
        }
        return null;
      },
    });
    filter.catch(new DatabaseException(), mockHost);
    expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(
      mockResponse,
      'Content-Type',
      'application/problem+json',
    );
    expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
      mockResponse,
      expect.objectContaining({
        type: 'https://example.com/db-error',
        status: 503,
        title: 'Database Error',
      }),
      503,
    );
  });

  it('non-HttpException delegates to super when mapper returns null and catchAllExceptions is false', () => {
    const { filter, mockHost, mockHttpAdapter } = createMocks({
      catchAllExceptions: false,
      exceptionMapper: () => null,
    });
    try {
      filter.catch(new TypeError('unexpected'), mockHost);
    } catch {
      // Expected: BaseExceptionFilter.catch fails in test environment
    }
    expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
  });

  it('rethrows for non-http context so Nest handles WS/RPC exceptions', () => {
    const { filter, mockHttpAdapter } = createMocks();
    const wsHost = {
      getType: () => 'ws',
      switchToHttp: () => {
        throw new Error('should not be called');
      },
    } as unknown as ArgumentsHost;
    const original = new NotFoundException();
    expect(() => filter.catch(original, wsHost)).toThrow(original);
    expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
  });

  describe('exceptionMapper containment', () => {
    let loggerErrorSpy: MockInstance;

    beforeEach(() => {
      loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerErrorSpy.mockRestore();
    });

    it('falls back to standard HttpException resolution when the mapper throws', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        exceptionMapper: () => {
          throw new Error('mapper bug');
        },
      });
      filter.catch(new NotFoundException('Not here'), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 404, title: 'Not Found', detail: 'Not here' }),
        404,
      );
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('exceptionMapper threw'),
        expect.any(String),
      );
    });

    it('never includes mapper error text in the response body', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: true,
        exceptionMapper: () => {
          throw new Error('secret-mapper-internals');
        },
      });
      filter.catch(new TypeError('boom'), mockHost);
      const responseBody = mockHttpAdapter.reply.mock.calls[0][1];
      expect(JSON.stringify(responseBody)).not.toContain('secret-mapper-internals');
    });

    it('logs with an undefined trace slot when the mapper throws a non-Error value', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        exceptionMapper: () => {
          // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a string reaches the catch handler as a non-Error value
          throw 'string bug';
        },
      });
      filter.catch(new NotFoundException('Not here'), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 404 }),
        404,
      );
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('exceptionMapper threw'),
        undefined,
      );
    });

    it('delegates to super.catch when the mapper throws for a non-HttpException without catchAllExceptions', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: false,
        exceptionMapper: () => {
          throw new Error('mapper bug');
        },
      });
      try {
        filter.catch(new TypeError('unexpected'), mockHost);
      } catch {
        // Expected: BaseExceptionFilter.catch fails in test environment
      }
      expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
    });
  });

  describe('unhandled exception observability', () => {
    let loggerErrorSpy: MockInstance;

    beforeEach(() => {
      loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerErrorSpy.mockRestore();
    });

    it('logs message with stack when a non-HttpException falls through with catchAllExceptions', () => {
      const { filter, mockHost } = createMocks({ catchAllExceptions: true });
      const err = new TypeError('kaboom');
      filter.catch(err, mockHost);
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
      const [message, stack] = loggerErrorSpy.mock.calls[0];
      expect(message).toBe('Unhandled non-HTTP exception: kaboom');
      expect(typeof stack).toBe('string');
      expect(stack).toContain('TypeError: kaboom');
    });

    it('passes undefined stack when an Error has no stack', () => {
      const { filter, mockHost } = createMocks({ catchAllExceptions: true });
      const err = new Error('no-stack');
      err.stack = undefined;
      filter.catch(err, mockHost);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'Unhandled non-HTTP exception: no-stack',
        undefined,
      );
    });

    it('logs non-Error thrown values wrapped in a structured context object', () => {
      const { filter, mockHost } = createMocks({ catchAllExceptions: true });
      filter.catch({ oddity: true, value: 42 }, mockHost);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'Unhandled non-HTTP exception (non-Error value thrown)',
        { exception: { oddity: true, value: 42 } },
      );
    });

    it('does NOT log when an HttpException falls through (those are expected)', () => {
      const { filter, mockHost } = createMocks({ catchAllExceptions: true });
      filter.catch(new NotFoundException('nope'), mockHost);
      expect(loggerErrorSpy).not.toHaveBeenCalled();
    });

    it('does NOT log when the exceptionMapper successfully maps the exception', () => {
      class DbDown extends Error {}
      const { filter, mockHost } = createMocks({
        catchAllExceptions: true,
        exceptionMapper: (ex) =>
          ex instanceof DbDown
            ? { type: 'https://example.com/db', status: 503, title: 'DB down' }
            : null,
      });
      filter.catch(new DbDown(), mockHost);
      expect(loggerErrorSpy).not.toHaveBeenCalled();
    });

    it('defers to onUnhandled callback when provided (no default log)', () => {
      const onUnhandled = vi.fn();
      const { filter, mockHost, mockRequest } = createMocks({
        catchAllExceptions: true,
        onUnhandled,
      });
      const err = new TypeError('custom sink');
      filter.catch(err, mockHost);

      expect(onUnhandled).toHaveBeenCalledTimes(1);
      expect(onUnhandled).toHaveBeenCalledWith(
        err,
        mockRequest,
        expect.objectContaining({ status: 500, title: 'Internal Server Error' }),
      );
      expect(loggerErrorSpy).not.toHaveBeenCalled();
    });

    it('onUnhandled does not prevent the generic problem-details response', () => {
      const onUnhandled = vi.fn();
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: true,
        onUnhandled,
      });
      filter.catch(new TypeError('still renders'), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 500, title: 'Internal Server Error' }),
        500,
      );
    });

    it('still sends the generic 500 when onUnhandled throws', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: true,
        onUnhandled: () => {
          throw new Error('sentry is down');
        },
      });
      filter.catch(new TypeError('original failure'), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 500, title: 'Internal Server Error' }),
        500,
      );
    });

    it('logs both the callback failure and the original exception when onUnhandled throws', () => {
      const { filter, mockHost } = createMocks({
        catchAllExceptions: true,
        onUnhandled: () => {
          throw new Error('sentry is down');
        },
      });
      filter.catch(new TypeError('original failure'), mockHost);
      const messages = loggerErrorSpy.mock.calls.map((call) => call[0]);
      expect(messages).toContainEqual(expect.stringContaining('onUnhandled callback threw'));
      expect(messages).toContainEqual(expect.stringContaining('original failure'));
    });

    it('logs with an undefined trace slot when onUnhandled throws a non-Error value', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: true,
        onUnhandled: () => {
          // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a string thrown by a failing callback
          throw 'string failure';
        },
      });
      filter.catch(new TypeError('original failure'), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalled();
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('onUnhandled callback threw'),
        undefined,
      );
    });

    it('contains an async onUnhandled rejection with a non-Error reason', async () => {
      const { filter, mockHost } = createMocks({
        catchAllExceptions: true,
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- deliberately non-Error: onUnhandled rejecting with a string
        onUnhandled: (() => Promise.reject('string rejection')) as unknown as (
          exception: unknown,
          request: any,
        ) => void,
      });
      filter.catch(new TypeError('original failure'), mockHost);
      await new Promise((r) => setImmediate(r));
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('onUnhandled callback rejected'),
        undefined,
      );
    });

    it('contains a rejected promise from an async onUnhandled callback without crashing', async () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: true,
        onUnhandled: (async () => {
          throw new Error('async sink failure');
        }) as unknown as (exception: unknown, request: any) => void,
      });
      filter.catch(new TypeError('original failure'), mockHost);
      // The reply must be sent synchronously, before the rejected promise
      // has a chance to settle.
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 500, title: 'Internal Server Error' }),
        500,
      );

      // Let the rejected promise's .catch() handler run.
      await new Promise((r) => setImmediate(r));

      const messages = loggerErrorSpy.mock.calls.map((call) => call[0]);
      expect(messages).toContainEqual(expect.stringContaining('onUnhandled callback rejected'));
      expect(messages).toContainEqual(expect.stringContaining('original failure'));
    });

    it('never includes onUnhandled callback error text in the response body', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        catchAllExceptions: true,
        onUnhandled: () => {
          throw new Error('secret-sink-credentials');
        },
      });
      filter.catch(new TypeError('original failure'), mockHost);
      const responseBody = mockHttpAdapter.reply.mock.calls[0][1];
      expect(JSON.stringify(responseBody)).not.toContain('secret-sink-credentials');
    });
  });
});

describe('committed response guard', () => {
  let loggerErrorSpy: MockInstance;

  beforeEach(() => {
    loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    loggerErrorSpy.mockRestore();
  });

  it('ends the response without writing when headers are already sent', () => {
    const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks();
    mockHttpAdapter.isHeadersSent.mockReturnValue(true);
    filter.catch(new NotFoundException('too late'), mockHost);
    expect(mockHttpAdapter.setHeader).not.toHaveBeenCalled();
    expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
    expect(mockHttpAdapter.end).toHaveBeenCalledWith(mockResponse);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('headers already sent'),
      expect.any(String),
    );
  });

  it('guards the mapper path too', () => {
    const { filter, mockHost, mockHttpAdapter } = createMocks({
      exceptionMapper: () => ({ status: 503, title: 'Down' }),
    });
    mockHttpAdapter.isHeadersSent.mockReturnValue(true);
    filter.catch(new Error('mapped but committed'), mockHost);
    expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
    expect(mockHttpAdapter.end).toHaveBeenCalled();
  });

  it('stringifies non-Error exceptions in the committed-response log', () => {
    const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks({
      catchAllExceptions: true,
    });
    mockHttpAdapter.isHeadersSent.mockReturnValue(true);
    filter.catch({ weird: true }, mockHost);
    expect(mockHttpAdapter.end).toHaveBeenCalledWith(mockResponse);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('headers already sent'),
      '[object Object]',
    );
  });
  describe('non-error HttpException statuses', () => {
    it('delegates a 3xx HttpException to NestJS instead of emitting problem+json', () => {
      // RFC 9457 s3 scopes problem documents to error responses. A 302 carrying
      // application/problem+json would be non-conformant, so Nest's default
      // handler sends its standard body at the requested status instead.
      const { filter, mockHost, mockHttpAdapter } = createMocks();
      try {
        filter.catch(new HttpException('moved', 302), mockHost);
      } catch {
        // Expected: BaseExceptionFilter.catch fails in this test environment
      }
      expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
      expect(mockHttpAdapter.setHeader).not.toHaveBeenCalled();
    });

    it('delegates a 2xx HttpException as well', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks();
      try {
        filter.catch(new HttpException('fine', 200), mockHost);
      } catch {
        // Expected in this test environment
      }
      expect(mockHttpAdapter.reply).not.toHaveBeenCalled();
    });

    it('still lets an exceptionMapper claim a non-error HttpException', () => {
      const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks({
        exceptionMapper: () => ({ status: 410, title: 'Gone for good' }),
      });
      filter.catch(new HttpException('moved', 302), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
        mockResponse,
        expect.objectContaining({ status: 410, title: 'Gone for good' }),
        410,
      );
    });

    it('handles 4xx and 5xx HttpExceptions normally', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks();
      filter.catch(new HttpException('teapot', 418), mockHost);
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(expect.anything(), expect.anything(), 418);
    });
  });

  describe('@ProblemType() on a delegated non-HttpException', () => {
    let loggerWarnSpy: MockInstance;

    beforeEach(() => {
      loggerWarnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerWarnSpy.mockRestore();
    });

    it('warns that the decorator metadata was ignored', () => {
      @ProblemType({ type: 'https://example.com/problems/domain', status: 409 })
      class DomainError extends Error {}

      const { filter, mockHost } = createMocks({ catchAllExceptions: false });
      try {
        filter.catch(new DomainError('nope'), mockHost);
      } catch {
        // Expected: BaseExceptionFilter.catch fails in this test environment
      }
      expect(loggerWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('DomainError carries @ProblemType() metadata'),
      );
    });

    it('warns only once per exception class', () => {
      @ProblemType({ status: 409 })
      class RepeatedError extends Error {}

      const { filter, mockHost } = createMocks({ catchAllExceptions: false });
      for (let i = 0; i < 3; i++) {
        try {
          filter.catch(new RepeatedError('again'), mockHost);
        } catch {
          // Expected in this test environment
        }
      }
      expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    });

    it('tolerates a thrown null', () => {
      // `throw null` is legal JavaScript and reaches the filter as-is.
      const { filter, mockHost } = createMocks({ catchAllExceptions: false });
      expect(() => {
        try {
          filter.catch(null, mockHost);
        } catch {
          // Expected: BaseExceptionFilter.catch fails in this test environment
        }
      }).not.toThrow();
      expect(loggerWarnSpy).not.toHaveBeenCalled();
    });

    it('tolerates a thrown object with no constructor', () => {
      // Object.create(null) has no prototype, so `constructor` is undefined and
      // the metadata lookup would throw if the guard were not there.
      const { filter, mockHost } = createMocks({ catchAllExceptions: false });
      expect(() => {
        try {
          filter.catch(Object.create(null), mockHost);
        } catch {
          // Expected: BaseExceptionFilter.catch fails in this test environment
        }
      }).not.toThrow();
      expect(loggerWarnSpy).not.toHaveBeenCalled();
    });

    it('stays silent for an undecorated exception', () => {
      const { filter, mockHost } = createMocks({ catchAllExceptions: false });
      try {
        filter.catch(new Error('plain'), mockHost);
      } catch {
        // Expected in this test environment
      }
      expect(loggerWarnSpy).not.toHaveBeenCalled();
    });

    it('stays silent when catchAllExceptions handles the exception anyway', () => {
      @ProblemType({ status: 409 })
      class HandledError extends Error {}

      const { filter, mockHost } = createMocks({ catchAllExceptions: true });
      filter.catch(new HandledError('handled'), mockHost);
      expect(loggerWarnSpy).not.toHaveBeenCalled();
    });
  });

  describe('response headers', () => {
    it('sends headers carried by a ProblemDetailException', () => {
      const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks();
      filter.catch(
        new ProblemDetailException(
          { status: 429, title: 'Too Many Requests' },
          {
            headers: { 'Retry-After': '60' },
          },
        ),
        mockHost,
      );
      expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(mockResponse, 'Retry-After', '60');
      expect(mockHttpAdapter.reply).toHaveBeenCalledWith(expect.anything(), expect.anything(), 429);
    });

    it('applies the responseHeaders callback', () => {
      const { filter, mockHost, mockHttpAdapter, mockResponse, mockRequest } = createMocks({
        responseHeaders: (problem) =>
          problem.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : undefined,
      });
      filter.catch(new HttpException('nope', 401), mockHost);
      expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(
        mockResponse,
        'WWW-Authenticate',
        'Bearer',
      );
      expect(mockRequest).toBeDefined();
    });

    it('passes the resolved problem, exception and request to responseHeaders', () => {
      const responseHeaders = vi.fn().mockReturnValue(undefined);
      const { filter, mockHost, mockRequest } = createMocks({ responseHeaders });
      const exception = new NotFoundException('gone');
      filter.catch(exception, mockHost);
      expect(responseHeaders).toHaveBeenCalledWith(
        expect.objectContaining({ status: 404, title: 'Not Found' }),
        exception,
        mockRequest,
      );
    });

    describe('invalid header entries', () => {
      let loggerErrorSpy: MockInstance;

      beforeEach(() => {
        loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      });

      afterEach(() => {
        loggerErrorSpy.mockRestore();
      });

      function headerNames(setHeader: MockInstance): unknown[] {
        return setHeader.mock.calls.map((call: unknown[]) => call[1]);
      }

      it('skips a throw-site header whose value contains a newline, keeping the rest', () => {
        const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks();
        filter.catch(
          new ProblemDetailException(
            { status: 400 },
            { headers: { 'X-Trace': 'bad\nvalue', 'Retry-After': '60' } },
          ),
          mockHost,
        );
        expect(headerNames(mockHttpAdapter.setHeader)).not.toContain('X-Trace');
        expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(mockResponse, 'Retry-After', '60');
        expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          400,
        );
        expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('"X-Trace"'));
      });

      it('skips a responseHeaders entry with an invalid name', () => {
        const { filter, mockHost, mockHttpAdapter } = createMocks({
          responseHeaders: () => ({ 'Bad Name': 'x' }),
        });
        filter.catch(new NotFoundException('gone'), mockHost);
        expect(headerNames(mockHttpAdapter.setHeader)).toEqual(['Content-Type']);
        expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          404,
        );
        expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('"Bad Name"'));
      });

      it('skips an undefined value supplied from untyped code', () => {
        const { filter, mockHost, mockHttpAdapter } = createMocks({
          responseHeaders: () => ({ 'X-Missing': undefined }) as unknown as Record<string, string>,
        });
        filter.catch(new NotFoundException('gone'), mockHost);
        expect(headerNames(mockHttpAdapter.setHeader)).toEqual(['Content-Type']);
        expect(mockHttpAdapter.reply).toHaveBeenCalled();
      });

      it('still sends a numeric value supplied from untyped code', () => {
        const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks({
          responseHeaders: () => ({ 'Retry-After': 60 }) as unknown as Record<string, string>,
        });
        filter.catch(new NotFoundException('gone'), mockHost);
        expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(mockResponse, 'Retry-After', 60);
      });

      it('does not log the rejected header value', () => {
        const { filter, mockHost } = createMocks({
          responseHeaders: () => ({ 'X-Token': 'secret\r\nvalue' }),
        });
        filter.catch(new NotFoundException('gone'), mockHost);
        const logged = JSON.stringify(loggerErrorSpy.mock.calls);
        expect(logged).not.toContain('secret');
      });
    });

    it('lets responseHeaders override a throw-site header', () => {
      const { filter, mockHost, mockHttpAdapter, mockResponse } = createMocks({
        responseHeaders: () => ({ 'Retry-After': '120' }),
      });
      filter.catch(
        new ProblemDetailException({ status: 429 }, { headers: { 'Retry-After': '60' } }),
        mockHost,
      );
      const retryAfterCalls = mockHttpAdapter.setHeader.mock.calls.filter(
        (call: unknown[]) => call[1] === 'Retry-After',
      );
      expect(retryAfterCalls).toEqual([[mockResponse, 'Retry-After', '120']]);
    });

    it('keeps Content-Type reserved even when a callback tries to replace it', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        responseHeaders: () => ({ 'Content-Type': 'text/plain' }),
      });
      filter.catch(new NotFoundException('gone'), mockHost);
      const calls = mockHttpAdapter.setHeader.mock.calls;
      const last = calls[calls.length - 1];
      expect(last[1]).toBe('Content-Type');
      expect(last[2]).toBe('application/problem+json');
    });

    it('still sends the response when responseHeaders throws', () => {
      const loggerErrorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const { filter, mockHost, mockHttpAdapter } = createMocks({
          responseHeaders: () => {
            throw new Error('header sink exploded');
          },
        });
        filter.catch(new NotFoundException('gone'), mockHost);
        expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          404,
        );
        expect(loggerErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining('responseHeaders threw'),
          expect.any(String),
        );
      } finally {
        loggerErrorSpy.mockRestore();
      }
    });

    it('logs an undefined trace slot when responseHeaders throws a non-Error value', () => {
      const loggerErrorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const { filter, mockHost, mockHttpAdapter } = createMocks({
          responseHeaders: () => {
            // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a string thrown from a mapper
            throw 'a string, not an Error';
          },
        });
        filter.catch(new NotFoundException('gone'), mockHost);
        expect(loggerErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining('responseHeaders threw'),
          undefined,
        );
        expect(mockHttpAdapter.reply).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          404,
        );
      } finally {
        loggerErrorSpy.mockRestore();
      }
    });

    it('does not set headers when the response is already committed', () => {
      const { filter, mockHost, mockHttpAdapter } = createMocks({
        responseHeaders: () => ({ 'Retry-After': '60' }),
      });
      mockHttpAdapter.isHeadersSent.mockReturnValue(true);
      filter.catch(new NotFoundException('gone'), mockHost);
      expect(mockHttpAdapter.setHeader).not.toHaveBeenCalled();
      expect(mockHttpAdapter.end).toHaveBeenCalled();
    });
  });

  describe('unhandled exception observability: instance correlation', () => {
    it('includes the generated instance in the default log line', () => {
      const loggerErrorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const { filter, mockHost } = createMocks({
          catchAllExceptions: true,
          instanceStrategy: 'uuid',
        });
        filter.catch(new TypeError('correlate me'), mockHost);
        const [message] = loggerErrorSpy.mock.calls[0];
        expect(message).toMatch(
          /^Unhandled non-HTTP exception: correlate me \[instance: urn:uuid:/,
        );
      } finally {
        loggerErrorSpy.mockRestore();
      }
    });

    it('includes the instance for non-Error thrown values too', () => {
      const loggerErrorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const { filter, mockHost } = createMocks({
          catchAllExceptions: true,
          instanceStrategy: 'uuid',
        });
        filter.catch('a string', mockHost);
        const [message] = loggerErrorSpy.mock.calls[0];
        expect(message).toContain('[instance: urn:uuid:');
      } finally {
        loggerErrorSpy.mockRestore();
      }
    });
  });
});

// JSON.stringify throws on BigInt, cycles, and throwing toJSON()/getters. Each
// is reachable through documented APIs (extension members, exceptionMapper,
// onUnhandled), and a throw from the filter escapes Nest's exception handling
// entirely, so serialization must degrade to a minimal document instead.
describe('serialization containment', () => {
  let loggerErrorSpy: MockInstance;

  beforeEach(() => {
    loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    loggerErrorSpy.mockRestore();
  });

  function expectMinimalProblem(
    mocks: ReturnType<typeof createMocks>,
    expected: Record<string, unknown>,
  ) {
    const { rawReply, mockHttpAdapter, mockResponse } = mocks;
    expect(rawReply).toHaveBeenCalledTimes(1);
    expect(rawReply).toHaveBeenCalledWith(mockResponse, expect.any(String), expected.status);
    expect(JSON.parse(rawReply.mock.calls[0][1] as string)).toEqual(expected);
    expect(mockHttpAdapter.setHeader).toHaveBeenCalledWith(
      mockResponse,
      'Content-Type',
      'application/problem+json',
    );
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not be serialized'),
      expect.any(String),
    );
  }

  it('sends a minimal problem when an extension member is a BigInt', () => {
    const mocks = createMocks();
    expect(() =>
      mocks.filter.catch(new ProblemDetailException({ status: 402, balance: 10n }), mocks.mockHost),
    ).not.toThrow();
    expectMinimalProblem(mocks, { type: 'about:blank', title: 'Payment Required', status: 402 });
  });

  it('keeps the string-valued standard members in the minimal problem', () => {
    const mocks = createMocks();
    mocks.filter.catch(
      new ProblemDetailException({
        status: 409,
        type: 'https://example.com/problems/conflict',
        title: 'Version Conflict',
        detail: 'Stale ETag',
        instance: '/orders/42',
        version: 7n,
      }),
      mocks.mockHost,
    );
    expectMinimalProblem(mocks, {
      type: 'https://example.com/problems/conflict',
      title: 'Version Conflict',
      status: 409,
      detail: 'Stale ETag',
      instance: '/orders/42',
    });
  });

  it('sends a minimal problem when an exceptionMapper result is circular', () => {
    const upstream: Record<string, unknown> = { name: 'AxiosError' };
    upstream.self = upstream;
    const mocks = createMocks({
      exceptionMapper: () => ({ status: 502, detail: 'upstream failed', upstream }),
    });
    mocks.filter.catch(new Error('boom'), mocks.mockHost);
    expectMinimalProblem(mocks, {
      type: 'about:blank',
      title: 'Bad Gateway',
      status: 502,
      detail: 'upstream failed',
    });
  });

  it('sends a minimal problem when an extension member has a throwing toJSON()', () => {
    const mocks = createMocks();
    const hostile = {
      toJSON() {
        throw new Error('cannot serialize');
      },
    };
    mocks.filter.catch(new ProblemDetailException({ status: 400, hostile }), mocks.mockHost);
    expectMinimalProblem(mocks, { type: 'about:blank', title: 'Bad Request', status: 400 });
  });

  it('sends a minimal problem when onUnhandled inserts an unserializable value', () => {
    const mocks = createMocks({
      catchAllExceptions: true,
      onUnhandled: (_exception, _request, problem) => {
        (problem as Record<string, unknown>).requestBytes = 1024n;
      },
    });
    mocks.filter.catch(new Error('db down'), mocks.mockHost);
    expectMinimalProblem(mocks, {
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
    });
  });
});

// Defence in depth: whatever else fails inside the filter (a hostile
// getStatus() override, a broken factory, an adapter throwing while setting a
// header) must not escape it. The net fails closed: it sends a fixed problem
// document with no detail rather than delegating to Nest's default handler,
// which would render an HttpException's raw message and bypass
// suppress5xxDetail or a sanitizing exceptionMapper.
describe('filter failure containment', () => {
  let loggerErrorSpy: MockInstance;
  let superCatchSpy: MockInstance;

  beforeEach(() => {
    loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    superCatchSpy = vi
      .spyOn(BaseExceptionFilter.prototype, 'catch')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    loggerErrorSpy.mockRestore();
    superCatchSpy.mockRestore();
  });

  function expectFailClosed(mocks: ReturnType<typeof createMocks>, status: number) {
    const { rawReply, mockHttpAdapter, mockResponse } = mocks;
    expect(superCatchSpy).not.toHaveBeenCalled();
    expect(rawReply).toHaveBeenCalledTimes(1);
    expect(rawReply).toHaveBeenCalledWith(mockResponse, expect.any(String), status);
    expect(JSON.parse(rawReply.mock.calls[0][1] as string)).toEqual({
      type: 'about:blank',
      title: http.STATUS_CODES[status],
      status,
    });
    expect(mockHttpAdapter.setHeader).toHaveBeenLastCalledWith(
      mockResponse,
      'Content-Type',
      'application/problem+json',
    );
  }

  it('sends a detail-free problem at the exception status when building the problem throws', () => {
    const createSpy = vi.spyOn(ProblemDetailsFactory.prototype, 'create').mockImplementation(() => {
      throw new Error('factory bug');
    });
    try {
      const mocks = createMocks({ suppress5xxDetail: true });
      const exception = new HttpException('db password rejected for admin@10.0.0.5', 503);
      expect(() => mocks.filter.catch(exception, mocks.mockHost)).not.toThrow();
      expectFailClosed(mocks, 503);
      expect(mocks.rawReply.mock.calls[0][1]).not.toContain('password');
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('failed while handling an exception'),
        expect.stringContaining('factory bug'),
      );
    } finally {
      createSpy.mockRestore();
    }
  });

  it('sends a detail-free 500 when the mapped path throws', () => {
    const mocks = createMocks({ exceptionMapper: () => ({ status: 503, detail: 'internal' }) });
    const fromMappedSpy = vi
      .spyOn(ProblemDetailsFactory.prototype, 'createFromMapped')
      .mockImplementation(() => {
        throw new Error('normalize bug');
      });
    try {
      expect(() => mocks.filter.catch(new Error('boom'), mocks.mockHost)).not.toThrow();
      expectFailClosed(mocks, 500);
    } finally {
      fromMappedSpy.mockRestore();
    }
  });

  it('falls back to 500 when getStatus() throws', () => {
    class HostileException extends HttpException {
      override getStatus(): number {
        throw new Error('hostile getStatus');
      }
    }
    const mocks = createMocks();
    expect(() => mocks.filter.catch(new HostileException('x', 400), mocks.mockHost)).not.toThrow();
    expectFailClosed(mocks, 500);
  });

  it('ends the response instead of writing when headers are already sent', () => {
    const createSpy = vi.spyOn(ProblemDetailsFactory.prototype, 'create').mockImplementation(() => {
      throw new Error('factory bug');
    });
    try {
      const mocks = createMocks();
      mocks.mockHttpAdapter.isHeadersSent.mockReturnValue(true);
      mocks.filter.catch(new NotFoundException('gone'), mocks.mockHost);
      expect(mocks.rawReply).not.toHaveBeenCalled();
      expect(mocks.mockHttpAdapter.end).toHaveBeenCalledWith(mocks.mockResponse);
    } finally {
      createSpy.mockRestore();
    }
  });

  it('does not throw when even the fail-closed write fails', () => {
    const createSpy = vi.spyOn(ProblemDetailsFactory.prototype, 'create').mockImplementation(() => {
      throw new Error('factory bug');
    });
    try {
      const mocks = createMocks();
      mocks.rawReply.mockImplementation(() => {
        throw new Error('socket destroyed');
      });
      expect(() => mocks.filter.catch(new NotFoundException('gone'), mocks.mockHost)).not.toThrow();
      expect(mocks.mockHttpAdapter.end).toHaveBeenCalledWith(mocks.mockResponse);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('could not send the fallback problem response'),
        expect.stringContaining('socket destroyed'),
      );
    } finally {
      createSpy.mockRestore();
    }
  });

  it('logs a non-Error filter failure with an undefined trace slot', () => {
    const createSpy = vi.spyOn(ProblemDetailsFactory.prototype, 'create').mockImplementation(() => {
      // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a string thrown while writing the response
      throw 'a string, not an Error';
    });
    try {
      const mocks = createMocks();
      mocks.filter.catch(new NotFoundException('gone'), mocks.mockHost);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('failed while handling an exception'),
        undefined,
      );
      expectFailClosed(mocks, 404);
    } finally {
      createSpy.mockRestore();
    }
  });

  // Guard against double delegation: the filter's own super.catch() calls must
  // not be re-run by the containment net if Nest's handler itself throws.
  it('does not invoke the default handler twice when it throws on delegation', () => {
    superCatchSpy.mockImplementation(() => {
      throw new Error('default handler failed');
    });
    const { filter, mockHost } = createMocks({ catchAllExceptions: false });
    expect(() => filter.catch(new TypeError('unexpected'), mockHost)).toThrow(
      'default handler failed',
    );
    expect(superCatchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('fallback documents: edge cases', () => {
  let loggerErrorSpy: MockInstance;

  beforeEach(() => {
    loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    loggerErrorSpy.mockRestore();
  });

  const throwingString = {
    toJSON() {
      // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a string thrown while writing the response
      throw 'a string, not an Error';
    },
  };

  it('titles a minimal serialization fallback "Unknown Error" for a phrase-less status', () => {
    const mocks = createMocks();
    mocks.filter.catch(
      new ProblemDetailException({ status: 599, title: 42 as unknown as string, big: 1n }),
      mocks.mockHost,
    );
    expect(JSON.parse(mocks.rawReply.mock.calls[0][1] as string)).toEqual({
      type: 'about:blank',
      title: 'Unknown Error',
      status: 599,
    });
  });

  it('logs a non-Error serialization failure with an undefined trace slot', () => {
    const mocks = createMocks();
    mocks.filter.catch(
      new ProblemDetailException({ status: 400, hostile: throwingString }),
      mocks.mockHost,
    );
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not be serialized'),
      undefined,
    );
    expect(mocks.rawReply).toHaveBeenCalledWith(mocks.mockResponse, expect.any(String), 400);
  });

  describe('fail-closed path', () => {
    let createSpy: MockInstance;

    beforeEach(() => {
      createSpy = vi.spyOn(ProblemDetailsFactory.prototype, 'create').mockImplementation(() => {
        throw new Error('factory bug');
      });
    });

    afterEach(() => {
      createSpy.mockRestore();
    });

    it('titles the document "Unknown Error" for a phrase-less status', () => {
      const mocks = createMocks();
      mocks.filter.catch(new HttpException('x', 599), mocks.mockHost);
      expect(JSON.parse(mocks.rawReply.mock.calls[0][1] as string)).toEqual({
        type: 'about:blank',
        title: 'Unknown Error',
        status: 599,
      });
    });

    it('logs a non-Error write failure with an undefined trace slot', () => {
      const mocks = createMocks();
      mocks.rawReply.mockImplementation(() => {
        // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a string thrown while ending the response
        throw 'a string, not an Error';
      });
      mocks.filter.catch(new NotFoundException('gone'), mocks.mockHost);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('could not send the fallback problem response'),
        undefined,
      );
    });

    it('does not throw when ending the response also fails', () => {
      const mocks = createMocks();
      mocks.rawReply.mockImplementation(() => {
        throw new Error('socket destroyed');
      });
      mocks.mockHttpAdapter.end.mockImplementation(() => {
        throw new Error('already destroyed');
      });
      expect(() => mocks.filter.catch(new NotFoundException('gone'), mocks.mockHost)).not.toThrow();
    });
  });
});

// The module normalizes nil options, but the filter and factory can also be
// wired by hand (a custom RFC9457_MODULE_OPTIONS provider, a test override).
// A nil value must behave like `{}`, not trip every error onto the fallback.
describe('nil options', () => {
  function createWithOptions(options: unknown) {
    const reply = vi.fn();
    const adapterHost = {
      httpAdapter: { setHeader: vi.fn(), reply, isHeadersSent: () => false, end: vi.fn() },
    } as unknown as HttpAdapterHost;
    const factory = new ProblemDetailsFactory(options as Rfc9457ModuleOptions);
    const filter = new Rfc9457ExceptionFilter(
      factory,
      options as Rfc9457ModuleOptions,
      adapterHost,
    );
    const mockHost = {
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({ url: '/test', method: 'GET' }),
        getResponse: () => ({}),
      }),
    } as unknown as ArgumentsHost;
    return { filter, factory, mockHost, reply };
  }

  it.each([undefined, null])('filter renders the normal problem with %s options', (nil) => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const { filter, mockHost, reply } = createWithOptions(nil);
      filter.catch(new NotFoundException('Not here'), mockHost);
      expect(JSON.parse(reply.mock.calls[0][1] as string)).toEqual({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: 'Not here',
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([undefined, null])('factory resolves exceptions with %s options', (nil) => {
    const { factory } = createWithOptions(nil);
    const { status, body } = factory.create(new NotFoundException('Not here'), {
      url: '/test',
      method: 'GET',
    });
    expect(status).toBe(404);
    expect(body.detail).toBe('Not here');
  });
});

describe('problem observability', () => {
  let errorSpy: MockInstance;
  let debugSpy: MockInstance;

  beforeEach(() => {
    errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugSpy = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    debugSpy.mockRestore();
  });

  describe('onProblem', () => {
    it('receives every kind of problem with its exception and request', () => {
      const onProblem = vi.fn();
      const mapped = new Error('mapped');
      const mocks = createMocks({
        catchAllExceptions: true,
        exceptionMapper: (e) => (e === mapped ? { status: 503 } : null),
        onProblem,
      });
      const http4xx = new NotFoundException('gone');
      const http5xx = new HttpException('boom', 500);
      const unknown = new Error('bug');
      for (const exception of [http4xx, http5xx, mapped, unknown]) {
        mocks.filter.catch(exception, mocks.mockHost);
      }
      expect(onProblem.mock.calls.map(([problem, e]) => [problem.status, e])).toEqual([
        [404, http4xx],
        [500, http5xx],
        [503, mapped],
        [500, unknown],
      ]);
      expect(onProblem.mock.calls[0][2]).toBe(mocks.mockRequest);
    });

    it('is not called when the response is already committed', () => {
      const onProblem = vi.fn();
      const mocks = createMocks({ onProblem });
      mocks.mockHttpAdapter.isHeadersSent.mockReturnValue(true);
      mocks.filter.catch(new NotFoundException(), mocks.mockHost);
      expect(onProblem).not.toHaveBeenCalled();
    });

    it('still sends the response when it throws', () => {
      const mocks = createMocks({
        onProblem: () => {
          throw new Error('sink down');
        },
      });
      mocks.filter.catch(new NotFoundException('gone'), mocks.mockHost);
      expect(mocks.mockHttpAdapter.reply).toHaveBeenCalledWith(
        mocks.mockResponse,
        expect.objectContaining({ status: 404, detail: 'gone' }),
        404,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('onProblem'),
        expect.stringContaining('sink down'),
      );
    });

    it('contains an async rejection', async () => {
      const mocks = createMocks({
        onProblem: vi.fn().mockRejectedValue(new Error('sink down')),
      });
      mocks.filter.catch(new NotFoundException(), mocks.mockHost);
      await vi.waitFor(() =>
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('onProblem'),
          expect.stringContaining('sink down'),
        ),
      );
    });
  });

  describe('with suppress5xxDetail', () => {
    it('logs the message removed from a 5xx HttpException, with its instance', () => {
      const mocks = createMocks({ suppress5xxDetail: true, instanceStrategy: 'uuid' });
      mocks.filter.catch(new HttpException('boom detail', 500), mocks.mockHost);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/500.*boom detail.*\[instance: urn:uuid:/),
        expect.any(String),
      );
    });

    it('logs a mapped non-Error value', () => {
      const mocks = createMocks({
        suppress5xxDetail: true,
        exceptionMapper: () => ({ status: 503 }),
      });
      mocks.filter.catch('raw failure', mocks.mockHost);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('503'), {
        exception: 'raw failure',
      });
    });

    it('does not log an unhandled exception twice', () => {
      const mocks = createMocks({ suppress5xxDetail: true, catchAllExceptions: true });
      mocks.filter.catch(new Error('bug'), mocks.mockHost);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('does not log 4xx problems, or 5xx problems that onProblem receives', () => {
      const plain = createMocks({ suppress5xxDetail: true });
      plain.filter.catch(new NotFoundException(), plain.mockHost);
      const observed = createMocks({ suppress5xxDetail: true, onProblem: () => undefined });
      observed.filter.catch(new HttpException('boom', 500), observed.mockHost);
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe('adapter-generated HTTP errors', () => {
    const httpError = (statusCode: number) =>
      Object.assign(new Error('request entity too large'), {
        statusCode,
        status: statusCode,
        expose: statusCode < 500,
      });

    it('logs a client error at debug level without calling onUnhandled', () => {
      const onUnhandled = vi.fn();
      const mocks = createMocks({ catchAllExceptions: true, onUnhandled });
      mocks.filter.catch(httpError(413), mocks.mockHost);
      expect(onUnhandled).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('413'));
    });

    it('still reports a server error as unhandled', () => {
      const onUnhandled = vi.fn();
      const mocks = createMocks({ catchAllExceptions: true, onUnhandled });
      mocks.filter.catch(httpError(503), mocks.mockHost);
      expect(onUnhandled).toHaveBeenCalledTimes(1);
    });
  });

  it('logs the original exception when the filter itself fails', () => {
    const createSpy = vi.spyOn(ProblemDetailsFactory.prototype, 'create').mockImplementation(() => {
      throw new Error('factory bug');
    });
    try {
      const mocks = createMocks({ catchAllExceptions: true });
      mocks.filter.catch(new Error('original cause'), mocks.mockHost);
      mocks.filter.catch('raw cause', mocks.mockHost);
      const logged = errorSpy.mock.calls.flat().map(String);
      expect(logged).toContainEqual(expect.stringContaining('original cause'));
      expect(logged).toContain('raw cause');
      // String() on a null-prototype object throws; the response must still go out.
      mocks.filter.catch(Object.create(null), mocks.mockHost);
      expect(mocks.rawReply).toHaveBeenCalledTimes(3);
    } finally {
      createSpy.mockRestore();
    }
  });

  it.each(['Transfer-Encoding', 'content-length', 'Content-Encoding', 'Trailer'])(
    'drops the reserved %s header',
    (name) => {
      const mocks = createMocks();
      mocks.filter.catch(
        new ProblemDetailException(
          { status: 400 },
          { headers: { [name]: 'x', 'Retry-After': '1' } },
        ),
        mocks.mockHost,
      );
      const sent = mocks.mockHttpAdapter.setHeader.mock.calls.map((call) => call[1]);
      expect(sent).toEqual(['Retry-After', 'Content-Type']);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(name));
    },
  );
});
