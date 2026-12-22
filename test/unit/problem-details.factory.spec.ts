import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as nestCommon from '@nestjs/common';
import { ProblemDetailsFactory } from '../../src/problem-details.factory';
import { Rfc9457ModuleOptions } from '../../src/rfc9457.interfaces';
import type { MockInstance } from 'vitest';

function createFactory(options: Rfc9457ModuleOptions = {}): ProblemDetailsFactory {
  return new ProblemDetailsFactory(options);
}

import { Rfc9457Request } from '../../src/rfc9457.interfaces';
import { Rfc9457ValidationException } from '../../src/validation/rfc9457-validation.exception';
import { ProblemType } from '../../src/problem-type.decorator';
import { ValidationError } from 'class-validator';

const mockRequest: Rfc9457Request = { url: '/api/users/42', method: 'GET' };

describe('ProblemDetailsFactory', () => {
  // Nest's catch-all not-found handler throws
  // `new NotFoundException(\`Cannot ${method} ${originalUrl}\`)`, query string
  // included. Query parameters often carry tokens (reset links) or PII, so the
  // query is dropped from that message the same way it is from `instance`.
  describe('unmatched-route 404 detail', () => {
    const routeNotFound = (method: string, url: string) =>
      new NotFoundException(`Cannot ${method} ${url}`);

    it('drops the query string from the request target', () => {
      const request = { url: '/reset-password?token=SECRET', method: 'GET' };
      const { status, body } = createFactory().create(routeNotFound('GET', request.url), request);
      expect(status).toBe(404);
      expect(body.detail).toBe('Cannot GET /reset-password');
      expect(JSON.stringify(body)).not.toContain('SECRET');
    });

    it('matches against originalUrl, which Nest reports on Express', () => {
      const request = { url: '/x', originalUrl: '/api/x?email=a@b.c', method: 'POST' };
      const { body } = createFactory().create(routeNotFound('POST', request.originalUrl), request);
      expect(body.detail).toBe('Cannot POST /api/x');
    });

    it('drops a fragment as well', () => {
      const request = { url: '/a?b=1#c', method: 'GET' };
      const { body } = createFactory().create(routeNotFound('GET', request.url), request);
      expect(body.detail).toBe('Cannot GET /a');
    });

    it('leaves a query-free unmatched-route message unchanged', () => {
      const request = { url: '/missing', method: 'GET' };
      const { body } = createFactory().create(routeNotFound('GET', request.url), request);
      expect(body.detail).toBe('Cannot GET /missing');
    });

    it('does not touch an application NotFoundException that mentions a query', () => {
      const request = { url: '/search?q=x', method: 'GET' };
      const { body } = createFactory().create(
        new NotFoundException('No results for ?q=x'),
        request,
      );
      expect(body.detail).toBe('No results for ?q=x');
    });

    it('does not touch the message when it names a different request', () => {
      const request = { url: '/a?token=1', method: 'GET' };
      const { body } = createFactory().create(routeNotFound('GET', '/b?token=2'), request);
      expect(body.detail).toBe('Cannot GET /b?token=2');
    });
  });

  describe('default HttpException mapping', () => {
    it('maps a 404 with custom string detail', () => {
      const factory = createFactory();
      const { status, body } = factory.create(
        new NotFoundException('User 42 not found'),
        mockRequest,
      );
      expect(status).toBe(404);
      expect(body).toEqual({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: 'User 42 not found',
      });
    });

    it('omits detail for default boilerplate message (no custom detail)', () => {
      const factory = createFactory();
      const { status, body } = factory.create(new ForbiddenException(), mockRequest);
      expect(status).toBe(403);
      expect(body.type).toBe('about:blank');
      expect(body.title).toBe('Forbidden');
      expect(body.status).toBe(403);
      expect(body.detail).toBeUndefined();
    });

    it('maps a 400 with object response — extracts message string as detail', () => {
      const factory = createFactory();
      const exception = new BadRequestException({ message: 'Invalid email format', code: 'E001' });
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.detail).toBe('Invalid email format');
    });

    it('omits detail when object response message is not a string', () => {
      const factory = createFactory();
      const exception = new HttpException({ message: 12345 }, 400);
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.detail).toBeUndefined();
    });

    it('maps a 500 HttpException', () => {
      const factory = createFactory();
      const { status, body } = factory.create(
        new InternalServerErrorException('DB connection failed'),
        mockRequest,
      );
      expect(status).toBe(500);
      expect(body.type).toBe('about:blank');
      expect(body.title).toBe('Internal Server Error');
      expect(body.status).toBe(500);
      expect(body.detail).toBe('DB connection failed');
    });
  });

  describe('RFC-sensitive invariants', () => {
    it('defaults type to about:blank when not set', () => {
      const factory = createFactory();
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.type).toBe('about:blank');
    });

    it('uses HTTP reason phrase as title when type is about:blank', () => {
      const factory = createFactory();
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.title).toBe('Not Found');
    });

    it('body.status matches returned transport status', () => {
      const factory = createFactory();
      const { status, body } = factory.create(new ForbiddenException(), mockRequest);
      expect(body.status).toBe(status);
      expect(status).toBe(403);
    });

    it('extension members from exceptionMapper do not overwrite core fields', () => {
      const factory = createFactory({
        exceptionMapper: () => ({
          status: 422,
          title: 'Custom Title',
          detail: 'Custom detail',
          customField: 'custom-value',
        }),
      });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.type).toBe('about:blank');
      expect(body.title).toBe('Custom Title');
      expect(body.status).toBe(422);
      expect(body.detail).toBe('Custom detail');
      expect(body.customField).toBe('custom-value');
    });
  });

  describe('detail derivation', () => {
    it('uses string response as detail', () => {
      const factory = createFactory();
      const exception = new HttpException('Raw string error', 400);
      const { body } = factory.create(exception, mockRequest);
      expect(body.detail).toBe('Raw string error');
    });

    it('extracts message string from object response', () => {
      const factory = createFactory();
      const exception = new HttpException({ message: 'Structured error' }, 400);
      const { body } = factory.create(exception, mockRequest);
      expect(body.detail).toBe('Structured error');
    });

    it('omits detail when object response has no string message', () => {
      const factory = createFactory();
      const exception = new HttpException({ error: 'no message key' }, 400);
      const { body } = factory.create(exception, mockRequest);
      expect(body.detail).toBeUndefined();
    });

    it('omits detail when message is an empty string', () => {
      const factory = createFactory();
      const exception = new HttpException({ message: '' }, 400);
      const { body } = factory.create(exception, mockRequest);
      expect(body.detail).toBeUndefined();
    });

    it('joins a string[] message into a single detail string', () => {
      const factory = createFactory();
      const exception = new ConflictException({ message: ['a conflict', 'another conflict'] });
      const { body } = factory.create(exception, mockRequest);
      expect(body.detail).toBe('a conflict; another conflict');
    });

    it('omits detail when a joined string[] message equals the default status phrase', () => {
      const factory = createFactory();
      const exception = new ConflictException({ message: ['Conflict'] });
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(409);
      expect(body.detail).toBeUndefined();
    });
  });

  describe('typeBaseUri', () => {
    it('generates type URI with slug when typeBaseUri is configured', () => {
      const factory = createFactory({ typeBaseUri: 'https://api.example.com/problems' });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.type).toBe('https://api.example.com/problems/not-found');
    });

    it('strips trailing slash from typeBaseUri', () => {
      const factory = createFactory({ typeBaseUri: 'https://api.example.com/problems/' });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.type).toBe('https://api.example.com/problems/not-found');
    });

    it('passes through user-supplied absolute URI from mapper', () => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({
          type: 'https://custom.example.com/my-type',
          status: 400,
        }),
      });
      const { body } = factory.create(new BadRequestException(), mockRequest);
      expect(body.type).toBe('https://custom.example.com/my-type');
    });

    it('passes through about:blank from mapper', () => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({
          type: 'about:blank',
          status: 400,
        }),
      });
      const { body } = factory.create(new BadRequestException(), mockRequest);
      expect(body.type).toBe('about:blank');
    });

    it('expands bare slug with typeBaseUri', () => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({
          type: 'custom-problem',
          status: 400,
        }),
      });
      const { body } = factory.create(new BadRequestException(), mockRequest);
      expect(body.type).toBe('https://api.example.com/problems/custom-problem');
    });

    it('generates internal-server-error slug for 500', () => {
      const factory = createFactory({ typeBaseUri: 'https://api.example.com/problems' });
      const { body } = factory.create(new InternalServerErrorException(), mockRequest);
      expect(body.type).toBe('https://api.example.com/problems/internal-server-error');
    });

    it('passes through urn: URI references without rewriting', () => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({
          type: 'urn:problem:quota-exceeded',
          status: 429,
        }),
      });
      const { body } = factory.create(new HttpException('quota', 429), mockRequest);
      expect(body.type).toBe('urn:problem:quota-exceeded');
    });

    it('passes through mailto: URI references without rewriting', () => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({
          type: 'mailto:support@example.com',
          status: 400,
        }),
      });
      const { body } = factory.create(new BadRequestException(), mockRequest);
      expect(body.type).toBe('mailto:support@example.com');
    });

    it('passes bare slug through unchanged when no typeBaseUri is configured', () => {
      const factory = createFactory({
        exceptionMapper: () => ({ type: 'custom-problem', status: 400 }),
      });
      const { body } = factory.create(new BadRequestException(), mockRequest);
      expect(body.type).toBe('custom-problem');
    });
  });

  describe('instanceStrategy', () => {
    it('omits instance by default (none)', () => {
      const factory = createFactory();
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.instance).toBeUndefined();
    });

    it('uses request URL path for request-uri strategy', () => {
      const factory = createFactory({ instanceStrategy: 'request-uri' });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.instance).toBe('/api/users/42');
    });

    it('strips the query string for request-uri strategy', () => {
      const factory = createFactory({ instanceStrategy: 'request-uri' });
      const { body } = factory.create(new NotFoundException(), {
        url: '/api/users?token=secret',
        method: 'GET',
      });
      expect(body.instance).toBe('/api/users');
      expect(JSON.stringify(body)).not.toContain('secret');
    });

    // RFC 9457 §3.1.4 resolves a relative `instance` against the document's
    // base URI, so the client-chosen request target must come out as a
    // path-absolute reference that cannot point at another origin.
    describe('request-uri keeps instance on the same origin', () => {
      const instanceFor = (url: string) =>
        createFactory({ instanceStrategy: 'request-uri' }).create(new NotFoundException(), {
          url,
          method: 'GET',
        }).body.instance;

      it.each([
        ['a network-path target', '//attacker.example/users/999', '/attacker.example/users/999'],
        ['three leading slashes', '///attacker.example/x', '/attacker.example/x'],
        ['a backslash browsers treat as a slash', '/\\attacker.example/x', '/attacker.example/x'],
        ['mixed leading separators', '\\/attacker.example/x', '/attacker.example/x'],
        ['an absolute-form target', 'http://attacker.example/x?y=1', '/x'],
        ['an absolute-form target with no path', 'https://attacker.example', '/'],
        ['a fragment', '/api/users/42#frag', '/api/users/42'],
        ['a fragment after a query', '/api/users?token=s#frag', '/api/users'],
      ])('normalizes %s', (_label, url, expected) => {
        expect(instanceFor(url)).toBe(expected);
      });

      it.each([
        ['the asterisk-form target', '*'],
        ['a non-hierarchical URI', 'javascript:alert(1)'],
        ['an empty target', ''],
      ])('omits instance for %s', (_label, url) => {
        expect(instanceFor(url)).toBeUndefined();
      });

      it('leaves an ordinary path untouched, percent-encoding included', () => {
        expect(instanceFor('/api/users/J%C3%BCrgen/orders')).toBe('/api/users/J%C3%BCrgen/orders');
      });

      it('normalizes originalUrl too', () => {
        const { body } = createFactory({ instanceStrategy: 'request-uri' }).create(
          new NotFoundException(),
          { url: '/x', originalUrl: '//attacker.example/x', method: 'GET' },
        );
        expect(body.instance).toBe('/attacker.example/x');
      });

      // WHATWG URL parsers delete tab/LF/CR anywhere and trim leading C0
      // controls and spaces, so those characters must not be able to hide a
      // second leading separator from the collapse above.
      it.each([
        ['a tab between slashes', '/\t/attacker.example/x'],
        ['a newline between slashes', '/\n/attacker.example/x'],
        ['CRLF between slashes', '/\r\n/attacker.example/x'],
        ['a leading tab', '\t//attacker.example/x'],
        ['a leading space', ' //attacker.example/x'],
        ['a leading NUL', '\u0000//attacker.example/x'],
        ['tabs inside the authority-looking part', '/\t\\\t/attacker.example/x'],
        ['a tab in a scheme', 'ht\ttp://attacker.example/x'],
      ])('keeps instance on the same origin with %s', (_label, url) => {
        const instance = instanceFor(url);
        const base = 'https://api.example.com/problems/';
        if (instance !== undefined) {
          expect(instance.startsWith('/')).toBe(true);
          expect(new URL(instance, base).origin).toBe('https://api.example.com');
        }
        expect(instance).not.toMatch(/[\t\n\r]/);
      });

      it('reports the path a tab-split target names once the tab is removed', () => {
        expect(instanceFor('/\t/attacker.example/x')).toBe('/attacker.example/x');
      });
    });

    it('generates urn:uuid for uuid strategy', () => {
      const factory = createFactory({ instanceStrategy: 'uuid' });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.instance).toMatch(
        /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    it('calls custom function with request and exception', () => {
      const customFn = vi.fn().mockReturnValue('custom-instance-id');
      const factory = createFactory({ instanceStrategy: customFn });
      const exception = new NotFoundException();
      const { body } = factory.create(exception, mockRequest);
      expect(body.instance).toBe('custom-instance-id');
      expect(customFn).toHaveBeenCalledWith(mockRequest, exception);
    });

    it('omits instance when custom function returns undefined', () => {
      const factory = createFactory({ instanceStrategy: () => undefined });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.instance).toBeUndefined();
    });
  });

  describe('exceptionMapper', () => {
    it('uses mapper result when it returns a ProblemDetail', () => {
      const factory = createFactory({
        exceptionMapper: (_exception) => ({
          type: 'https://example.com/custom',
          title: 'Custom Problem',
          status: 422,
          detail: 'Mapper handled this',
        }),
      });
      const { status, body } = factory.create(new BadRequestException(), mockRequest);
      expect(status).toBe(422);
      expect(body.type).toBe('https://example.com/custom');
      expect(body.title).toBe('Custom Problem');
      expect(body.detail).toBe('Mapper handled this');
    });

    it('falls through to next step when mapper returns null', () => {
      const factory = createFactory({
        exceptionMapper: () => null,
      });
      const { status, body } = factory.create(new NotFoundException('test'), mockRequest);
      expect(status).toBe(404);
      expect(body.title).toBe('Not Found');
    });

    it('handles partial mapper output without status — infers from exception', () => {
      const factory = createFactory({
        exceptionMapper: () => ({
          title: 'Partial Response',
          detail: 'No status provided',
        }),
      });
      const { status, body } = factory.create(new ForbiddenException(), mockRequest);
      expect(status).toBe(403);
      expect(body.status).toBe(403);
      expect(body.title).toBe('Partial Response');
    });

    it('does not mutate the object returned by the mapper', () => {
      const sharedResult = Object.freeze({
        type: 'https://example.com/shared',
        status: 422,
        title: 'Shared',
      });
      const factory = createFactory({
        exceptionMapper: () => sharedResult,
      });
      // Should not throw even though the returned object is frozen
      expect(() => factory.create(new BadRequestException(), mockRequest)).not.toThrow();
    });

    it('handles mapper with extension members', () => {
      const factory = createFactory({
        exceptionMapper: () => ({
          status: 409,
          title: 'Conflict',
          retryAfter: 30,
          conflictingResource: '/api/items/5',
        }),
      });
      const { body } = factory.create(new HttpException('conflict', 409), mockRequest);
      expect(body.retryAfter).toBe(30);
      expect(body.conflictingResource).toBe('/api/items/5');
    });

    it('falls back to 500 when mapper status is out of range and exception is not HttpException', () => {
      const factory = createFactory({
        catchAllExceptions: true,
        exceptionMapper: () => ({ title: 'Weird', status: 99 }),
      });
      const { status, body } = factory.create(new Error('boom'), mockRequest);
      expect(status).toBe(500);
      expect(body.status).toBe(500);
    });
  });

  describe('@ProblemType decorator resolution', () => {
    it('uses decorator metadata as template and fills detail from exception', () => {
      @ProblemType({
        type: 'https://example.com/insufficient-funds',
        title: 'Insufficient Funds',
        status: 422,
      })
      class InsufficientFundsException extends HttpException {
        constructor() {
          super('Balance too low', 422);
        }
      }

      const factory = createFactory();
      const { status, body } = factory.create(new InsufficientFundsException(), mockRequest);
      expect(status).toBe(422);
      expect(body.type).toBe('https://example.com/insufficient-funds');
      expect(body.title).toBe('Insufficient Funds');
      expect(body.detail).toBe('Balance too low');
    });

    it('inherits parent metadata when child is undecorated', () => {
      @ProblemType({ type: 'https://example.com/base-error', status: 400 })
      class BaseException extends HttpException {
        constructor(msg: string) {
          super(msg, 400);
        }
      }

      class SpecificException extends BaseException {
        constructor() {
          super('Specific error occurred');
        }
      }

      const factory = createFactory();
      const { body } = factory.create(new SpecificException(), mockRequest);
      expect(body.type).toBe('https://example.com/base-error');
      expect(body.detail).toBe('Specific error occurred');
    });

    it('child decorator fully overrides parent', () => {
      @ProblemType({ type: 'https://example.com/parent', title: 'Parent', status: 400 })
      class ParentException extends HttpException {
        constructor() {
          super('parent', 400);
        }
      }

      @ProblemType({ type: 'https://example.com/child', status: 422 })
      class ChildException extends ParentException {
        constructor() {
          super();
        }
      }

      const factory = createFactory();
      const { status, body } = factory.create(new ChildException(), mockRequest);
      expect(status).toBe(422);
      expect(body.type).toBe('https://example.com/child');
      expect(body.title).not.toBe('Parent');
    });

    it('decorated template with missing status infers from HttpException', () => {
      @ProblemType({ type: 'https://example.com/no-status', title: 'No Status' })
      class NoStatusException extends HttpException {
        constructor() {
          super('no status', 418);
        }
      }

      const factory = createFactory();
      const { status } = factory.create(new NoStatusException(), mockRequest);
      expect(status).toBe(418);
    });

    it('omits the message of a @ProblemType-decorated plain Error at a 5xx status', () => {
      @ProblemType({ type: 'https://example.com/db-error', title: 'DB Error', status: 503 })
      class DbError extends Error {
        constructor() {
          super('connection refused');
        }
      }
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create(new DbError(), mockRequest);
      expect(status).toBe(503);
      expect(body.detail).toBeUndefined();
    });
  });

  describe('validation handling', () => {
    it('maps Tier 1 validation (flattened string array) to problem details', () => {
      const factory = createFactory();
      const exception = new BadRequestException({
        message: ['email must be an email', 'age must not be less than 0'],
        error: 'Bad Request',
      });
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.type).toBe('about:blank');
      expect(body.title).toBe('Bad Request');
      expect(body.detail).toBe('Request validation failed');
      expect(body.errors).toEqual(['email must be an email', 'age must not be less than 0']);
    });

    it('maps Tier 1 validation at a custom errorHttpStatusCode when declared in validationStatuses', () => {
      const factory = createFactory({ validationStatuses: [400, 422] });
      const exception = new UnprocessableEntityException({
        message: ['email must be an email'],
        error: 'Unprocessable Entity',
      });
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(422);
      expect(body.title).toBe('Unprocessable Entity');
      expect(body.detail).toBe('Request validation failed');
      expect(body.errors).toEqual(['email must be an email']);
    });

    it('does not classify undeclared statuses as validation — messages survive in detail', () => {
      // Default validationStatuses is [400]: a 422 ValidationPipe shape falls
      // through to default HttpException handling with the messages joined.
      const factory = createFactory();
      const exception = new UnprocessableEntityException({
        message: ['email must be an email', 'age must not be less than 0'],
        error: 'Unprocessable Entity',
      });
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(422);
      expect(body.title).toBe('Unprocessable Entity');
      expect(body.detail).toBe('email must be an email; age must not be less than 0');
      expect(body.errors).toBeUndefined();
    });

    it('does not misclassify business 4xx array-constructor exceptions as validation', () => {
      // new ConflictException([...]) auto-produces { message: [...], error: 'Conflict' } —
      // the same shape as ValidationPipe output. The allow-list keeps it out of
      // validation handling (409 is not a declared validation status).
      const factory = createFactory({
        validationStatuses: [400, 422],
        validationExceptionMapper: (messages, _request, status) => ({
          status,
          title: 'Validation Failed',
          violations: messages,
        }),
      });
      const exception = new ConflictException(['order already shipped', 'cannot cancel']);
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(409);
      expect(body.title).toBe('Conflict');
      expect(body.detail).toBe('order already shipped; cannot cancel');
      expect(body.violations).toBeUndefined();
    });

    it('passes the detected status to validationExceptionMapper', () => {
      const mapper = vi.fn((messages: string[], _request: unknown, status: number) => ({
        status,
        title: 'Validation Failed',
        violations: messages,
      }));
      const factory = createFactory({
        validationStatuses: [400, 422],
        validationExceptionMapper: mapper,
      });
      const exception = new UnprocessableEntityException({
        message: ['email must be an email'],
        error: 'Unprocessable Entity',
      });
      const { status, body } = factory.create(exception, mockRequest);
      expect(mapper).toHaveBeenCalledWith(['email must be an email'], mockRequest, 422);
      expect(status).toBe(422);
      expect(body.violations).toEqual(['email must be an email']);
    });

    it('matches the status phrase case-insensitively (418 teapot casing)', () => {
      // Nest's phrase for 418 is "I'm a teapot" while Node's STATUS_CODES has
      // "I'm a Teapot" — detection must not be defeated by the casing mismatch.
      const factory = createFactory({ validationStatuses: [418] });
      const exception = new HttpException(
        { message: ['short and stout'], error: "I'm a teapot", statusCode: 418 },
        418,
      );
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(418);
      expect(body.detail).toBe('Request validation failed');
      expect(body.errors).toEqual(['short and stout']);
    });

    it('maps Tier 2 validation (Rfc9457ValidationException) to structured output', () => {
      const factory = createFactory();
      const errors = [
        Object.assign(new ValidationError(), {
          property: 'email',
          constraints: { isEmail: 'email must be an email' },
        }),
        Object.assign(new ValidationError(), {
          property: 'age',
          constraints: { min: 'age must not be less than 0' },
        }),
      ];
      const exception = new Rfc9457ValidationException(errors);
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.detail).toBe('Request validation failed');
      expect(body.errors).toEqual([
        { property: 'email', constraints: { isEmail: 'email must be an email' } },
        { property: 'age', constraints: { min: 'age must not be less than 0' } },
      ]);
    });

    // `unknown[]` is compile-time only: untyped code (an ajv/joi adapter, a
    // `catch (e: any)` rethrow) can hand the constructor anything. The intended
    // 400 must survive rather than a TypeError escaping the filter.
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a plain object', { property: 'email' }],
      ['a string', 'email is invalid'],
    ])('keeps the Tier 2 status when validationErrors is %s', (_label, value) => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const factory = createFactory();
        const exception = new Rfc9457ValidationException(value as unknown as unknown[], 422);
        const { status, body } = factory.create(exception, mockRequest);
        expect(status).toBe(422);
        expect(body.detail).toBe('Request validation failed');
        expect(body.errors).toEqual([]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('validationErrors is not an array'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('preserves nested children arrays in Tier 2 (not flattened to dotted paths)', () => {
      const factory = createFactory();
      const childError = Object.assign(new ValidationError(), {
        property: 'zip',
        constraints: { isPostalCode: 'zip must be a postal code' },
        children: [],
      });
      const parentError = Object.assign(new ValidationError(), {
        property: 'address',
        children: [childError],
      });
      const exception = new Rfc9457ValidationException([parentError]);
      const { body } = factory.create(exception, mockRequest);
      // Nested errors use children arrays, preserving the class-validator tree structure.
      // This is intentional: we do NOT flatten to dotted paths like "address.zip".
      expect(body.errors).toEqual([
        {
          property: 'address',
          children: [
            { property: 'zip', constraints: { isPostalCode: 'zip must be a postal code' } },
          ],
        },
      ]);
    });

    it('uses custom validationExceptionMapper for Tier 1', () => {
      const factory = createFactory({
        validationExceptionMapper: (messages) => ({
          status: 400,
          title: 'Validation Failed',
          detail: messages.join('; '),
        }),
      });
      const exception = new BadRequestException({
        message: ['field1 error', 'field2 error'],
        error: 'Bad Request',
      });
      const { body } = factory.create(exception, mockRequest);
      expect(body.title).toBe('Validation Failed');
      expect(body.detail).toBe('field1 error; field2 error');
      expect(body.errors).toBeUndefined();
    });

    it('does not misclassify business 400 with string array as validation', () => {
      const factory = createFactory();
      const exception = new BadRequestException({
        message: ['unsupported foo', 'unsupported bar'],
        // No error: 'Bad Request' field — this is a business error, not ValidationPipe output
      });
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      // Should NOT produce "Request validation failed" or an errors array
      expect(body.detail).not.toBe('Request validation failed');
      expect(body.errors).toBeUndefined();
    });

    it('exceptionMapper overrides Tier 2 validation', () => {
      const factory = createFactory({
        exceptionMapper: (exception) => {
          if (exception instanceof Rfc9457ValidationException) {
            return { status: 400, title: 'Mapper Wins', detail: 'Overridden' };
          }
          return null;
        },
      });
      const exception = new Rfc9457ValidationException([]);
      const { body } = factory.create(exception, mockRequest);
      expect(body.title).toBe('Mapper Wins');
    });

    it('does not mutate the object returned by validationExceptionMapper', () => {
      const shared = Object.freeze({ status: 400, title: 'Validation Failed' });
      const factory = createFactory({ validationExceptionMapper: () => shared });
      const exception = new BadRequestException({ message: ['x'], error: 'Bad Request' });
      expect(() => factory.create(exception, mockRequest)).not.toThrow();
    });
  });

  describe('Tier 2 malformed validation errors', () => {
    it('skips null, primitive, and string entries instead of crashing', () => {
      const factory = createFactory();
      const exception = new Rfc9457ValidationException([null, 42, 'oops', undefined]);
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.errors).toEqual([]);
    });

    it('drops object entries with nothing salvageable (no property, no string constraints)', () => {
      const factory = createFactory();
      const exception = new Rfc9457ValidationException([
        { constraints: { bogus: 123 } },
        { property: 42 },
        {},
      ]);
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.errors).toEqual([]);
    });

    it('drops non-string constraint values and non-array children', () => {
      const factory = createFactory();
      const exception = new Rfc9457ValidationException([
        {
          property: 'email',
          constraints: { isEmail: 'must be an email', bogus: 123 },
          children: 'not-an-array',
        },
      ]);
      const { body } = factory.create(exception, mockRequest);
      expect(body.errors).toEqual([
        { property: 'email', constraints: { isEmail: 'must be an email' } },
      ]);
    });

    it('breaks cycles in children without infinite recursion', () => {
      const factory = createFactory();
      const cyclic: any = { property: 'a', constraints: { isDefined: 'a required' }, children: [] };
      cyclic.children.push(cyclic);
      const exception = new Rfc9457ValidationException([cyclic]);
      const { body } = factory.create(exception, mockRequest);
      expect(body.errors).toEqual([{ property: 'a', constraints: { isDefined: 'a required' } }]);
    });

    it('still flattens valid class-validator errors with nested children', () => {
      const factory = createFactory();
      const child = { property: 'street', constraints: { isString: 'street must be a string' } };
      const parent = { property: 'address', children: [child] };
      const exception = new Rfc9457ValidationException([parent]);
      const { body } = factory.create(exception, mockRequest);
      expect(body.errors).toEqual([
        {
          property: 'address',
          children: [{ property: 'street', constraints: { isString: 'street must be a string' } }],
        },
      ]);
    });
  });

  describe('edge-case branches', () => {
    it('works when constructed without options (default parameter)', () => {
      const factory = new ProblemDetailsFactory();
      const { status, body } = factory.create(new NotFoundException('gone'), mockRequest);
      expect(status).toBe(404);
      expect(body.type).toBe('about:blank');
      expect(body.detail).toBe('gone');
    });

    it('handles thrown objects with no constructor (null prototype)', () => {
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create(Object.create(null), mockRequest);
      expect(status).toBe(500);
      expect(body.title).toBe('Internal Server Error');
    });

    it('omits detail for a decorated plain Error with an empty message', () => {
      @ProblemType({ type: 'https://example.com/silent', title: 'Silent', status: 502 })
      class SilentError extends Error {
        constructor() {
          super('');
        }
      }
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create(new SilentError(), mockRequest);
      expect(status).toBe(502);
      expect(body.title).toBe('Silent');
      expect(body.detail).toBeUndefined();
    });

    it('omits detail for a decorated non-Error object', () => {
      @ProblemType({ type: 'https://example.com/weird', title: 'Weird', status: 500 })
      class WeirdThrowable {}
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create(new WeirdThrowable(), mockRequest);
      expect(status).toBe(500);
      expect(body.type).toBe('https://example.com/weird');
      expect(body.detail).toBeUndefined();
    });

    it('falls back to "Unknown Error" title for a non-standard HttpException status', () => {
      const factory = createFactory();
      const { status, body } = factory.create(new HttpException('odd', 599), mockRequest);
      expect(status).toBe(599);
      expect(body.title).toBe('Unknown Error');
      expect(body.detail).toBe('odd');
    });

    it('fills "Unknown Error" title and unknown-error slug when mapper returns a bare non-standard status', () => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({ status: 599 }),
      });
      const { status, body } = factory.create(new NotFoundException(), mockRequest);
      expect(status).toBe(599);
      expect(body.title).toBe('Unknown Error');
      expect(body.type).toBe('https://api.example.com/problems/unknown-error');
    });

    it('omits instance for an unrecognized instanceStrategy value', () => {
      const factory = createFactory({ instanceStrategy: 'bogus' as any });
      const { body } = factory.create(new NotFoundException(), mockRequest);
      expect(body.instance).toBeUndefined();
    });

    it('omits detail when a string response equals the default status phrase', () => {
      const factory = createFactory();
      const { body } = factory.create(new HttpException('Forbidden', 403), mockRequest);
      expect(body.detail).toBeUndefined();
      expect(body.title).toBe('Forbidden');
    });

    it('omits detail for a null exception response', () => {
      const factory = createFactory();
      const { status, body } = factory.create(new HttpException(null as any, 400), mockRequest);
      expect(status).toBe(400);
      expect(body.detail).toBeUndefined();
    });
  });

  describe('adapter-generated HTTP errors (http-errors and Fastify)', () => {
    // Mirrors what the `http-errors` package builds for Express's body parser:
    // an Error carrying `status`, `statusCode`, and a boolean `expose` flag that
    // says whether the message is safe to show the client.
    function httpError(statusCode: number, message: string, expose = statusCode < 500) {
      return Object.assign(new Error(message), {
        status: statusCode,
        statusCode,
        expose,
        type: 'entity.too.large',
      });
    }

    it('preserves the status of an http-errors 413 instead of producing a 500', () => {
      const factory = createFactory();
      const { status, body } = factory.create(
        httpError(413, 'request entity too large'),
        mockRequest,
      );
      expect(status).toBe(413);
      expect(body).toEqual({
        type: 'about:blank',
        title: 'Payload Too Large',
        status: 413,
        detail: 'request entity too large',
      });
    });

    it('omits detail when the error is not marked as exposable', () => {
      const factory = createFactory();
      const { status, body } = factory.create(
        httpError(400, 'internal parser state', false),
        mockRequest,
      );
      expect(status).toBe(400);
      expect(body.detail).toBeUndefined();
    });

    it('omits detail for a 5xx http-errors error', () => {
      const factory = createFactory();
      const { status, body } = factory.create(
        httpError(503, 'upstream pool exhausted'),
        mockRequest,
      );
      expect(status).toBe(503);
      expect(body.detail).toBeUndefined();
    });

    it('ignores a statusCode outside the error range', () => {
      const factory = createFactory();
      const { status, body } = factory.create(httpError(302, 'moved', true), mockRequest);
      expect(status).toBe(500);
      expect(body.detail).toBeUndefined();
    });

    it('preserves the status of a Fastify body-limit error (Fastify 4, NestJS 10)', () => {
      // @fastify/error instances carry an FST_ code and statusCode, no `expose`.
      const factory = createFactory();
      const fastifyError = Object.assign(new Error('Request body is too large'), {
        name: 'FastifyError',
        code: 'FST_ERR_CTP_BODY_TOO_LARGE',
        statusCode: 413,
      });
      const { status, body } = factory.create(fastifyError, mockRequest);
      expect(status).toBe(413);
      expect(body.detail).toBe('Request body is too large');
    });

    it('omits detail for a 5xx Fastify error', () => {
      const factory = createFactory();
      const fastifyError = Object.assign(new Error('internal plugin state'), {
        code: 'FST_ERR_SOMETHING',
        statusCode: 500,
      });
      const { status, body } = factory.create(fastifyError, mockRequest);
      expect(status).toBe(500);
      expect(body.detail).toBeUndefined();
    });

    it('does not treat an arbitrary error with a statusCode as an HTTP error', () => {
      // e.g. an SDK error reporting a downstream 404: without http-errors'
      // `expose` flag it is an internal failure, not a client error.
      const factory = createFactory();
      const sdkError = Object.assign(new Error('The specified key does not exist.'), {
        statusCode: 404,
        code: 'NoSuchKey',
      });
      const { status, body } = factory.create(sdkError, mockRequest);
      expect(status).toBe(500);
      expect(body.detail).toBeUndefined();
    });
  });

  describe('status clamping', () => {
    let loggerWarnSpy: MockInstance;

    beforeEach(() => {
      loggerWarnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerWarnSpy.mockRestore();
    });

    it('ignores a mapper-supplied 200 and falls back to the exception status', () => {
      const factory = createFactory({
        exceptionMapper: () => ({ status: 200, title: 'Oops, config typo' }),
      });
      const { status, body } = factory.create(new NotFoundException(), mockRequest);
      expect(status).toBe(404);
      expect(body.status).toBe(404);
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('200'));
    });

    it('ignores a mapper-supplied 302 and falls back to 500 for non-HTTP exceptions', () => {
      const factory = createFactory({
        exceptionMapper: () => ({ status: 302, title: 'Redirect?' }),
      });
      const { status } = factory.create(new Error('boom'), mockRequest);
      expect(status).toBe(500);
    });

    it('still accepts valid 4xx/5xx statuses from mappers', () => {
      const factory = createFactory({
        exceptionMapper: () => ({ status: 503, title: 'Service Unavailable' }),
      });
      const { status } = factory.create(new Error('boom'), mockRequest);
      expect(status).toBe(503);
      expect(loggerWarnSpy).not.toHaveBeenCalled();
    });

    it('clamps an out-of-range HttpException status to 500', () => {
      // A problem document is an error response (RFC 9457 s3), so the factory
      // never returns a non-error status: 302 is clamped and reported. The
      // filter delegates such exceptions to Nest before they reach the factory
      // (see the exception-filter spec); this covers direct factory calls,
      // where returning something is mandatory.
      const factory = createFactory();
      const { status, body } = factory.create(new HttpException('redirect-ish', 302), mockRequest);
      expect(status).toBe(500);
      expect(body.status).toBe(500);
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('302'));
    });

    it('warns once when only the exception carries the out-of-range status', () => {
      // A mapper that supplies no status at all: resolveStatus falls through to
      // the exception's own 304, which is clamped. The warning must still fire,
      // since nothing else would mention the substitution.
      const factory = createFactory({ exceptionMapper: () => ({ title: 'No status here' }) });
      const { status } = factory.create(new HttpException('nope', 304), mockRequest);
      expect(status).toBe(500);
      expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('304'));
    });

    it('clamps a non-integer HttpException status', () => {
      const factory = createFactory();
      const { status } = factory.create(new HttpException('weird', 4.5), mockRequest);
      expect(status).toBe(500);
    });
  });

  describe('unknown exception fallback', () => {
    it('produces generic 500 for non-HttpException (catch-all mode)', () => {
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create(new TypeError('Oops'), mockRequest);
      expect(status).toBe(500);
      expect(body.type).toBe('about:blank');
      expect(body.title).toBe('Internal Server Error');
      expect(body.detail).toBeUndefined();
      expect(body.instance).toBeUndefined();
    });

    it('does not leak stack trace or error message in catch-all fallback', () => {
      const factory = createFactory({ catchAllExceptions: true });
      const error = new Error('secret database password exposed');
      const { body } = factory.create(error, mockRequest);
      expect(JSON.stringify(body)).not.toContain('secret');
      expect(JSON.stringify(body)).not.toContain('password');
      expect(body.detail).toBeUndefined();
    });

    it('handles arbitrary object thrown', () => {
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create({ weird: 'object' }, mockRequest);
      expect(status).toBe(500);
      expect(body.title).toBe('Internal Server Error');
      expect(body.detail).toBeUndefined();
    });

    it('handles string thrown', () => {
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create('string error', mockRequest);
      expect(status).toBe(500);
      expect(body.title).toBe('Internal Server Error');
      expect(body.detail).toBeUndefined();
    });

    it('handles null thrown', () => {
      const factory = createFactory({ catchAllExceptions: true });
      const { status, body } = factory.create(null, mockRequest);
      expect(status).toBe(500);
      expect(body.title).toBe('Internal Server Error');
    });

    it('uses typeBaseUri slug for unknown exception in catch-all', () => {
      const factory = createFactory({
        catchAllExceptions: true,
        typeBaseUri: 'https://api.example.com/problems',
      });
      const { body } = factory.create(new Error('fail'), mockRequest);
      expect(body.type).toBe('https://api.example.com/problems/internal-server-error');
    });
  });

  describe('precedence order', () => {
    it('exceptionMapper wins over @ProblemType decorator', () => {
      @ProblemType({ type: 'https://example.com/decorated', status: 400 })
      class DecoratedException extends HttpException {
        constructor() {
          super('decorated', 400);
        }
      }

      const factory = createFactory({
        exceptionMapper: () => ({
          type: 'https://example.com/mapper-wins',
          status: 409,
          title: 'Mapper Priority',
        }),
      });
      const { status, body } = factory.create(new DecoratedException(), mockRequest);
      expect(status).toBe(409);
      expect(body.type).toBe('https://example.com/mapper-wins');
    });

    it('@ProblemType decorator wins over default HttpException mapping', () => {
      @ProblemType({ type: 'https://example.com/custom-404', title: 'Custom Not Found' })
      class CustomNotFoundException extends HttpException {
        constructor() {
          super('custom', 404);
        }
      }

      const factory = createFactory();
      const { body } = factory.create(new CustomNotFoundException(), mockRequest);
      expect(body.type).toBe('https://example.com/custom-404');
      expect(body.title).toBe('Custom Not Found');
    });

    it('@ProblemType decorator wins over validation handling', () => {
      @ProblemType({ type: 'https://example.com/custom-validation', status: 400 })
      class CustomValidationException extends BadRequestException {
        constructor() {
          super({ message: ['error1', 'error2'], error: 'Bad Request' });
        }
      }

      const factory = createFactory();
      const { body } = factory.create(new CustomValidationException(), mockRequest);
      expect(body.type).toBe('https://example.com/custom-validation');
      expect(body.errors).toBeUndefined();
    });
  });

  describe('callback containment', () => {
    let loggerErrorSpy: MockInstance;

    beforeEach(() => {
      loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerErrorSpy.mockRestore();
    });

    it('create() falls through to standard resolution when exceptionMapper throws', () => {
      const factory = createFactory({
        exceptionMapper: () => {
          throw new Error('mapper bug');
        },
      });
      const { status, body } = factory.create(
        new NotFoundException('User 42 not found'),
        mockRequest,
      );
      expect(status).toBe(404);
      expect(body.detail).toBe('User 42 not found');
      expect(loggerErrorSpy).toHaveBeenCalled();
    });

    it('omits instance when a custom instanceStrategy throws', () => {
      const factory = createFactory({
        instanceStrategy: () => {
          throw new Error('strategy bug');
        },
      });
      const { status, body } = factory.create(new NotFoundException('nope'), mockRequest);
      expect(status).toBe(404);
      expect(body.instance).toBeUndefined();
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('instanceStrategy'),
        expect.any(String),
      );
    });

    it('falls back to the default Tier 1 validation body when validationExceptionMapper throws', () => {
      const factory = createFactory({
        validationExceptionMapper: () => {
          throw new Error('validation mapper bug');
        },
      });
      // Simulate ValidationPipe default output: BadRequestException with
      // { message: string[], error: 'Bad Request' }.
      const exception = new BadRequestException(['email must be an email']);
      const { status, body } = factory.create(exception, mockRequest);
      expect(status).toBe(400);
      expect(body.detail).toBe('Request validation failed');
      expect(body.errors).toEqual(['email must be an email']);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('validationExceptionMapper'),
        expect.any(String),
      );
    });

    it('logs with an undefined trace slot when callbacks throw non-Error values', () => {
      const mapperFactory = createFactory({
        exceptionMapper: () => {
          // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a mapper throwing a string
          throw 'mapper string bug';
        },
      });
      expect(mapperFactory.create(new NotFoundException('nope'), mockRequest).status).toBe(404);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('exceptionMapper threw'),
        undefined,
      );

      const strategyFactory = createFactory({
        instanceStrategy: () => {
          // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: an instance strategy throwing a string
          throw 'strategy string bug';
        },
      });
      const { body } = strategyFactory.create(new NotFoundException('nope'), mockRequest);
      expect(body.instance).toBeUndefined();
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('instanceStrategy'),
        undefined,
      );

      const validationFactory = createFactory({
        validationExceptionMapper: () => {
          // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: a validation mapper throwing a string
          throw 'validation string bug';
        },
      });
      const result = validationFactory.create(
        new BadRequestException(['email must be an email']),
        mockRequest,
      );
      expect(result.body.errors).toEqual(['email must be an email']);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('validationExceptionMapper'),
        undefined,
      );
    });
  });

  describe('suppress5xxDetail', () => {
    it('strips detail from 5xx responses when enabled', () => {
      const factory = createFactory({ suppress5xxDetail: true });
      const { status, body } = factory.create(
        new InternalServerErrorException('database authentication failed'),
        mockRequest,
      );
      expect(status).toBe(500);
      expect(body.detail).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('database authentication failed');
    });

    it('keeps detail on 4xx responses when enabled', () => {
      const factory = createFactory({ suppress5xxDetail: true });
      const { body } = factory.create(new NotFoundException('User 42 not found'), mockRequest);
      expect(body.detail).toBe('User 42 not found');
    });

    it('strips mapper-provided detail on 5xx too (blunt by design)', () => {
      const factory = createFactory({
        suppress5xxDetail: true,
        exceptionMapper: () => ({ status: 503, title: 'Down', detail: 'try later' }),
      });
      const { body } = factory.create(new Error('boom'), mockRequest);
      expect(body.detail).toBeUndefined();
    });

    it('is off by default, preserving NestJS semantics', () => {
      const factory = createFactory();
      const { body } = factory.create(new InternalServerErrorException('DB down'), mockRequest);
      expect(body.detail).toBe('DB down');
    });
  });
  describe('request-uri instance strategy and Express mount points', () => {
    it('prefers originalUrl over the router-rewritten url', () => {
      const factory = createFactory({ instanceStrategy: 'request-uri' });
      // Inside a mounted Express router, `url` is rewritten relative to the
      // mount point; `originalUrl` is the path the client actually requested.
      const { body } = factory.create(new NotFoundException(), {
        url: '/42',
        originalUrl: '/api/users/42',
        method: 'GET',
      });
      expect(body.instance).toBe('/api/users/42');
    });

    it('strips the query string from originalUrl too', () => {
      const factory = createFactory({ instanceStrategy: 'request-uri' });
      const { body } = factory.create(new NotFoundException(), {
        url: '/42?token=secret',
        originalUrl: '/api/users/42?token=secret',
        method: 'GET',
      });
      expect(body.instance).toBe('/api/users/42');
      expect(JSON.stringify(body)).not.toContain('secret');
    });

    it('falls back to url when originalUrl is absent (Fastify)', () => {
      const factory = createFactory({ instanceStrategy: 'request-uri' });
      const { body } = factory.create(new NotFoundException(), {
        url: '/api/users/42',
        method: 'GET',
      });
      expect(body.instance).toBe('/api/users/42');
    });
  });

  describe('validation error flattening: shared vs cyclic structures', () => {
    it('emits a subtree shared by two siblings under both parents', () => {
      // Not something class-validator produces, but the public API accepts
      // unknown[]: a shared (acyclic) node is legitimate data, not a cycle,
      // and must not be dropped on its second appearance.
      const shared = { property: 'street', constraints: { isString: 'street must be a string' } };
      const home = { property: 'home', children: [shared] };
      const work = { property: 'work', children: [shared] };
      const factory = createFactory();
      const { body } = factory.create(new Rfc9457ValidationException([home, work]), mockRequest);
      const errors = body.errors as Record<string, unknown>[];
      expect(errors).toHaveLength(2);
      expect(errors[0].children).toEqual([shared]);
      expect(errors[1].children).toEqual([shared]);
    });

    it('emits a node repeated twice in the same children array twice', () => {
      const shared = { property: 'tag', constraints: { isString: 'tag must be a string' } };
      const parent = { property: 'tags', children: [shared, shared] };
      const factory = createFactory();
      const { body } = factory.create(new Rfc9457ValidationException([parent]), mockRequest);
      const errors = body.errors as Record<string, unknown>[];
      expect(errors[0].children).toHaveLength(2);
    });

    it('still breaks a direct cycle', () => {
      const cyclic: Record<string, unknown> = { property: 'self' };
      cyclic.children = [cyclic];
      const factory = createFactory();
      const { body } = factory.create(new Rfc9457ValidationException([cyclic]), mockRequest);
      const errors = body.errors as Record<string, unknown>[];
      expect(errors).toEqual([{ property: 'self' }]);
      expect(() => JSON.stringify(body)).not.toThrow();
    });

    it('still breaks an indirect cycle', () => {
      const parent: Record<string, unknown> = { property: 'parent' };
      const child: Record<string, unknown> = { property: 'child', children: [parent] };
      parent.children = [child];
      const factory = createFactory();
      const { body } = factory.create(new Rfc9457ValidationException([parent]), mockRequest);
      expect(() => JSON.stringify(body)).not.toThrow();
      expect(body.errors).toEqual([{ property: 'parent', children: [{ property: 'child' }] }]);
    });
  });
});

describe('decorated plain Error detail', () => {
  const secret = 'connect ECONNREFUSED 10.0.0.5:5432 user=admin';

  it('never exposes the message at a 5xx status', () => {
    @ProblemType({ type: 'https://example.com/db', title: 'Database Error' })
    class DbError extends Error {}
    @ProblemType({ type: 'https://example.com/db', status: 503 })
    class DbUnavailableError extends Error {}

    for (const error of [new DbError(secret), new DbUnavailableError(secret)]) {
      const { status, body } = createFactory({ catchAllExceptions: true }).create(
        error,
        mockRequest,
      );
      expect(status).toBeGreaterThanOrEqual(500);
      expect(body.type).toBe('https://example.com/db');
      expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
    }
  });

  it('hides the message when an invalid declared status falls back to 500', () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementationOnce(() => undefined);
    @ProblemType({ status: 200 })
    class Misdeclared extends Error {}
    const { status, body } = createFactory().create(new Misdeclared(secret), mockRequest);
    expect(status).toBe(500);
    expect(body.detail).toBeUndefined();
  });

  it('keeps the message when the decorator declares a 4xx status', () => {
    @ProblemType({ title: 'Order Locked', status: 409 })
    class OrderLockedError extends Error {}
    const factory = createFactory();
    expect(factory.create(new OrderLockedError('Order 7 is locked'), mockRequest).body.detail).toBe(
      'Order 7 is locked',
    );
    expect(factory.create(new OrderLockedError(''), mockRequest).body.detail).toBeUndefined();
  });

  it('omits detail for a decorated non-Error value at a 4xx status', () => {
    @ProblemType({ title: 'Conflict', status: 409 })
    class Conflict {}
    const { status, body } = createFactory().create(new Conflict(), mockRequest);
    expect(status).toBe(409);
    expect(body.detail).toBeUndefined();
  });

  it('tolerates a thrown object whose constructor property is not a function', () => {
    const { status } = createFactory().create({ constructor: 'nope' }, mockRequest);
    expect(status).toBe(500);
  });
});

describe('@ProblemType on a Tier 2 validation exception', () => {
  it('combines the declared identity with the structured errors', () => {
    @ProblemType({ type: 'https://example.com/validation', title: 'Invalid Request' })
    class MyValidationException extends Rfc9457ValidationException {}
    const errors = [{ property: 'email', constraints: { isEmail: 'email must be an email' } }];

    const { status, body } = createFactory().create(
      new MyValidationException(errors, 422),
      mockRequest,
    );
    expect(status).toBe(422);
    expect(body).toEqual({
      type: 'https://example.com/validation',
      title: 'Invalid Request',
      status: 422,
      detail: 'Request validation failed',
      errors,
    });
  });
});

describe('supplied instance', () => {
  it('is kept instead of being replaced by the strategy', () => {
    const factory = createFactory({
      instanceStrategy: 'uuid',
      exceptionMapper: () => ({ status: 409, instance: '/orders/7/conflict' }),
    });
    expect(factory.create(new Error('x'), mockRequest).body.instance).toBe('/orders/7/conflict');
  });
});

describe('relative type references', () => {
  it.each(['/problems/conflict', '//example.com/p', './conflict', '#conflict', '?p=conflict'])(
    'passes %s through instead of expanding it as a slug',
    (type) => {
      const factory = createFactory({
        typeBaseUri: 'https://api.example.com/problems',
        exceptionMapper: () => ({ type, status: 409 }),
      });
      expect(factory.create(new Error('x'), mockRequest).body.type).toBe(type);
    },
  );
});

describe('HTTP errors recognized by the default NestJS handler', () => {
  class FastifyError extends Error {
    code = 'MY_CODE';
    constructor(readonly statusCode: number) {
      super('custom');
    }
  }

  it('preserves a FastifyError whose code has no FST_ prefix', () => {
    const { status, body } = createFactory().create(new FastifyError(429), mockRequest);
    expect(status).toBe(429);
    expect(body.detail).toBe('custom');
  });

  it('preserves a thrown non-Error object with a status code and message', () => {
    const { status, body } = createFactory().create(
      { statusCode: 429, message: 'slow down' },
      mockRequest,
    );
    expect(status).toBe(429);
    expect(body.detail).toBe('slow down');
  });

  it('omits their messages at a 5xx status', () => {
    for (const thrown of [new FastifyError(503), { statusCode: 503, message: 'db down' }]) {
      const { status, body } = createFactory().create(thrown, mockRequest);
      expect(status).toBe(503);
      expect(body.detail).toBeUndefined();
    }
  });

  it('ignores a thrown object without a message', () => {
    expect(createFactory().create({ statusCode: 429 }, mockRequest).status).toBe(500);
    expect(createFactory().create({ statusCode: 429, message: '' }, mockRequest).status).toBe(500);
  });
});

describe('non-numeric supplied status', () => {
  it('warns and falls back', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const factory = createFactory({
        exceptionMapper: () => ({ status: '404' as unknown as number }),
      });
      expect(factory.create(new Error('x'), mockRequest).status).toBe(500);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('404'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('boilerplate detail', () => {
  it('is omitted for every built-in NestJS exception thrown without a message', () => {
    const builtIns = Object.entries(nestCommon as Record<string, unknown>).filter(
      (entry): entry is [string, new () => HttpException] =>
        entry[0] !== 'HttpException' &&
        typeof entry[1] === 'function' &&
        entry[1].prototype instanceof HttpException,
    );
    expect(builtIns.length).toBeGreaterThan(15);
    const withDetail = builtIns.filter(
      ([, Exception]) =>
        createFactory().create(new Exception(), mockRequest).body.detail !== undefined,
    );
    expect(withDetail.map(([name]) => name)).toEqual([]);
  });
});
