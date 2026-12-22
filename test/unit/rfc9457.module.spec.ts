import { Test } from '@nestjs/testing';
import { HttpAdapterHost } from '@nestjs/core';
import { Rfc9457Module } from '../../src/rfc9457.module';
import { ProblemDetailsFactory } from '../../src/problem-details.factory';
import { RFC9457_MODULE_OPTIONS } from '../../src/rfc9457.constants';
import { Rfc9457ModuleOptions, Rfc9457OptionsFactory } from '../../src/rfc9457.interfaces';
import { Injectable, Module } from '@nestjs/common';

const mockAdapterHost = {
  httpAdapter: {
    setHeader: vi.fn(),
    reply: vi.fn(),
  },
};

describe('Rfc9457Module', () => {
  describe('forRoot()', () => {
    it('registers ProblemDetailsFactory as a provider', async () => {
      const module = await Test.createTestingModule({
        imports: [Rfc9457Module.forRoot()],
      })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();

      const factory = module.get(ProblemDetailsFactory);
      expect(factory).toBeInstanceOf(ProblemDetailsFactory);
    });

    it('registers module options with defaults', async () => {
      const module = await Test.createTestingModule({
        imports: [Rfc9457Module.forRoot()],
      })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();

      const options = module.get(RFC9457_MODULE_OPTIONS);
      expect(options).toEqual({});
    });

    it('passes custom options through', async () => {
      const module = await Test.createTestingModule({
        imports: [
          Rfc9457Module.forRoot({
            typeBaseUri: 'https://example.com/problems',
            catchAllExceptions: true,
          }),
        ],
      })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();

      const options: Rfc9457ModuleOptions = module.get(RFC9457_MODULE_OPTIONS);
      expect(options.typeBaseUri).toBe('https://example.com/problems');
      expect(options.catchAllExceptions).toBe(true);
    });
  });

  describe('forRootAsync()', () => {
    it('supports useFactory', async () => {
      const module = await Test.createTestingModule({
        imports: [
          Rfc9457Module.forRootAsync({
            useFactory: () => ({
              typeBaseUri: 'https://example.com/async',
            }),
          }),
        ],
      })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();

      const options: Rfc9457ModuleOptions = module.get(RFC9457_MODULE_OPTIONS);
      expect(options.typeBaseUri).toBe('https://example.com/async');
    });

    it('supports useClass', async () => {
      @Injectable()
      class TestOptionsFactory implements Rfc9457OptionsFactory {
        createRfc9457Options(): Rfc9457ModuleOptions {
          return { instanceStrategy: 'uuid' };
        }
      }

      const module = await Test.createTestingModule({
        imports: [
          Rfc9457Module.forRootAsync({
            useClass: TestOptionsFactory,
          }),
        ],
      })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();

      const options: Rfc9457ModuleOptions = module.get(RFC9457_MODULE_OPTIONS);
      expect(options.instanceStrategy).toBe('uuid');
    });

    it('supports useExisting', async () => {
      @Injectable()
      class ExistingOptionsFactory implements Rfc9457OptionsFactory {
        createRfc9457Options(): Rfc9457ModuleOptions {
          return { catchAllExceptions: true };
        }
      }

      @Module({
        providers: [ExistingOptionsFactory],
        exports: [ExistingOptionsFactory],
      })
      class ExistingOptionsModule {}

      const module = await Test.createTestingModule({
        imports: [
          ExistingOptionsModule,
          Rfc9457Module.forRootAsync({
            imports: [ExistingOptionsModule],
            useExisting: ExistingOptionsFactory,
          }),
        ],
      })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();

      const options: Rfc9457ModuleOptions = module.get(RFC9457_MODULE_OPTIONS);
      expect(options.catchAllExceptions).toBe(true);
    });

    it('throws a descriptive error when no provider strategy is given', () => {
      expect(() => Rfc9457Module.forRootAsync({})).toThrow(/useFactory, useClass, or useExisting/);
    });
  });

  // A nil options value (e.g. `config.get('rfc9457')!` with the key absent)
  // passes the type checker and Nest injects it verbatim. Left as-is it breaks
  // every error response at the first `this.options.<x>` read in the filter,
  // so it is normalized to the same `{}` default `forRoot()` uses.
  describe('nil options normalization', () => {
    async function resolveOptions(imports: unknown[]): Promise<Rfc9457ModuleOptions> {
      const module = await Test.createTestingModule({ imports: imports as never[] })
        .overrideProvider(HttpAdapterHost)
        .useValue(mockAdapterHost)
        .compile();
      return module.get(RFC9457_MODULE_OPTIONS);
    }

    it.each([undefined, null])('normalizes a useFactory result of %s to {}', async (nil) => {
      const options = await resolveOptions([
        Rfc9457Module.forRootAsync({ useFactory: () => nil as unknown as Rfc9457ModuleOptions }),
      ]);
      expect(options).toEqual({});
    });

    it('normalizes an async useFactory resolving to undefined', async () => {
      const options = await resolveOptions([
        Rfc9457Module.forRootAsync({
          useFactory: async () => undefined as unknown as Rfc9457ModuleOptions,
        }),
      ]);
      expect(options).toEqual({});
    });

    it('still passes useFactory injected dependencies through', async () => {
      const CONFIG = Symbol('CONFIG');
      @Module({
        providers: [{ provide: CONFIG, useValue: { catchAllExceptions: true } }],
        exports: [CONFIG],
      })
      class ConfigModule {}

      const options = await resolveOptions([
        Rfc9457Module.forRootAsync({
          imports: [ConfigModule],
          inject: [CONFIG],
          useFactory: (config: Rfc9457ModuleOptions) => config,
        }),
      ]);
      expect(options.catchAllExceptions).toBe(true);
    });

    it('normalizes a useClass factory returning null', async () => {
      @Injectable()
      class NullOptionsFactory implements Rfc9457OptionsFactory {
        createRfc9457Options(): Rfc9457ModuleOptions {
          return null as unknown as Rfc9457ModuleOptions;
        }
      }
      const options = await resolveOptions([
        Rfc9457Module.forRootAsync({ useClass: NullOptionsFactory }),
      ]);
      expect(options).toEqual({});
    });

    it('normalizes a useExisting factory resolving to undefined', async () => {
      @Injectable()
      class UndefinedOptionsFactory implements Rfc9457OptionsFactory {
        async createRfc9457Options(): Promise<Rfc9457ModuleOptions> {
          return undefined as unknown as Rfc9457ModuleOptions;
        }
      }
      @Module({ providers: [UndefinedOptionsFactory], exports: [UndefinedOptionsFactory] })
      class UndefinedOptionsModule {}

      const options = await resolveOptions([
        Rfc9457Module.forRootAsync({
          imports: [UndefinedOptionsModule],
          useExisting: UndefinedOptionsFactory,
        }),
      ]);
      expect(options).toEqual({});
    });

    it('normalizes forRoot(null) to {}', async () => {
      const options = await resolveOptions([
        Rfc9457Module.forRoot(null as unknown as Rfc9457ModuleOptions),
      ]);
      expect(options).toEqual({});
    });
  });
});

describe('option validation', () => {
  const invalid: [string, unknown][] = [
    ['typeBaseUri', 42],
    ['instanceStrategy', 'request_uri'],
    ['validationStatuses', 400],
    ['validationStatuses', ['400']],
    ['validationStatuses', [200]],
    ['catchAllExceptions', 'false'],
    ['suppress5xxDetail', 'true'],
    ['exceptionMapper', {}],
    ['validationExceptionMapper', {}],
    ['responseHeaders', {}],
    ['onUnhandled', {}],
    ['onProblem', {}],
  ];

  it.each(invalid)('forRoot() rejects an invalid %s (%j)', (name, value) => {
    expect(() => Rfc9457Module.forRoot({ [name]: value })).toThrow(name);
  });

  it('forRootAsync() rejects invalid options at startup', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          Rfc9457Module.forRootAsync({
            useFactory: () => ({ catchAllExceptions: 'false' as unknown as boolean }),
          }),
        ],
      }).compile(),
    ).rejects.toThrow('catchAllExceptions');
  });

  it('accepts valid, undefined and null values', () => {
    expect(() =>
      Rfc9457Module.forRoot({
        typeBaseUri: undefined,
        instanceStrategy: () => undefined,
        validationStatuses: [400, 422],
        catchAllExceptions: false,
        exceptionMapper: null as unknown as undefined,
      }),
    ).not.toThrow();
    for (const instanceStrategy of ['none', 'uuid', 'request-uri'] as const) {
      expect(() => Rfc9457Module.forRoot({ instanceStrategy })).not.toThrow();
    }
  });
});
