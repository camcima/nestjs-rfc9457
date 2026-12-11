import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  ProblemDetail,
  ProblemTypeMetadata,
  Rfc9457ModuleOptions,
  Rfc9457Request,
} from './rfc9457.interfaces';
import { PROBLEM_TYPE_METADATA_KEY, RFC9457_MODULE_OPTIONS } from './rfc9457.constants';
import { ProblemDetailException } from './problem-detail.exception';
import { Rfc9457ValidationException } from './validation/rfc9457-validation.exception';
import { toSlug } from './utils/slug';

/**
 * Reduces a client-chosen request target to a path-absolute reference for the
 * `'request-uri'` instance strategy, or `undefined` when it has no path.
 *
 * RFC 9457 §3.1.4 resolves a relative `instance` against the document's base
 * URI, so the raw target is not safe to reflect: `//evil.example/x` (and
 * `/\evil.example/x`, since URL parsers treat `\` as `/` in http(s) URLs) is
 * a network-path reference that resolves to another origin, and an
 * absolute-form target (`http://evil.example/x`) names one outright. The
 * query string (which often carries tokens or PII) and any fragment are
 * dropped too.
 */
function toPathAbsoluteReference(target: string): string | undefined {
  // Mirror the URL parser a consumer will resolve `instance` with: it deletes
  // tab/LF/CR anywhere and trims leading C0 controls and spaces, so either
  // could otherwise hide a second leading separator (`/\t/evil.example`).
  let path = target.replace(/[\t\n\r]/g, '');
  let start = 0;
  while (start < path.length && path.charCodeAt(start) <= 0x20) start++;
  path = path.slice(start);
  if (!path.startsWith('/') && !path.startsWith('\\')) {
    // Absolute-form: keep only the path the server routed on. Asterisk-form
    // (`*`) and anything unparsable have no path to report.
    try {
      path = new URL(path).pathname;
    } catch {
      return undefined;
    }
    // Non-hierarchical URIs (`javascript:alert(1)`) parse with a bare path.
    if (!path.startsWith('/')) return undefined;
  }
  path = path.split(/[?#]/, 1)[0];
  // Collapse leading separators to a single slash so no authority can follow.
  return path.replace(/^[/\\]+/, '/');
}

@Injectable()
export class ProblemDetailsFactory {
  private readonly logger = new Logger(ProblemDetailsFactory.name);

  private readonly options: Rfc9457ModuleOptions;

  constructor(
    // Nullable for hand-wired providers; see Rfc9457ExceptionFilter.
    @Inject(RFC9457_MODULE_OPTIONS) options?: Rfc9457ModuleOptions | null,
  ) {
    this.options = options ?? {};
  }

  /** @internal Used by Rfc9457ExceptionFilter — not part of the public API. */
  createFromMapped(
    mapped: ProblemDetail,
    exception: unknown,
    request: Rfc9457Request,
  ): { status: number; body: ProblemDetail } {
    const result = { ...mapped };
    return this.normalize(result, exception, request);
  }

  /**
   * Resolve an exception to a Problem Details response.
   * Always returns a result — the factory owns the fallback behavior.
   *
   * The returned `status` is always an error status (400-599). That is
   * library policy, not an RFC 9457 requirement (the RFC allows any status):
   * a non-error status reaching the factory is clamped to 500 and logged.
   *
   * @param exception - The caught exception (any type)
   * @param request - The incoming request context
   */
  create(exception: unknown, request: Rfc9457Request): { status: number; body: ProblemDetail };
  /** @internal */
  create(
    exception: unknown,
    request: Rfc9457Request,
    options: { skipMapper: true },
  ): { status: number; body: ProblemDetail };
  create(
    exception: unknown,
    request: Rfc9457Request,
    options?: { skipMapper?: boolean },
  ): { status: number; body: ProblemDetail } {
    let result: ProblemDetail | null = null;

    // Step 1: exceptionMapper callback.
    // Skipped when the filter already ran the mapper (to avoid double invocation).
    if (!options?.skipMapper && this.options.exceptionMapper) {
      try {
        const mapped = this.options.exceptionMapper(exception, request);
        if (mapped) {
          result = { ...mapped };
        }
      } catch (mapperError) {
        this.logger.error(
          'exceptionMapper threw while mapping an exception; continuing with standard resolution',
          mapperError instanceof Error ? mapperError.stack : undefined,
        );
      }
    }

    // The mapper has the final say when it claims an exception: steps 2 and 3
    // enrich only what it left unresolved.
    const claimedByMapper = result !== null;

    // Step 2: @ProblemType() decorator metadata
    if (!result && exception != null && typeof exception === 'object') {
      const constructor = exception.constructor;
      if (constructor) {
        const metadata = Reflect.getMetadata(PROBLEM_TYPE_METADATA_KEY, constructor) as
          | ProblemTypeMetadata
          | undefined;
        if (metadata) {
          result = { ...metadata };
          // Metadata only carries type identity (type, title, status).
          // detail is always derived from the exception at runtime.
          const detail = this.extractDetail(exception);
          if (detail !== undefined) {
            result.detail = detail;
          }
        }
      }
    }

    // Step 3: ProblemDetailException — a problem document supplied at the throw
    // site, extension members included. Merged OVER any decorator metadata
    // resolved above: the decorator declares the reusable problem type, the
    // instance declares what happened this time, so the instance wins per-member.
    if (!claimedByMapper && exception instanceof ProblemDetailException) {
      result = { ...result, ...exception.problem };
    }

    // Step 4: Validation handling
    if (!result) {
      result = this.handleValidation(exception, request);
    }

    // Step 5: Default HttpException handling
    if (!result && exception instanceof HttpException) {
      const exceptionStatus = exception.getStatus();
      result = {
        status: exceptionStatus,
        title: http.STATUS_CODES[exceptionStatus] || 'Unknown Error',
      };
      const detail = this.extractDetail(exception);
      if (detail !== undefined) {
        result.detail = this.redactRouteNotFoundTarget(detail, exceptionStatus, request);
      }
    }

    // Step 6: Adapter-generated HTTP errors. Express's body parser (and other
    // middleware built on `http-errors`) and Fastify itself throw errors that
    // carry a client-error status but do not extend HttpException. NestJS's own
    // handler preserves their status, so the catch-all path must too, or an
    // oversized body turns into a 500. Recognition requires http-errors'
    // boolean `expose` flag or Fastify's `FST_` error code, so an arbitrary
    // error that merely has a `statusCode` (e.g. an SDK reporting a downstream
    // 404) stays an internal failure.
    if (!result) {
      result = this.handleHttpError(exception);
    }

    // Step 7: Unknown exception fallback
    // Internal safety net: the filter is responsible for routing only appropriate
    // exceptions to the factory. If we reach here, it means no resolution step
    // matched. Produce a generic 500 regardless of catchAllExceptions — this is
    // defensive, not part of the public contract.
    if (!result) {
      result = {
        status: 500,
        title: 'Internal Server Error',
        // detail intentionally omitted — do not leak internal error info
      };
    }

    return this.normalize(result, exception, request);
  }

  private normalize(
    result: ProblemDetail,
    exception: unknown,
    request: Rfc9457Request,
  ): { status: number; body: ProblemDetail } {
    // Resolve definitive transport status
    const httpStatus = this.resolveStatus(result, exception);

    // Normalize type
    result.type = this.normalizeType(result, httpStatus);

    // Set title if missing
    if (!result.title) {
      result.title = http.STATUS_CODES[httpStatus] || 'Unknown Error';
    }

    // Set advisory status in body
    result.status = httpStatus;

    // Apply instance strategy
    const instance = this.resolveInstance(request, exception);
    if (instance !== undefined) {
      result.instance = instance;
    }

    // Production hardening: strip detail from server-error responses.
    if (this.options.suppress5xxDetail && httpStatus >= 500) {
      delete result.detail;
    }

    return { status: httpStatus, body: result };
  }

  /** Library policy: problem documents are emitted for 400-599 only. */
  private isErrorStatus(status: unknown): status is number {
    return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
  }

  private resolveStatus(result: ProblemDetail, exception: unknown): number {
    const rawFallback = exception instanceof HttpException ? exception.getStatus() : 500;
    // The fallback is clamped too: `new HttpException('moved', 302)` must not
    // produce a 302 carrying an application/problem+json body. The filter
    // delegates such exceptions to Nest before they ever reach the factory, so
    // this only applies to direct factory calls, where returning *something*
    // is mandatory and 500 is the only honest answer.
    const fallback = this.isErrorStatus(rawFallback) ? rawFallback : 500;

    if (typeof result.status === 'number') {
      if (this.isErrorStatus(result.status)) {
        return result.status;
      }
      // A non-error status here is a configuration bug (mapper/decorator typo)
      // — surface it in logs and fall back rather than emit it. The fallback is
      // itself clamped to an error status, so it can never equal the value being
      // rejected here; the warning therefore always reports a real substitution
      // and needs no "did it actually change?" guard.
      this.logger.warn(
        `Ignoring supplied problem status ${String(result.status)}: problem details responses must use an error status (400-599); falling back to ${fallback}`,
      );
      return fallback;
    }

    // No status in the body: the exception's own status was used, so report it
    // if the clamp changed it (nothing else would mention it).
    if (rawFallback !== fallback) {
      this.logger.warn(
        `Ignoring exception status ${rawFallback}: problem details responses must use an error status (400-599); falling back to ${fallback}`,
      );
    }
    return fallback;
  }

  private isUriReference(value: string): boolean {
    // Matches any URI with a scheme (RFC 3986: scheme = ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ))
    return /^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(value);
  }

  private normalizeType(result: ProblemDetail, status: number): string {
    if (result.type) {
      // Already a full URI reference (https://, urn:, about:, mailto:, etc.) — pass through
      if (this.isUriReference(result.type)) {
        return result.type;
      }
      // Bare slug — expand with typeBaseUri if configured
      if (this.options.typeBaseUri) {
        const baseUri = this.options.typeBaseUri.replace(/\/+$/, '');
        return `${baseUri}/${result.type}`;
      }
      return result.type;
    }
    if (this.options.typeBaseUri) {
      const phrase = http.STATUS_CODES[status] || 'Unknown Error';
      const slug = toSlug(phrase);
      const baseUri = this.options.typeBaseUri.replace(/\/+$/, '');
      return `${baseUri}/${slug}`;
    }
    return 'about:blank';
  }

  private resolveInstance(request: Rfc9457Request, exception: unknown): string | undefined {
    const strategy = this.options.instanceStrategy || 'none';
    if (strategy === 'none') return undefined;
    if (strategy === 'request-uri') {
      // Prefer originalUrl: Express rewrites `url` relative to the mount point
      // inside a mounted router, which would report a path the client never
      // requested. Fastify has no originalUrl and its `url` is already stable.
      return toPathAbsoluteReference(request.originalUrl ?? request.url);
    }
    if (strategy === 'uuid') return `urn:uuid:${randomUUID()}`;
    if (typeof strategy === 'function') {
      try {
        return strategy(request, exception);
      } catch (strategyError) {
        this.logger.error(
          'instanceStrategy callback threw; omitting instance',
          strategyError instanceof Error ? strategyError.stack : undefined,
        );
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Nest's catch-all not-found handler throws a NotFoundException whose
   * message is `Cannot <METHOD> <url>`, built from the request's full original
   * URL, query string included. Query parameters often carry tokens
   * (password-reset links) or PII, so the query and any fragment are dropped
   * from that message, as they are from `instance`. Only an exact match for
   * this request's own target is rewritten; any other message is left as-is.
   */
  private redactRouteNotFoundTarget(
    detail: string,
    status: number,
    request: Rfc9457Request,
  ): string {
    if (status !== 404) return detail;
    for (const target of [request.originalUrl, request.url]) {
      if (typeof target === 'string' && detail === `Cannot ${request.method} ${target}`) {
        return `Cannot ${request.method} ${target.split(/[?#]/, 1)[0]}`;
      }
    }
    return detail;
  }

  private extractDetail(exception: unknown): string | undefined {
    if (exception instanceof HttpException) {
      const response = exception.getResponse();
      const status = exception.getStatus();
      const defaultPhrase = http.STATUS_CODES[status];

      if (typeof response === 'string') {
        // Omit if it's just the default HTTP status phrase (boilerplate)
        return response === defaultPhrase ? undefined : response;
      }
      if (typeof response === 'object' && response !== null) {
        const msg = (response as { message?: unknown }).message;
        if (typeof msg === 'string' && msg.length > 0) {
          return msg === defaultPhrase ? undefined : msg;
        }
        if (
          Array.isArray(msg) &&
          msg.length > 0 &&
          msg.every((m: unknown) => typeof m === 'string')
        ) {
          const joined = msg.join('; ');
          // Same boilerplate suppression as the string branch above
          return joined === defaultPhrase ? undefined : joined;
        }
      }
      return undefined;
    }
    if (exception instanceof Error) {
      return exception.message || undefined;
    }
    return undefined;
  }

  private handleHttpError(exception: unknown): ProblemDetail | null {
    if (typeof exception !== 'object' || exception === null) return null;
    const { statusCode, expose, code, message } = exception as Record<string, unknown>;
    if (!this.isErrorStatus(statusCode)) return null;

    let exposeMessage: boolean;
    if (typeof expose === 'boolean') {
      // http-errors: `expose` is its own verdict on whether the message is
      // client-safe (true for 4xx, false for 5xx by default).
      exposeMessage = expose;
    } else if (typeof code === 'string' && code.startsWith('FST_')) {
      // @fastify/error (e.g. FST_ERR_CTP_BODY_TOO_LARGE, which NestJS 10 on
      // Fastify 4 passes through unwrapped). Fastify's own handler sends 4xx
      // messages to the client; apply the same rule.
      exposeMessage = statusCode < 500;
    } else {
      return null;
    }

    const result: ProblemDetail = { status: statusCode };
    if (exposeMessage && typeof message === 'string' && message.length > 0) {
      result.detail = message;
    }
    return result;
  }

  private handleValidation(exception: unknown, request: Rfc9457Request): ProblemDetail | null {
    // Tier 2: Rfc9457ValidationException — safe to use instanceof since the class
    // no longer imports class-validator at runtime (validationErrors is unknown[]).
    if (exception instanceof Rfc9457ValidationException) {
      const status = exception.getStatus();
      const path = new WeakSet<object>();
      // `unknown[]` is compile-time only; untyped callers can construct the
      // exception with anything. Keep the response (and its status) intact
      // and surface the mistake in the log instead of throwing mid-filter.
      let validationErrors: unknown[] = exception.validationErrors;
      if (!Array.isArray(validationErrors)) {
        this.logger.warn(
          `Rfc9457ValidationException.validationErrors is not an array (got ${validationErrors === null ? 'null' : typeof validationErrors}); rendering an empty errors list`,
        );
        validationErrors = [];
      }
      return {
        status,
        title: http.STATUS_CODES[status] || 'Unknown Error',
        detail: 'Request validation failed',
        errors: validationErrors
          .map((err) => this.flattenValidationError(err, path))
          .filter((err): err is Record<string, unknown> => err !== null),
      };
    }

    // Tier 1: NestJS ValidationPipe default output — an HttpException whose
    // response has the { message: string[], error: <status phrase> } shape
    // ValidationPipe produces. Detection is restricted to the configured
    // `validationStatuses` allow-list (default [400]): the shape alone cannot
    // discriminate validation output from business HttpExceptions constructed
    // with a message array, because NestJS sets the `error` field to the
    // status phrase in both cases (e.g. new ConflictException(['...']) yields
    // { message: [...], error: 'Conflict' }).
    if (this.isDefaultValidationException(exception)) {
      const httpException = exception as HttpException;
      const status = httpException.getStatus();
      const response = httpException.getResponse() as { message: string[] };
      const messages = response.message;
      if (this.options.validationExceptionMapper) {
        try {
          return { ...this.options.validationExceptionMapper(messages, request, status) };
        } catch (mapperError) {
          // Fall through to the default Tier 1 body below.
          this.logger.error(
            'validationExceptionMapper threw; falling back to the default validation problem',
            mapperError instanceof Error ? mapperError.stack : undefined,
          );
        }
      }
      return {
        status,
        // Detection already matched the response's `error` field against
        // STATUS_CODES[status], so the phrase is guaranteed to exist here;
        // normalize() fills any missing title as a safety net regardless.
        title: http.STATUS_CODES[status],
        detail: 'Request validation failed',
        errors: messages,
      };
    }

    return null;
  }

  private isDefaultValidationException(exception: unknown): boolean {
    if (!(exception instanceof HttpException)) return false;
    const status = exception.getStatus();
    // Only statuses the application has declared as validation statuses are
    // eligible (default [400], matching ValidationPipe's default). Users who
    // configure ValidationPipe({ errorHttpStatusCode }) opt in explicitly via
    // the `validationStatuses` module option. Undeclared statuses degrade
    // gracefully: extractDetail() joins the message array into `detail`.
    const validationStatuses = this.options.validationStatuses ?? [400];
    if (!validationStatuses.includes(status)) return false;
    const response = exception.getResponse();
    if (typeof response !== 'object' || response === null) return false;
    const resp = response as { error?: unknown; message?: unknown };
    // ValidationPipe sets `error` to the HTTP status phrase for the chosen
    // status. The comparison is case-insensitive because Nest's phrases can
    // differ from Node's in casing (418: "I'm a teapot" vs "I'm a Teapot").
    const phrase = http.STATUS_CODES[status];
    if (
      typeof resp.error !== 'string' ||
      typeof phrase !== 'string' ||
      resp.error.toLowerCase() !== phrase.toLowerCase()
    ) {
      return false;
    }
    const msg = resp.message;
    return Array.isArray(msg) && msg.length > 0 && msg.every((m: unknown) => typeof m === 'string');
  }

  /**
   * Defensively flattens one validation-error entry. The public
   * Rfc9457ValidationException accepts unknown[], so entries may be anything:
   * skip non-objects, keep only a string `property`, a string-valued
   * `constraints` map, and array `children`.
   *
   * `path` holds the ancestors of the current entry — the entries on the way
   * down, not every entry ever seen — so a cycle is refused while an object
   * legitimately shared between two sibling subtrees is still emitted under
   * both. Hence the delete before every return: leaving the entry in would
   * turn the guard into a global visited-set and silently drop such shared
   * subtrees on their second appearance.
   */
  private flattenValidationError(
    error: unknown,
    path: WeakSet<object>,
  ): Record<string, unknown> | null {
    if (typeof error !== 'object' || error === null || path.has(error)) {
      return null;
    }
    path.add(error);
    try {
      const source = error as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      if (typeof source.property === 'string') {
        result.property = source.property;
      }
      if (
        typeof source.constraints === 'object' &&
        source.constraints !== null &&
        !Array.isArray(source.constraints)
      ) {
        const constraints = Object.fromEntries(
          Object.entries(source.constraints).filter(([, value]) => typeof value === 'string'),
        );
        if (Object.keys(constraints).length > 0) {
          result.constraints = constraints;
        }
      }
      if (Array.isArray(source.children) && source.children.length > 0) {
        const children = source.children
          .map((child) => this.flattenValidationError(child, path))
          .filter((child): child is Record<string, unknown> => child !== null);
        if (children.length > 0) {
          result.children = children;
        }
      }
      return Object.keys(result).length > 0 ? result : null;
    } finally {
      path.delete(error);
    }
  }
}
