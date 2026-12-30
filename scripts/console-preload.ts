import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { transformWithEsbuild, type Plugin } from 'vite';

// Keep Vite's chunk graph, relative paths and CSS splitting. Only replace
// the resource scheduler, including for nested imports in lazy chunks.
export function consolePreload(): Plugin {
  let installed = false;
  return {
    name: 'yuond-console-preload',
    apply: 'build',
    enforce: 'post',
    transform(_, id) {
      if (id !== '\0vite/preload-helper.js') return;
      installed = true;
      return 'export const __vitePreload = window.__yuondPreload;';
    },
    generateBundle: {
      order: 'post',
      async handler(_, bundle) {
        const entry = bundle['index.html'];
        if (!installed || entry?.type !== 'asset') this.error('Unexpected Vite preload helper or entry');
        const integrity: Record<string, string> = {};
        for (const [file, item] of Object.entries(bundle)) {
          if (!/^assets\/[\w.-]+\.(js|css)$/.test(file)) continue;
          const bytes = item.type === 'chunk' ? item.code : item.source;
          integrity[file.slice(7)] = createHash('sha256').update(bytes).digest('base64');
        }

        const tags: string[] = [];
        const html = String(entry.source).replace(
          /<script type="module"[^>]* src="\.\/assets\/[^"]+\.js"><\/script>|<link rel="(?:modulepreload|stylesheet)"[^>]* href="\.\/assets\/[^"]+">/g,
          tag => { tags.push(tag); return ''; }
        );
        if (tags.filter(tag => tag.startsWith('<script')).length !== 1 ||
            !tags.some(tag => tag.includes('rel="stylesheet"')) || !html.includes('</body>')) {
          this.error('Vite changed its HTML entry format');
        }
        const source = readFileSync(new URL('./console-boot.js', import.meta.url), 'utf8');
        const { code } = await transformWithEsbuild(source, 'console-boot.js', {
          target: 'es2020', minify: true, charset: 'utf8',
        });
        // Keep parser prefetching from running the graph before it is verified.
        const runtime = code.replace('__CONSOLE_INTEGRITY__', JSON.stringify(integrity));
        entry.source = html.replace('</body>', () => '<template id="console-entry">' + tags.join('\n') +
          '</template>\n<script>' + runtime + '</script>\n  </body>');
      },
    },
  };
}
