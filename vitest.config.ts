import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/__tests__/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    // Multi-step jsdom workflows can exceed five seconds on shared Windows
    // runners. Keep local and per-interaction timeouts at their defaults.
    testTimeout: process.env.CI ? 15_000 : undefined,
    restoreMocks: true,
  },
})
