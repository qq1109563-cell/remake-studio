import path from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  server: { port: 5174, proxy: { '/api': 'http://127.0.0.1:5180', '/files': 'http://127.0.0.1:5180' } },
  // 包大头是玻璃效果用的 three.js，每个页面都要用，拆分也省不了加载；网页从本机加载，900KB 不影响速度
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1000 },
})
