import { chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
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
    // Only the published reader is shared across build UID and runtime UID 10001.
    writeBundle(_, bundle) {
      if (process.platform === 'win32') return;
      const dir = here('../dist-reader');
      for (const name of ['', 'viewer-assets', ...Object.keys(bundle)]) {
        const path = join(dir, name);
        const item = lstatSync(path);
        if (item.isSymbolicLink()) this.error('Unexpected symlink in public reader');
        chmodSync(path, item.isDirectory() ? 0o755 : 0o644);
      }
    },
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
