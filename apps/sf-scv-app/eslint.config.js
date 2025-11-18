import eslintJs from '@eslint/js';
import lwcConfig from '@salesforce/eslint-config-lwc/recommended.js';
import auraConfig from '@salesforce/eslint-plugin-aura';
import stylistic from '@stylistic/eslint-plugin';
import jestPlugin from 'eslint-plugin-jest';
import perfectionist from 'eslint-plugin-perfectionist';
import { defineConfig } from 'eslint/config';
import globals from 'globals';

export default defineConfig([
  {
    files: ['*.js'],
    plugins: {
      perfectionist,
    },
    extends: [
      stylistic.configs.customize({
        semi: true,
      }),
    ],
    rules: {
      'perfectionist/sort-imports': 'error',
    },
  },
  // Aura configuration
  {
    files: ['**/aura/**/*.js'],
    extends: [...auraConfig.configs.recommended, ...auraConfig.configs.locker],
  },

  // LWC configuration
  {
    files: ['**/lwc/**/*.js'],
    extends: [lwcConfig],
  },

  // LWC configuration with override for LWC test files
  {
    files: ['**/lwc/**/*.test.js'],
    extends: [lwcConfig],
    rules: {
      '@lwc/lwc/no-unexpected-wire-adapter-usages': 'off',
    },
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },

  // Jest mocks configuration
  {
    files: ['**/jest-mocks/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      ecmaVersion: 'latest',
      globals: {
        ...globals.node,
        ...globals.es2021,
        ...jestPlugin.environments.globals.globals,
      },
    },
    plugins: {
      eslintJs,
    },
    extends: ['eslintJs/recommended'],
  },
]);
