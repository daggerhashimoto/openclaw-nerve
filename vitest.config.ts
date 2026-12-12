import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import os from 'os';
import path from 'path';

const ignored = [
  '**/node_modules/**',
  'server-dist/**',  // Exclude compiled server output (contains duplicate .test.js files)
  'bin-dist/**',
  'integrations/*/dist/**',
  '.worktrees/**',
  '.claude/worktrees/**',
];

// With one worker, Vitest hands every file of the VM pool to a single task that
// shares modules between files, and tests start seeing each other's leftovers
// (Testing Library's cleanup is set up for the first file only). So a run with
// --no-file-parallelism gives each web file its own process instead.
const singleWorker = process.argv.includes('--no-file-parallelism');

// Tests that run on Node rather than in a browser-like DOM: the server, the
// install and setup scripts, the bundled OpenClaw plugins under integrations/,
// and parse-time guards that mark themselves
// `@vitest-environment node`.
const nodeTests = [
  'server/**/*.test.ts',
  'scripts/**/*.test.ts',
  'integrations/**/*.test.ts',
  'src/**/*.perf.test.ts',
];

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    testTimeout: 15_000,
    exclude: ignored,
    // At least two workers on small machines, for the same reason.
    maxWorkers: Math.max(2, os.availableParallelism() - 1),
    // Vitest queues projects in name order: `node` files go first, slowest
    // first, then `web` files. Keeping each project's files together lets a
    // VM worker take the next web file without starting over.
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          include: nodeTests,
          exclude: ignored,
          environment: 'node',
          pool: 'forks',
          setupFiles: ['./src/test/setup-node.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'web',
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: [...ignored, ...nodeTests],
          environment: 'jsdom',
          // One jsdom per worker and a fresh VM context per file, instead of a
          // new process per file: starting jsdom was over half the suite's time.
          pool: singleWorker ? 'forks' : 'vmThreads',
          setupFiles: ['./src/test/setup.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      exclude: [
        'node_modules/',
        'server-dist/',
        'bin-dist/',
        '.worktrees/',
        'src/test/',
        '**/*.d.ts',
        '**/*.config.*',
        '**/mockData',
        '**/*.test.{ts,tsx}',
      ],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
