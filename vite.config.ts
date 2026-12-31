import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import { consolePreload } from './scripts/console-preload';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const devTarget = env.VITE_DEV_PROXY_TARGET || '';
  return {
    base: './',
    plugins: [react(), tailwindcss(), consolePreload()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    build: {
      outDir: 'dist',
      modulePreload: {
        polyfill: false,
        // Vite normally omits a single JS leaf from the preload array.
        resolveDependencies: (url, deps, { hostType }) =>
          hostType === 'js' && !deps.length && url.endsWith('.js') ? [url] : deps,
      },
      sourcemap: false,
      target: 'es2020',
      // Keep the React runtime cacheable across changes to console pages.
      rollupOptions: {
        output: {
          // Merge tiny shared helpers without moving entire lazy routes into the shell.
          experimentalMinChunkSize: 8000,
          manualChunks(id) {
            // Keep shared overlay code stable across changes to routes and app state.
            if (/\/node_modules\/(?:@floating-ui|@radix-ui\/react-(?:tooltip|popover|dialog|popper)|sonner|cn)\//.test(id)) {
              return 'overlay-runtime';
            }
            // These shared icons otherwise produce separate 0.2–0.4 kB requests.
            if (/\/lucide(?:-react)?\/dist\/esm\/icons\/(?:plus|arrow-left|clock|clock-3|arrow-up-right|globe|search-x|pencil|circle-exclamation-point|key-round)\.mjs$/.test(id)) {
              return 'list-icons';
            }
            // These co-loaded styles otherwise each block a separate route preload.
            if (/\/src\/(?:components\/(?:JellyRadio|SlidingSegments|mail-artwork|account-toolbar|console-stats)|pages\/(?:console-layout|list-panel))\.css$/.test(id)) {
              return 'list-styles';
            }
            if (/\/src\/components\/(?:inbox-reader|latest-mail-preview|mail-active-background)\.css$/.test(id)) {
              return 'mail-styles';
            }
            if (id.includes('commonjsHelpers.js') ||
              /\/node_modules\/(?:react|react-dom|scheduler|react-router|react-router-dom|next-themes)\//.test(id)) {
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
