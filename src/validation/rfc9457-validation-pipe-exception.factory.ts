import { Rfc9457ValidationException } from './rfc9457-validation.exception';

export interface Rfc9457ValidationPipeExceptionFactoryOptions {
  /**
   * HTTP status for the produced exception. Must be an error status
   * (400–599). Default: 400. Match this to ValidationPipe's
   * `errorHttpStatusCode` if you set one.
   */
  status?: number;
}

export function createRfc9457ValidationPipeExceptionFactory(
  options?: Rfc9457ValidationPipeExceptionFactoryOptions,
): (errors: unknown[]) => Rfc9457ValidationException {
  const status = options?.status ?? 400;
  // Integer check first: NaN fails every comparison, so range checks alone let it through
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new RangeError(
      `createRfc9457ValidationPipeExceptionFactory: status must be an error status (400-599), got ${status}`,
    );
  }
  return (errors: unknown[]): Rfc9457ValidationException => {
    stripRequestData(errors, new WeakSet<object>());
    return new Rfc9457ValidationException(errors, status);
  };
}

/**
 * Removes the request data class-validator copies onto each error: `target`
 * (the whole transformed request body, every field included) and `value`
 * (the rejected value). Nest's default exceptionFactory discards both; kept
 * here they would ride along on a long-lived exception that loggers and error
 * trackers serialize by walking its own properties, leaking e.g. a rejected
 * password. Nothing the library renders reads either member.
 *
 * Entries are edited in place: ValidationPipe creates them fresh per request,
 * and keeping the instances preserves `instanceof ValidationError`. `seen`
 * guards against a cycle through `children` in a hand-built error tree.
 */
function stripRequestData(errors: unknown, seen: WeakSet<object>): void {
  if (!Array.isArray(errors)) return;
  for (const error of errors as unknown[]) {
    if (typeof error !== 'object' || error === null || seen.has(error)) continue;
    seen.add(error);
    const entry = error as { target?: unknown; value?: unknown; children?: unknown };
    delete entry.target;
    delete entry.value;
    stripRequestData(entry.children, seen);
  }
}
