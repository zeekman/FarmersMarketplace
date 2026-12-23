import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.js',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'lcov'],
      reportsDirectory: './coverage',
      // Global floor (#1918); critical modules must stay well covered.
      thresholds: {
        lines: 60,
        branches: 60,
        functions: 60,
        statements: 60,
        'src/utils/**': {
          lines: 85,
          branches: 85,
        },
        'src/api/**': {
          lines: 85,
          branches: 85,
        },
        'src/hooks/useCheckout.js': {
          lines: 85,
          branches: 85,
        },
        'src/context/AuthContext.jsx': {
          lines: 85,
          branches: 85,
        },
      },
    },
  },
});
