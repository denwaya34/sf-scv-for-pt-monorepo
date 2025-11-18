// @ts-check

import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import importPlugin from 'eslint-plugin-import';
import perfectionist from 'eslint-plugin-perfectionist';
import reactDom from 'eslint-plugin-react-dom';
import reactHooks from 'eslint-plugin-react-hooks';
import reactX from 'eslint-plugin-react-x';
import unusedImports from 'eslint-plugin-unused-imports';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
const jsExtStr = ['js', 'jsx', 'cjs', 'mjs'].join(',');
const tsExtStr = ['ts', 'tsx', 'cts', 'mts', 'd.ts'].join(',');
const jsAndTsExtStr = [jsExtStr, tsExtStr].join(',');
import vitest from '@vitest/eslint-plugin';
import reactRefresh from 'eslint-plugin-react-refresh';

const __dirname = import.meta.dirname;

export default defineConfig([
  globalIgnores([
    'dist',
  ]),
  {
    files: [`**/*.{${jsAndTsExtStr}}`],
    extends: [
      js.configs.recommended,
      stylistic.configs.customize({
        semi: true,
      }),
    ],
    plugins: {
      'unused-imports': unusedImports,
      perfectionist,
    },
    settings: {
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
          noWarnOnMultipleProjects: true,
          project: [
            './tsconfig.node.json',
            './tsconfig.app.json',
          ],
        },
      },
    },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        project: [
          './tsconfig.node.json',
          './tsconfig.app.json',
        ],
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      'curly': 'error',
      'arrow-body-style': ['error', 'always'],
      'perfectionist/sort-imports': 'error',
      'unused-imports/no-unused-imports': 'error',
      'unused-imports/no-unused-vars': [
        'warn',
        {
          args: 'after-used',
          argsIgnorePattern: '^_',
          vars: 'all',
          varsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: [
      `**/*.{${jsExtStr}}`,
    ],
    extends: [
      importPlugin.flatConfigs.recommended,
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-unused-vars': 'off',
      'import/no-dynamic-require': 'warn',
      'import/no-nodejs-modules': 'warn',
    },
  },
  {
    files: [
      `**/*.{${tsExtStr}}`,
    ],
    extends: [
      importPlugin.flatConfigs.recommended,
      importPlugin.flatConfigs.typescript,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
      reactX.configs['recommended-typescript'],
      reactDom.configs.recommended,
    ],
    rules: {
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/consistent-type-imports': ['error', {
        prefer: 'type-imports',
        fixStyle: 'inline-type-imports',
      }],
      '@typescript-eslint/consistent-type-exports': 'error',
    },
  },
  {
    files: ['tests/**'],
    ...vitest.configs.recommended,
  },
]);
