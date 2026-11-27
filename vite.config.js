import { defineConfig } from 'vite'

export default defineConfig({
  server: { port: 4731, strictPort: true },
  preview: { port: 4731, strictPort: true },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2500,
  },
})
