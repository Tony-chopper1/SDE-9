import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  base: './',
  test: {
    environment: 'jsdom',
    globals: true,

    // Keep Playwright tests and compiled/packaged desktop builds separate from Vitest
    exclude: [...configDefaults.exclude, 'e2e/**', 'dist-desktop/**', 'release/**'],

    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/main.tsx', 'src/**/*.d.ts', 'src/__tests__/**'],
    },
  },
});