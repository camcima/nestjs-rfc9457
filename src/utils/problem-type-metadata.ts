import { PROBLEM_TYPE_METADATA_KEY } from '../rfc9457.constants';
import { ProblemTypeMetadata } from '../rfc9457.interfaces';

/** Reads `@ProblemType()` metadata from a thrown value's class, tolerating any value. */
export function readProblemTypeMetadata(exception: unknown): ProblemTypeMetadata | undefined {
  if (typeof exception !== 'object' || exception === null) return undefined;
  const constructor: unknown = exception.constructor;
  if (typeof constructor !== 'function') return undefined;
  return Reflect.getMetadata(PROBLEM_TYPE_METADATA_KEY, constructor) as
    | ProblemTypeMetadata
    | undefined;
}
