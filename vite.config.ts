import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const devTarget = env.VITE_DEV_PROXY_TARGET || '';
  return {
    base: './',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      target: 'es2020',
      // Keep the React runtime cacheable across changes to console pages.
      rollupOptions: {
        output: {
          // Merge tiny shared helpers without moving entire lazy routes into the shell.
          experimentalMinChunkSize: 8000,
          manualChunks(id) {
            // These co-loaded styles otherwise each block a separate route preload.
            if (/\/src\/(?:components\/(?:JellyRadio|SlidingSegments|mail-artwork)|pages\/(?:console-layout|list-panel))\.css$/.test(id)) {
              return 'list-styles';
            }
            if (/\/src\/components\/(?:inbox-reader|latest-mail-preview|mail-active-background)\.css$/.test(id)) {
              return 'mail-styles';
            }
            if (id.includes('commonjsHelpers.js') ||
              /\/node_modules\/(?:react|react-dom|scheduler|react-router|react-router-dom)\//.test(id)) {
              return 'ui-runtime';
            }
          },
        },
      },
    },
    server: devTarget
      ? {
          proxy: {
            '/admin/api': {
              target: devTarget,
              changeOrigin: true,
              secure: false,
            },
          },
        }
      : undefined,
  };
});
