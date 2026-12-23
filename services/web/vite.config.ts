/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Координатор по умолчанию на 5080, как в README координатора
const coordinator = process.env.COORDINATOR_URL ?? 'http://localhost:5080'
const regression = process.env.REGRESSION_URL ?? 'http://127.0.0.1:5081'

export default defineConfig({
  plugins: [react()],
  server: {
    // Браузер ходит на /api того же origin, поэтому CORS в координаторе не нужен
    proxy: {
      '/api/regression': {
        target: regression,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
      '/api': {
        target: coordinator,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  test: {
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
  },
})
