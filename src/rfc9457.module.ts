import { DynamicModule, Module, Provider } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ProblemDetailsFactory } from './problem-details.factory';
import { Rfc9457ExceptionFilter } from './rfc9457.exception-filter';
import { RFC9457_MODULE_OPTIONS } from './rfc9457.constants';
import {
  Rfc9457AsyncModuleOptions,
  Rfc9457ModuleOptions,
  Rfc9457OptionsFactory,
} from './rfc9457.interfaces';
import { validateOptions } from './utils/validate-options';

/**
 * Nest injects a factory's result verbatim, so a factory resolving to
 * `undefined`/`null` (e.g. `config.get('rfc9457')!` with the key absent) would
 * otherwise reach the filter and break every error response at the first
 * option read. Treat it as "no options", like `forRoot()` does. Anything else
 * is validated, so a malformed option fails at startup.
 */
function normalizeOptions(options: Rfc9457ModuleOptions | null | undefined): Rfc9457ModuleOptions {
  return validateOptions(options ?? {});
}

async function createOptionsFromFactory(
  factory: Rfc9457OptionsFactory,
): Promise<Rfc9457ModuleOptions> {
  return normalizeOptions(await factory.createRfc9457Options());
}

@Module({})
export class Rfc9457Module {
  static forRoot(options: Rfc9457ModuleOptions = {}): DynamicModule {
    return {
      module: Rfc9457Module,
      global: true,
      providers: [
        {
          provide: RFC9457_MODULE_OPTIONS,
          useValue: normalizeOptions(options),
        },
        ProblemDetailsFactory,
        Rfc9457ExceptionFilter,
        {
          provide: APP_FILTER,
          useExisting: Rfc9457ExceptionFilter,
        },
      ],
      exports: [ProblemDetailsFactory, RFC9457_MODULE_OPTIONS],
    };
  }

  static forRootAsync(options: Rfc9457AsyncModuleOptions): DynamicModule {
    const asyncProviders = this.createAsyncProviders(options);
    return {
      module: Rfc9457Module,
      global: true,
      imports: options.imports || [],
      providers: [
        ...asyncProviders,
        ProblemDetailsFactory,
        Rfc9457ExceptionFilter,
        {
          provide: APP_FILTER,
          useExisting: Rfc9457ExceptionFilter,
        },
      ],
      exports: [ProblemDetailsFactory, RFC9457_MODULE_OPTIONS],
    };
  }

  private static createAsyncProviders(options: Rfc9457AsyncModuleOptions): Provider[] {
    const { useFactory } = options;
    if (useFactory) {
      return [
        {
          provide: RFC9457_MODULE_OPTIONS,
          useFactory: async (...args: unknown[]) => normalizeOptions(await useFactory(...args)),
          inject: options.inject || [],
        },
      ];
    }
    if (options.useClass) {
      return [
        {
          provide: options.useClass,
          useClass: options.useClass,
        },
        {
          provide: RFC9457_MODULE_OPTIONS,
          useFactory: createOptionsFromFactory,
          inject: [options.useClass],
        },
      ];
    }
    if (options.useExisting) {
      return [
        {
          provide: RFC9457_MODULE_OPTIONS,
          useFactory: createOptionsFromFactory,
          inject: [options.useExisting],
        },
      ];
    }
    throw new Error(
      'Rfc9457Module.forRootAsync() requires one of: useFactory, useClass, or useExisting',
    );
  }
}
