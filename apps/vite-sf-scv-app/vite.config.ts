import { certificateFor } from 'devcert';
import { defineConfig } from 'vite';
import { checker } from 'vite-plugin-checker';
import tsconfigPaths from 'vite-tsconfig-paths';

// https://vite.dev/config/
export default defineConfig(async () => {
  const { key, cert } = await certificateFor('localhost');
  return {
    plugins: [
      tsconfigPaths(),
      checker({
        typescript: true,
        eslint: {
          useFlatConfig: true,
          lintCommand: 'eslint "./src/**/*.{ts,tsx}"',
        },
      }),
    ],
    server: {
      strictPort: true,
      host: true,
      port: 5173,
      https: {
        key,
        cert,
      },
    },
  };
});
