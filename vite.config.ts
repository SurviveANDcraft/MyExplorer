import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

export default defineConfig({
  plugins: [solid()],
  clearScreen: false,
  server: {
    port: 1450,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    outDir: 'dist',
    target: 'chrome110',
    sourcemap: false,
    // The floating "Search from anywhere" box is its own small page.
    rollupOptions: { input: { main: 'index.html', search: 'search.html', vxo: 'vxo.html' } },
  },
});
