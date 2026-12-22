import { Rfc9457ModuleOptions } from '../rfc9457.interfaces';
import { isErrorStatus } from './http-error';

const INSTANCE_STRATEGIES: readonly unknown[] = ['request-uri', 'uuid', 'none'];

type Rule = [expected: string, isValid: (value: unknown) => boolean];

const booleanRule: Rule = ['a boolean', (value) => typeof value === 'boolean'];
const functionRule: Rule = ['a function', (value) => typeof value === 'function'];

const RULES: Record<keyof Rfc9457ModuleOptions, Rule> = {
  typeBaseUri: ['a string', (value) => typeof value === 'string'],
  instanceStrategy: [
    "'request-uri', 'uuid', 'none' or a function",
    (value) => typeof value === 'function' || INSTANCE_STRATEGIES.includes(value),
  ],
  validationStatuses: [
    'an array of error statuses (400-599)',
    (value) => Array.isArray(value) && value.every(isErrorStatus),
  ],
  catchAllExceptions: booleanRule,
  suppress5xxDetail: booleanRule,
  exceptionMapper: functionRule,
  validationExceptionMapper: functionRule,
  onUnhandled: functionRule,
  onProblem: functionRule,
  responseHeaders: functionRule,
};

/**
 * Rejects malformed options at startup. They often come from environment
 * variables, where the declared types are not enforced: the string `'false'`
 * would otherwise enable a boolean option, and a mistyped strategy would be
 * ignored. A nil value means "not set".
 */
export function validateOptions(options: Rfc9457ModuleOptions): Rfc9457ModuleOptions {
  for (const [name, [expected, isValid]] of Object.entries(RULES)) {
    const value: unknown = options[name as keyof Rfc9457ModuleOptions];
    if (value !== undefined && value !== null && !isValid(value)) {
      throw new TypeError(
        `Rfc9457Module: option "${name}" must be ${expected}, got ${typeof value} ${JSON.stringify(value)}`,
      );
    }
  }
  return options;
}
