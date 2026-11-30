// Second build target: the phone companion app. Reuses components from src/
// (Markdown, types) and emits a tiny HTML shell plus content-hashed,
// code-split JS/CSS chunks that the Rust remote server embeds at compile time
// and serves with immutable caching + gzip — no static hosting, no CDN, works
// behind Cloudflare Tunnel / Tailscale, and lazy-loads xterm/WebGL/office only
// when opened.
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: '/',
  plugins: [react()],
  build: {
    outDir: 'dist-mobile',
    emptyOutDir: true,
    rollupOptions: { input: 'mobile.html' },
    chunkSizeWarningLimit: 1000,
  },
})
