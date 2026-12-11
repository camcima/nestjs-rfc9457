import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.{spec,e2e-spec}.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
      include: ['src/**/*.ts'],
      exclude: ['src/**/index.ts'],
      // Per-metric floors at the current levels (all four are 100% today): enough to
      // catch a real regression in coverage.
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
  plugins: [
    // Transform TypeScript with SWC so `emitDecoratorMetadata` is honored.
    // NestJS DI and class-validator rely on the `design:type` metadata that
    // Vitest's default esbuild transform does not emit.
    swc.vite({
      module: { type: 'es6' },
      jsc: {
        target: 'es2022',
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    }),
  ],
});
