import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4103',
      '/oracle': 'http://127.0.0.1:4103',
      '/ens': 'http://127.0.0.1:4103',
    },
  },
});
