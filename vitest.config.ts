import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    env: { JIRALLM_DAYS_OFF_FILE: '' }, // Not the days off set on this computer.
    clearMocks: true,
  },
});
