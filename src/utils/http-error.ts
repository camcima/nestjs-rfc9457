/** Library policy: problem documents are emitted for 400-599 only. */
export function isErrorStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
}

/**
 * Recognizes an HTTP error raised outside NestJS's `HttpException` hierarchy,
 * by the same signatures NestJS's own handler accepts, so that catch-all mode
 * keeps the status the client would get without it:
 *
 * - `http-errors` (Express's body parser and other middleware): a boolean `expose`.
 * - `@fastify/error`: a `FastifyError`, or an `FST_` code (e.g.
 *   FST_ERR_CTP_BODY_TOO_LARGE, which NestJS 10 on Fastify 4 passes through unwrapped).
 * - A thrown value that is not an `Error` but carries a status code and a message.
 *
 * An `Error` that merely has a `statusCode` (e.g. an SDK reporting a downstream
 * 404) is not recognized and stays an internal failure.
 *
 * `message` is present only when it is safe to send to the client.
 */
export function readHttpError(exception: unknown): { status: number; message?: string } | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const { statusCode, expose, code, message } = exception as Record<string, unknown>;
  if (!isErrorStatus(statusCode)) return null;

  const hasMessage = typeof message === 'string' && message.length > 0;
  // Fastify and NestJS both send 4xx messages to the client; 5xx ones are internal.
  let exposeMessage = statusCode < 500;
  if (typeof expose === 'boolean') {
    // http-errors: `expose` is its own verdict on whether the message is
    // client-safe (true for 4xx, false for 5xx by default).
    exposeMessage = expose;
  } else {
    const isFastifyError =
      typeof code === 'string' &&
      (code.startsWith('FST_') || exception.constructor?.name === 'FastifyError');
    const isPlainHttpError = !(exception instanceof Error) && hasMessage;
    if (!isFastifyError && !isPlainHttpError) return null;
  }
  return exposeMessage && hasMessage ? { status: statusCode, message } : { status: statusCode };
}
