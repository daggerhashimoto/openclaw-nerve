import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores([
    'dist',
    'server-dist',
    'bin-dist',
    '.worktrees',
    '.claude/**',
    'coverage/**',
    'integrations/*/dist',
    'integrations/*/node_modules',
  ]),
  {
    files: ['src/**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      // Enforce exhaustive deps for useEffect, useCallback, useMemo
      // This prevents stale closure bugs and ensures effects run when dependencies change
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  // Node.js server, CLI, scripts, integrations, and build configs — use Node globals without React rules
  {
    files: [
      'server/**/*.ts',
      'scripts/**/*.ts',
      'bin/**/*.ts',
      'integrations/**/*.ts',
      '*.config.ts',
    ],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.node,
    },
  },
])
