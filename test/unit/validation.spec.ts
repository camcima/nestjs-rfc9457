import { BadRequestException, HttpException, ValidationPipe } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsEmail, MinLength, ValidateNested, ValidationError } from 'class-validator';
import { Rfc9457ValidationException } from '../../src/validation/rfc9457-validation.exception';
import { createRfc9457ValidationPipeExceptionFactory } from '../../src/validation/rfc9457-validation-pipe-exception.factory';
import { ProblemDetailsFactory } from '../../src/problem-details.factory';

describe('Rfc9457ValidationException', () => {
  it('extends HttpException, not BadRequestException (BREAKING vs earlier releases (<=0.4.x))', () => {
    const errors: ValidationError[] = [];
    const exception = new Rfc9457ValidationException(errors);
    expect(exception).toBeInstanceOf(HttpException);
    expect(exception).not.toBeInstanceOf(BadRequestException);
  });

  it('preserves validation errors', () => {
    const errors: ValidationError[] = [
      Object.assign(new ValidationError(), {
        property: 'email',
        constraints: { isEmail: 'email must be an email' },
      }),
    ];
    const exception = new Rfc9457ValidationException(errors);
    expect(exception.validationErrors).toBe(errors);
    expect(exception.validationErrors).toHaveLength(1);
    expect((exception.validationErrors[0] as any).property).toBe('email');
  });

  it('has status 400', () => {
    const exception = new Rfc9457ValidationException([]);
    expect(exception.getStatus()).toBe(400);
  });
});

describe('createRfc9457ValidationPipeExceptionFactory', () => {
  it('returns a function', () => {
    const factory = createRfc9457ValidationPipeExceptionFactory();
    expect(typeof factory).toBe('function');
  });

  it('returned function produces Rfc9457ValidationException', () => {
    const factory = createRfc9457ValidationPipeExceptionFactory();
    const errors: ValidationError[] = [
      Object.assign(new ValidationError(), {
        property: 'age',
        constraints: { min: 'age must not be less than 0' },
      }),
    ];
    const result = factory(errors);
    expect(result).toBeInstanceOf(Rfc9457ValidationException);
    expect(result.validationErrors).toBe(errors);
  });

  it('handles empty error arrays', () => {
    const factory = createRfc9457ValidationPipeExceptionFactory();
    const result = factory([]);
    expect(result).toBeInstanceOf(Rfc9457ValidationException);
    expect(result.validationErrors).toHaveLength(0);
  });
});

describe('configurable Tier 2 status', () => {
  it('defaults to 400 with unchanged output shape', () => {
    const factory = new ProblemDetailsFactory({});
    const exception = new Rfc9457ValidationException([
      { property: 'email', constraints: { isEmail: 'email must be an email' } },
    ]);
    const { status, body } = factory.create(exception, { url: '/x', method: 'POST' });
    expect(status).toBe(400);
    expect(body.title).toBe('Bad Request');
    expect(body.detail).toBe('Request validation failed');
  });

  it('renders the configured status for 422', () => {
    const factory = new ProblemDetailsFactory({});
    const exception = new Rfc9457ValidationException(
      [{ property: 'email', constraints: { isEmail: 'email must be an email' } }],
      422,
    );
    const { status, body } = factory.create(exception, { url: '/x', method: 'POST' });
    expect(status).toBe(422);
    expect(body.title).toBe('Unprocessable Entity');
    expect(body.errors).toHaveLength(1);
  });

  it('falls back to "Unknown Error" title for in-range statuses with no HTTP phrase', () => {
    const factory = new ProblemDetailsFactory({});
    const exception = new Rfc9457ValidationException([], 460);
    const { status, body } = factory.create(exception, { url: '/x', method: 'POST' });
    expect(status).toBe(460);
    expect(body.title).toBe('Unknown Error');
  });

  it('pipe exception factory forwards the configured status', () => {
    const exceptionFactory = createRfc9457ValidationPipeExceptionFactory({ status: 422 });
    const exception = exceptionFactory([]);
    expect(exception.getStatus()).toBe(422);
  });

  it('pipe exception factory defaults to 400', () => {
    const exceptionFactory = createRfc9457ValidationPipeExceptionFactory();
    expect(exceptionFactory([]).getStatus()).toBe(400);
  });

  it('pipe exception factory rejects non-error statuses at configuration time', () => {
    expect(() => createRfc9457ValidationPipeExceptionFactory({ status: 200 })).toThrow(RangeError);
  });

  it('constructor rejects an out-of-range status even on direct construction', () => {
    expect(() => new Rfc9457ValidationException([], 200)).toThrow(RangeError);
  });

  it('constructor accepts the boundary status 599', () => {
    expect(() => new Rfc9457ValidationException([], 599)).not.toThrow();
  });

  it('constructor rejects non-integer statuses (NaN comparisons are always false)', () => {
    expect(() => new Rfc9457ValidationException([], NaN)).toThrow(RangeError);
    expect(() => new Rfc9457ValidationException([], 400.5)).toThrow(RangeError);
  });

  it('pipe exception factory rejects non-integer statuses', () => {
    expect(() => createRfc9457ValidationPipeExceptionFactory({ status: NaN })).toThrow(RangeError);
    expect(() => createRfc9457ValidationPipeExceptionFactory({ status: 400.5 })).toThrow(
      RangeError,
    );
  });
});

// class-validator copies the whole request DTO onto every error (`target`)
// and the rejected value onto its entry (`value`) unless the app opts out.
// Nest's default exceptionFactory discards both; ours must not widen that,
// because the exception is a long-lived object that loggers and error
// trackers serialize by walking its own enumerable properties.
describe('pipe exception factory strips request data', () => {
  class AddressDto {
    @MinLength(5)
    zip!: string;

    @MinLength(1)
    securityAnswer!: string;
  }

  class RegisterDto {
    @IsEmail()
    email!: string;

    @MinLength(12)
    password!: string;

    @ValidateNested()
    @Type(() => AddressDto)
    address!: AddressDto;
  }

  const payload = {
    email: 'not-an-email',
    password: 'hunter2',
    address: { zip: '12', securityAnswer: 'fluffy' },
  };

  async function validateThroughPipe(): Promise<Rfc9457ValidationException> {
    const pipe = new ValidationPipe({
      exceptionFactory: createRfc9457ValidationPipeExceptionFactory(),
    });
    try {
      await pipe.transform(payload, { type: 'body', metatype: RegisterDto });
    } catch (error) {
      return error as Rfc9457ValidationException;
    }
    throw new Error('expected validation to fail');
  }

  function collect(errors: unknown[]): ValidationError[] {
    return (errors as ValidationError[]).flatMap((e) => [e, ...collect(e.children ?? [])]);
  }

  it('removes target and value from every entry, including nested children', async () => {
    const exception = await validateThroughPipe();
    const entries = collect(exception.validationErrors);
    expect(entries.length).toBeGreaterThan(3);
    for (const entry of entries) {
      expect(entry).not.toHaveProperty('target');
      expect(entry).not.toHaveProperty('value');
    }
  });

  it('leaves no request value reachable from the exception', async () => {
    const exception = await validateThroughPipe();
    const serialized = JSON.stringify(exception.validationErrors);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('fluffy');
    expect(serialized).not.toContain('not-an-email');
  });

  it('keeps entries as ValidationError instances with their constraints', async () => {
    const exception = await validateThroughPipe();
    const [email] = exception.validationErrors as ValidationError[];
    expect(email).toBeInstanceOf(ValidationError);
    expect(email.property).toBe('email');
    expect(email.constraints).toEqual({ isEmail: 'email must be an email' });
  });

  it('renders the same problem body as before', async () => {
    const exception = await validateThroughPipe();
    const { body } = new ProblemDetailsFactory().create(exception, {
      url: '/register',
      method: 'POST',
    });
    expect(body.errors).toEqual([
      { property: 'email', constraints: { isEmail: 'email must be an email' } },
      {
        property: 'password',
        constraints: { minLength: 'password must be longer than or equal to 12 characters' },
      },
      {
        property: 'address',
        children: [
          {
            property: 'zip',
            constraints: { minLength: 'zip must be longer than or equal to 5 characters' },
          },
        ],
      },
    ]);
  });

  it('tolerates entries that are not objects', () => {
    const factory = createRfc9457ValidationPipeExceptionFactory();
    const result = factory([null, 'oops', 42]);
    expect(result.validationErrors).toEqual([null, 'oops', 42]);
  });

  it('survives a cycle through children', () => {
    const a = Object.assign(new ValidationError(), { property: 'a', value: 'secret' });
    a.children = [a];
    const result = createRfc9457ValidationPipeExceptionFactory()([a]);
    expect(result.validationErrors[0]).not.toHaveProperty('value');
  });

  it('does not strip on direct construction (the escape hatch for raw errors)', () => {
    const entry = Object.assign(new ValidationError(), {
      property: 'password',
      value: 'hunter2',
      target: { password: 'hunter2' },
    });
    const exception = new Rfc9457ValidationException([entry]);
    expect(exception.validationErrors[0]).toHaveProperty('value', 'hunter2');
    expect(exception.validationErrors[0]).toHaveProperty('target');
  });
});
