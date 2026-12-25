import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { minServerVersion, workspaceVersion } from '../../scripts/release-version.mjs';

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(workspaceVersion()),
    __MIN_SERVER_VERSION__: JSON.stringify(minServerVersion()),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    host: '0.0.0',
  },
});
