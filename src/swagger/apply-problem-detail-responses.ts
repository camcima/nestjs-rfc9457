import { INestApplication, Type } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { ApiExtraModels, ApiResponse, getSchemaPath } from '@nestjs/swagger';
import * as http from 'node:http';
import { ProblemDetailDto, ValidationProblemDetailDto } from './problem-detail.dto';

/**
 * Structural view of a discovered controller passed to the `filter` option.
 * Deliberately typed structurally (rather than as Nest's internal
 * `InstanceWrapper`) so the published type declarations do not depend on
 * non-semver-protected `@nestjs/core` internals.
 */
export interface DiscoveredController {
  /** The controller class, when available. */
  // oxlint-disable-next-line typescript/no-unsafe-function-type -- must remain a supertype of Nest's InstanceWrapper['metatype'] (Type<T> | Function | null)
  metatype?: Type<unknown> | Function | null;
  /** The provider token name (usually the class name). */
  name?: string;
}

export interface ApplyProblemDetailResponsesOptions {
  /** HTTP status codes to document. Default: `[400, 500]`. */
  statuses?: number[];

  /**
   * Statuses that use `ValidationProblemDetailDto` (with the `errors` array)
   * instead of the base `ProblemDetailDto`. Default: `[]`.
   *
   * Set to `[400]` if you use `Rfc9457ValidationException` (Tier 2 structured
   * validation) and want the `errors` array documented in your OpenAPI spec.
   */
  validationStatuses?: number[];

  /**
   * Return `false` to skip a controller (e.g. health-check controllers).
   * Receives the discovered controller wrapper. Default: include all controllers.
   */
  filter?: (controller: DiscoveredController) => boolean;
}

/**
 * Where `@ApiResponse` stores a class's responses, keyed by status. The key is
 * internal to @nestjs/swagger but has been stable across every supported major;
 * the idempotency tests fail if it ever changes.
 */
const API_RESPONSE_METADATA_KEY = 'swagger/apiResponse';

/**
 * Statuses the controller already documents: by an earlier call, by the
 * author's own class-level `@ApiResponse()`, or by a base controller. Applying
 * one of these again would not replace it: @nestjs/swagger merges both entries
 * into one with a doubled description ("Bad Request\n\nBad Request") and the
 * later schema. The metadata lives on the class, so two applications sharing a
 * controller class also share its documentation; see the caveat in the JSDoc of
 * applyProblemDetailResponses.
 */
function documentedStatuses(metatype: object): Record<string, unknown> {
  return (
    (Reflect.getMetadata(API_RESPONSE_METADATA_KEY, metatype) as
      | Record<string, unknown>
      | undefined) ?? {}
  );
}

/**
 * Programmatically applies `@ApiResponse` decorators for RFC 9457 Problem Details
 * to every controller discovered in the application.
 *
 * Responses are documented under `application/problem+json` as required by RFC 9457.
 * All statuses use the base `ProblemDetailDto` by default. To document Tier 2
 * structured validation errors, pass `validationStatuses: [400]`.
 *
 * Idempotent per controller class and status: it is safe to call this more than
 * once (lazy document factories invoked repeatedly, hot reload, multiple
 * `SwaggerModule.setup()` calls) — for a given controller and status, only the
 * first call's options are applied.
 *
 * A status the controller class already documents, through its own or an
 * inherited `@ApiResponse()`, is left as the author wrote it.
 *
 * Granularity is per controller, not per route: every route on a documented
 * controller receives every configured status. Use the `filter` option to skip
 * controllers this is wrong for, and per-route `@ApiResponse()` decorators for
 * finer control.
 *
 * **Caveat — two applications sharing a controller class in one process** (an
 * e2e suite, a monorepo harness): the first call wins for that class, and a
 * later call with different `validationStatuses` is ignored. This is a
 * constraint of `@nestjs/swagger`, not a cache policy choice — `@ApiResponse`
 * writes its metadata onto the class itself, so both applications necessarily
 * read the same annotations. Give each application its own controller classes
 * if they must be documented differently.
 *
 * Call this inside the lazy document factory passed to `SwaggerModule.setup()`
 * so that decorators are attached before the OpenAPI spec is generated:
 *
 * ```typescript
 * SwaggerModule.setup('/api', app, () => {
 *   applyProblemDetailResponses(app);
 *   return SwaggerModule.createDocument(app, config);
 * });
 * ```
 *
 * Requires `DiscoveryModule` from `@nestjs/core` to be imported in your app module.
 *
 * @param app - The NestJS application instance
 * @param options - Configuration options
 */
export function applyProblemDetailResponses(
  app: INestApplication,
  options?: ApplyProblemDetailResponsesOptions,
): void {
  let discoveryService: DiscoveryService;
  try {
    discoveryService = app.get(DiscoveryService);
  } catch (error) {
    throw new Error(
      'applyProblemDetailResponses requires DiscoveryModule. Add DiscoveryModule (from @nestjs/core) to your application module imports.',
      { cause: error },
    );
  }
  const controllers = discoveryService.getControllers();
  const statuses = options?.statuses ?? [400, 500];
  const validationStatuses = new Set(options?.validationStatuses ?? []);

  for (const controller of controllers) {
    if (!controller.metatype) continue;
    if (options?.filter && !options.filter(controller)) continue;

    const documented = documentedStatuses(controller.metatype);
    const missing = [...new Set(statuses)].filter((status) => !(status in documented));
    if (missing.length === 0) continue;
    ApiExtraModels(ProblemDetailDto, ValidationProblemDetailDto)(controller.metatype);

    for (const status of missing) {
      const dtoClass = validationStatuses.has(status)
        ? ValidationProblemDetailDto
        : ProblemDetailDto;

      ApiResponse({
        status,
        description: http.STATUS_CODES[status] ?? `HTTP ${status}`,
        content: {
          'application/problem+json': {
            schema: { $ref: getSchemaPath(dtoClass) },
          },
        },
      })(controller.metatype);
    }
  }
}
