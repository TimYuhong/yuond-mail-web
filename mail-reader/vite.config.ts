import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here('.'),
  publicDir: false,
  resolve: { alias: { '@': here('../src') } },
  plugins: [react(), tailwindcss(), {
    name: 'reader-isolation',
    generateBundle(_, bundle) {
      for (const asset of Object.values(bundle)) {
        if (asset.type !== 'chunk') continue;
        const forbidden = Object.keys(asset.modules).find(id =>
          /\/src\/(?:pages\/|context[s]?\/|App\.|lib\/(?:api|admin|auth)\.)/.test(id.replaceAll('\\', '/')));
        if (forbidden || asset.code.includes('/admin/api')) {
          this.error('Unexpected admin dependency in public viewer: ' + (forbidden || asset.fileName));
        }
      }
    },
  }],
  build: {
    outDir: here('../dist-reader'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2020',
    assetsDir: 'viewer-assets',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return 'reader-runtime';
        },
        entryFileNames: 'viewer-assets/reader-[hash].js',
        chunkFileNames: 'viewer-assets/reader-[hash].js',
        assetFileNames: 'viewer-assets/reader-[hash][extname]',
      },
    },
  },
});
