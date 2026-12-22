import { ArgumentsHost, Catch, HttpException, Inject, Logger } from '@nestjs/common';
import { STATUS_CODES, validateHeaderName, validateHeaderValue } from 'node:http';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import { ProblemDetailsFactory } from './problem-details.factory';
import { RFC9457_MODULE_OPTIONS, PROBLEM_CONTENT_TYPE } from './rfc9457.constants';
import { ProblemDetail, Rfc9457ModuleOptions, Rfc9457Request } from './rfc9457.interfaces';
import { ProblemDetailException } from './problem-detail.exception';
import { isErrorStatus, readHttpError } from './utils/http-error';
import { readProblemTypeMetadata } from './utils/problem-type-metadata';

/**
 * Headers a caller cannot supply, because they describe how the body written
 * here is encoded or framed. A stray one (e.g. copied from an upstream
 * response) makes the whole response unreadable. `Content-Type` is reserved
 * too, by being set last.
 */
const RESERVED_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'trailer',
  'transfer-encoding',
]);

@Catch()
export class Rfc9457ExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(Rfc9457ExceptionFilter.name);

  /**
   * Exception classes already reported by {@link warnIfDecoratedButDelegated},
   * so a hot endpoint throwing a decorated error cannot flood the log. Weak so
   * classes from a discarded module graph (hot reload) stay collectable.
   */
  private readonly warnedDecoratedClasses = new WeakSet<object>();

  private readonly options: Rfc9457ModuleOptions;

  constructor(
    private readonly factory: ProblemDetailsFactory,
    // Nullable for hand-wired providers: the module normalizes nil options,
    // but a custom RFC9457_MODULE_OPTIONS provider or a test override may not.
    @Inject(RFC9457_MODULE_OPTIONS) options: Rfc9457ModuleOptions | null | undefined,
    private readonly adapterHost: HttpAdapterHost,
  ) {
    super(adapterHost.httpAdapter);
    this.options = options ?? {};
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    // Only handle HTTP context. For other transports we rethrow rather than
    // calling super.catch(): BaseExceptionFilter is HTTP-adapter based and
    // would try to write an HTTP reply to a non-HTTP context, corrupting the
    // transport. Note the rethrow propagates OUT of Nest's exception-handler
    // invocation for that transport — it does not re-enter the WS/RPC default
    // handlers. Hybrid apps (gateways, microservices) should bind their own
    // transport-scoped exception filters rather than relying on this
    // catch-all filter. (GraphQL contexts are fine: the GraphQL driver
    // formats thrown resolver errors itself.)
    if (host.getType() !== 'http') {
      throw exception;
    }

    // Nest does not guard custom filters: a throw from here escapes its
    // exception handling entirely (an unhandled rejection on Express 4, a
    // framework 500 elsewhere). Every known failure point below is contained
    // individually; this net catches anything else. It fails closed rather
    // than delegating to Nest's default handler, which would render an
    // HttpException's raw message and bypass suppress5xxDetail or a
    // sanitizing exceptionMapper. Legitimate delegation stays outside the try
    // so a throwing default handler is never invoked twice.
    let handled: boolean;
    try {
      handled = this.handleHttp(exception, host);
    } catch (filterError) {
      this.logger.error(
        'Rfc9457ExceptionFilter failed while handling an exception; sending a minimal problem response',
        filterError instanceof Error ? filterError.stack : undefined,
      );
      this.logDuringFailure(exception);
      this.sendFailClosed(exception, host);
      return;
    }
    if (!handled) {
      super.catch(exception, host);
    }
  }

  /** Records the exception being handled when the filter failed. Must not throw. */
  private logDuringFailure(exception: unknown): void {
    try {
      this.logger.error(
        'Exception being handled when Rfc9457ExceptionFilter failed',
        exception instanceof Error ? exception.stack : String(exception),
      );
    } catch {
      // A value that cannot be stringified: the filter failure is already logged.
    }
  }

  /**
   * Last-resort response after the filter itself failed: a fixed problem
   * document with no detail and no extension members, so it can never
   * disclose more than the configured response would have. Must not throw.
   */
  private sendFailClosed(exception: unknown, host: ArgumentsHost): void {
    const httpAdapter = this.adapterHost.httpAdapter;
    let response: unknown;
    try {
      response = host.switchToHttp().getResponse();
      if (httpAdapter.isHeadersSent(response)) {
        httpAdapter.end(response);
        return;
      }
      const status = this.safeErrorStatus(exception);
      const body: ProblemDetail = {
        type: 'about:blank',
        title: STATUS_CODES[status] || 'Unknown Error',
        status,
      };
      httpAdapter.setHeader(response, 'Content-Type', PROBLEM_CONTENT_TYPE);
      httpAdapter.reply(response, JSON.stringify(body), status);
    } catch (sendError) {
      this.logger.error(
        'Rfc9457ExceptionFilter could not send the fallback problem response; ending the response',
        sendError instanceof Error ? sendError.stack : undefined,
      );
      try {
        httpAdapter.end(response);
      } catch {
        // Nothing left to do: the connection is already unusable.
      }
    }
  }

  /** The exception's own error status when it can be read safely, else 500. */
  private safeErrorStatus(exception: unknown): number {
    if (exception instanceof HttpException) {
      try {
        const status = exception.getStatus();
        if (isErrorStatus(status)) {
          return status;
        }
      } catch {
        // A hostile getStatus() override: fall through to 500.
      }
    }
    return 500;
  }

  /**
   * Renders the problem response for an HTTP-context exception. Returns
   * `false` when the exception belongs to NestJS's default handler instead.
   */
  private handleHttp(exception: unknown, host: ArgumentsHost): boolean {
    const isHttpException = exception instanceof HttpException;

    // Run exceptionMapper first, before the HttpException gate.
    // This ensures custom mappers can handle non-HttpException types
    // (e.g., DatabaseException) even without catchAllExceptions.
    if (this.options.exceptionMapper) {
      const ctx = host.switchToHttp();
      const request = ctx.getRequest<Rfc9457Request>();
      let mapped: ProblemDetail | null = null;
      try {
        mapped = this.options.exceptionMapper(exception, request);
      } catch (mapperError) {
        // A throwing mapper is an application bug, but the error path must
        // stay total: log it and continue with standard resolution.
        this.logger.error(
          'exceptionMapper threw while mapping an exception; continuing with standard resolution',
          mapperError instanceof Error ? mapperError.stack : undefined,
        );
      }
      if (mapped) {
        const response: unknown = ctx.getResponse();
        const { status, body } = this.factory.createFromMapped(mapped, exception, request);
        this.sendProblem(response, body, status, exception, request);
        return true;
      }
    }

    // An HttpException carrying a non-error status (e.g. `new
    // HttpException('moved', 302)`) is a redirect/informational response, not a
    // problem. RFC 9457 permits problem details with any status, but this
    // library's policy is to emit them only for 4xx and 5xx, where they fit
    // most naturally (RFC 9457 §1). Hand it back to Nest, which sends its
    // standard body at the requested status.
    // Note this runs after the mapper: a mapper that deliberately claims such
    // an exception still wins.
    if (isHttpException && !isErrorStatus(exception.getStatus())) {
      return false;
    }

    // Non-HttpException without a matching mapper: delegate or catch-all
    if (!isHttpException && !this.options.catchAllExceptions) {
      this.warnIfDecoratedButDelegated(exception);
      return false;
    }

    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Rfc9457Request>();
    const response: unknown = ctx.getResponse();
    // skipMapper: the filter already ran the mapper above and it returned null
    const { status, body } = this.factory.create(exception, request, { skipMapper: true });

    // A non-HttpException reached the catch-all branch, meaning the app didn't
    // model it as an HttpException and the exceptionMapper didn't recognise it
    // either. That's almost always a bug in the handler — report it before
    // rendering the generic 500 so the stack trace shows up in server logs.
    // Without this, unknown exceptions get silently flattened into a bland
    // problem-details body with no trail, hiding real bugs.
    //
    // Reporting happens after the body is built so the resolved `instance`
    // identifier can travel with the log line: under `instanceStrategy: 'uuid'`
    // that is the only thing tying the client's copy of the problem to this
    // stack trace.
    //
    // An HTTP client error raised by the adapter (e.g. a 413 from the body
    // parser) is not a bug, and any client can cause one at will, so it must
    // not page anybody.
    let reported = false;
    if (!isHttpException) {
      reported = true;
      if (status < 500 && readHttpError(exception)) {
        this.logger.debug(`HTTP adapter error answered with status ${status}`);
      } else {
        this.reportUnhandled(exception, request, body);
      }
    }

    this.sendProblem(response, body, status, exception, request, reported);
    return true;
  }

  /**
   * Reports an exception that reached the catch-all branch, via `onUnhandled`
   * when configured and NestJS's `Logger` otherwise.
   *
   * Consumers that want to redirect the default logging can call
   * `app.useLogger()` to swap NestJS's default logger (e.g. for pino). The
   * context name is `Rfc9457ExceptionFilter` so it can be filtered or silenced
   * selectively.
   */
  private reportUnhandled(
    exception: unknown,
    request: Rfc9457Request,
    problem: ProblemDetail,
  ): void {
    if (!this.options.onUnhandled) {
      this.logOriginal(exception, problem);
      return;
    }
    const { onUnhandled } = this.options;
    // onUnhandled is observability-only: its failure must never replace the
    // response. Log the callback failure AND the original exception so neither
    // trail is lost.
    this.runObserver(
      () => onUnhandled(exception, request, problem),
      'onUnhandled',
      '; falling back to default logging',
      () => this.logOriginal(exception, problem),
    );
  }

  /**
   * Makes the outgoing problem visible to the application: via `onProblem` when
   * configured. Otherwise, when `suppress5xxDetail` removes a server error's
   * message from the response, logs it so that it is not lost altogether.
   */
  private observeProblem(
    exception: unknown,
    request: Rfc9457Request,
    problem: ProblemDetail,
    status: number,
    alreadyReported: boolean,
  ): void {
    const { onProblem } = this.options;
    if (onProblem) {
      this.runObserver(() => onProblem(problem, exception, request), 'onProblem');
    } else if (this.options.suppress5xxDetail && status >= 500 && !alreadyReported) {
      this.logOriginal(exception, problem, `Server error answered with status ${status}`);
    }
  }

  /**
   * Runs an observability callback without letting it affect the response.
   * Such callbacks are typed `=> void`, but TypeScript allows an `async` one
   * there too (Promise<void> is assignable to void). If the callback returns a
   * thenable, a rejection handler is attached so a rejected promise never
   * becomes an unhandled rejection and crashes the process. The response write
   * must stay synchronous, so it is intentionally not awaited.
   */
  private runObserver(
    callback: () => unknown,
    name: string,
    consequence = '',
    onFailure?: () => void,
  ): void {
    const fail = (outcome: string, callbackError: unknown): void => {
      this.logger.error(
        `${name} callback ${outcome}${consequence}`,
        callbackError instanceof Error ? callbackError.stack : undefined,
      );
      onFailure?.();
    };
    try {
      const maybeThenable = callback();
      if (
        maybeThenable !== null &&
        (typeof maybeThenable === 'object' || typeof maybeThenable === 'function') &&
        typeof (maybeThenable as PromiseLike<unknown>).then === 'function'
      ) {
        Promise.resolve(maybeThenable as PromiseLike<unknown>).catch((callbackError: unknown) =>
          fail('rejected', callbackError),
        );
      }
    } catch (callbackError) {
      fail('threw', callbackError);
    }
  }

  /**
   * Warns when an exception carrying `@ProblemType()` metadata is handed to
   * NestJS's default handler because it does not extend `HttpException` and
   * `catchAllExceptions` is off. The metadata is authored precisely to shape
   * the response, so silently ignoring it looks like a broken decorator.
   * Emitted once per exception class.
   */
  private warnIfDecoratedButDelegated(exception: unknown): void {
    if (!readProblemTypeMetadata(exception)) return;
    // Metadata is read from the class, so there is one.
    const { constructor } = exception as object;
    if (this.warnedDecoratedClasses.has(constructor)) return;
    this.warnedDecoratedClasses.add(constructor);
    this.logger.warn(
      `${constructor.name} carries @ProblemType() metadata but does not extend HttpException, ` +
        'so it was passed to the default NestJS error handler and the metadata was ignored. ' +
        'Enable `catchAllExceptions: true`, extend HttpException, or claim it in `exceptionMapper`.',
    );
  }

  /**
   * Collects the response headers that accompany this problem: those carried
   * by a {@link ProblemDetailException}, with the `responseHeaders` callback
   * merged over them so a global policy can override a throw-site value.
   */
  private resolveHeaders(
    body: ProblemDetail,
    exception: unknown,
    request: Rfc9457Request,
  ): Record<string, string> | undefined {
    let headers: Record<string, string> | undefined;
    if (exception instanceof ProblemDetailException && exception.headers) {
      headers = { ...exception.headers };
    }
    if (this.options.responseHeaders) {
      try {
        const extra = this.options.responseHeaders(body, exception, request);
        if (extra) {
          headers = { ...headers, ...extra };
        }
      } catch (headersError) {
        // Contained like every other callback: the response still goes out,
        // just without the extra headers.
        this.logger.error(
          'responseHeaders threw; sending the problem response without additional headers',
          headersError instanceof Error ? headersError.stack : undefined,
        );
      }
    }
    return headers;
  }

  /**
   * Writes the problem response unless headers are already committed
   * (e.g. an exception thrown mid-stream). Mirrors Nest's own
   * BaseExceptionFilter: when the response cannot be safely replaced,
   * log the original exception and end the connection.
   */
  private sendProblem(
    response: unknown,
    body: ProblemDetail,
    status: number,
    exception: unknown,
    request: Rfc9457Request,
    alreadyReported = false,
  ): void {
    const httpAdapter = this.adapterHost.httpAdapter;
    if (httpAdapter.isHeadersSent(response)) {
      this.logger.error(
        'Cannot send problem details: headers already sent; ending response',
        exception instanceof Error ? exception.stack : String(exception),
      );
      httpAdapter.end(response);
      return;
    }
    this.observeProblem(exception, request, body, status, alreadyReported);
    const headers = this.resolveHeaders(body, exception, request);
    if (headers) {
      for (const [name, value] of Object.entries(headers)) {
        if (this.isValidHeader(name, value)) {
          httpAdapter.setHeader(response, name, value);
        }
      }
    }
    // Set last so Content-Type stays reserved: RFC 9457 requires
    // application/problem+json, and a stray header entry must not displace it.
    httpAdapter.setHeader(response, 'Content-Type', PROBLEM_CONTENT_TYPE);
    // Serialize here rather than handing the adapter an object: both Nest
    // adapters reset Content-Type to application/json when an object body has
    // `statusCode >= 400`, which a legitimate extension member (or a mapper
    // spreading Nest's own error response) can trigger. A string is sent as-is.
    httpAdapter.reply(response, this.serialize(body, status), status);
  }

  /**
   * Serializes the problem body. Extension members are arbitrary runtime
   * values, and JSON.stringify throws on a BigInt, a circular reference, or a
   * throwing toJSON()/getter. Rather than lose the response, fall back to a
   * document built only from the string-valued standard members, so the
   * client still gets the status, type and correlation `instance`.
   */
  private serialize(body: ProblemDetail, status: number): string {
    try {
      return JSON.stringify(body);
    } catch (serializationError) {
      this.logger.error(
        'Problem details body could not be serialized; sending a minimal problem document without extension members',
        serializationError instanceof Error ? serializationError.stack : undefined,
      );
      const minimal: ProblemDetail = {
        type: 'about:blank',
        title: STATUS_CODES[status] || 'Unknown Error',
        status,
      };
      for (const member of ['type', 'title', 'detail', 'instance'] as const) {
        const value = body[member];
        if (typeof value === 'string') {
          minimal[member] = value;
        }
      }
      return JSON.stringify(minimal);
    }
  }

  /**
   * Checks a header entry against Node's own rules before it reaches the
   * adapter. An invalid name or value (e.g. one containing a newline) would
   * otherwise throw inside the adapter — on Express while setting it, on
   * Fastify while writing the response — and replace the problem with a
   * framework 500. The entry is dropped and logged by name only: the value
   * may carry a credential.
   */
  private isValidHeader(name: string, value: string): boolean {
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      this.logger.error(
        `Dropping reserved response header ${JSON.stringify(name)}; the library sets the headers that frame the body`,
      );
      return false;
    }
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
      return true;
    } catch {
      this.logger.error(
        `Dropping invalid response header ${JSON.stringify(name)}; sending the problem response without it`,
      );
      return false;
    }
  }

  private logOriginal(
    exception: unknown,
    problem: ProblemDetail,
    summary = 'Unhandled non-HTTP exception',
  ): void {
    // The instance identifier is the only handle a client can quote back, so
    // it belongs in the log line whenever one was generated.
    const instance = typeof problem.instance === 'string' ? ` [instance: ${problem.instance}]` : '';
    if (exception instanceof Error) {
      // Pass stack as 2nd arg so NestJS routes it through its stack-trace
      // slot while preserving the constructor's context (`Rfc9457ExceptionFilter`).
      this.logger.error(`${summary}: ${exception.message}${instance}`, exception.stack);
    } else {
      this.logger.error(`${summary} (non-Error value thrown)${instance}`, {
        exception,
      });
    }
  }
}
