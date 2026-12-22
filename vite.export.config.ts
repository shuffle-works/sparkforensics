import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EXPORT_TEMPLATE_FILE } from './src/export/template-asset';
import { exportAnalysisGuard } from './scripts/export-analysis-guard.mjs';
import { EXPORT_SOURCE_HASH_FILE, exportSourceHash } from './packages/core/src/load-vendored.js';
import type { Plugin } from 'vite';

// Vite names an HTML build output after the source file's own path relative
// to the config root, not after any rollupOptions.input key: building from
// index.export.html always emits dist-export/index.export.html. The CLI's
// --export-html flag and the export-template vendoring script expect
// index.html, so rename the emitted file in place once the bundle is written.
//
// Vite unconditionally marks the module script tag `crossorigin` (hardcoded in
// its build-html plugin). On a `src`-referenced tag that forces a CORS-mode
// fetch, which Chromium refuses under the `file://` origin. vite-plugin-singlefile
// inlines every asset, but keeps the original tag's attributes, so one inert
// `crossorigin` survives on the inline `<script type="module">` tag. Strip it
// rather than ship a meaningless attribute.
function stripCrossorigin(html: string): string {
  return html.replace(/\s+crossorigin(="[^"]*")?/g, '');
}

// Neither build copies the docs site: an exported dashboard renders its docs
// references as plain text (see DocsLink), so nothing in it links to docs/.
//
// `--mode template` (run by `npm run build`) builds the same app as the
// template for the dashboard's single-file HTML download: no public/ copy,
// and the favicon inlined as a data URI so the downloaded file makes no
// relative request at all. Only the HTML
// is kept, as dist/<EXPORT_TEMPLATE_FILE>; the rest of the scratch outDir
// (worker chunks the export app never starts) is discarded.
const TEMPLATE_OUT_DIR = 'dist-export-template';

function inlineFavicon(html: string): string {
  const faviconHref = 'href="./favicon.svg"';
  if (!html.includes(faviconHref)) throw new Error(`[rename-export-entry] ${faviconHref} not found in the export template`);
  const svg = readFileSync(path.resolve(__dirname, 'public/favicon.svg'));
  return html.replace(faviconHref, `href="data:image/svg+xml;base64,${svg.toString('base64')}"`);
}

function renameExportEntry(templateOnly: boolean) {
  return {
    name: 'rename-export-entry',
    apply: 'build' as const,
    closeBundle(error?: Error) {
      const outDir = path.resolve(__dirname, templateOnly ? TEMPLATE_OUT_DIR : 'dist-export');
      const exportHtmlPath = path.join(outDir, 'index.export.html');
      // A failed build (the export analysis guard, for one) writes no HTML: leave its own error as
      // the one the terminal shows instead of a file-not-found from here.
      if (error || !existsSync(exportHtmlPath)) return;
      const html = stripCrossorigin(readFileSync(exportHtmlPath, 'utf8'));
      if (templateOnly) {
        mkdirSync(path.resolve(__dirname, 'dist'), { recursive: true });
        writeFileSync(path.resolve(__dirname, 'dist', EXPORT_TEMPLATE_FILE), inlineFavicon(html));
        rmSync(outDir, { recursive: true, force: true });
        return;
      }
      renameSync(exportHtmlPath, path.join(outDir, 'index.html'));
      writeFileSync(path.join(outDir, 'index.html'), html);
      // Lets `--export-html` from a checkout tell this build from newer sources.
      writeFileSync(path.join(outDir, EXPORT_SOURCE_HASH_FILE), `${exportSourceHash(__dirname)}\n`);
    },
  };
}

// Live-only modules and the stand-ins the export build resolves them to
// (src/export/live-only-stubs/): the exported dashboard hides every control
// that reaches them, and keeping the real ones out of the graph keeps their
// analysis (analyzer, evidence report, html export) and the ingest path out of
// the file. Matched on the resolved path, so every import style is caught.
const LIVE_ONLY_STUBS: Record<string, string> = {
  'src/store/useIngest.ts': 'src/export/live-only-stubs/useIngest.ts',
  'src/view/useRecentFiles.ts': 'src/export/live-only-stubs/useRecentFiles.ts',
  'src/view/useLogIntake.ts': 'src/export/live-only-stubs/useLogIntake.ts',
  'src/view/EvidenceExport.tsx': 'src/export/live-only-stubs/EvidenceExport.tsx',
  'src/view/core-usage-histogram-data.ts': 'src/export/live-only-stubs/core-usage-histogram-data.ts',
};

function swapLiveOnlyModules(): Plugin {
  return {
    name: 'swap-live-only-modules',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const repoPath = path.relative(__dirname, resolved.id.split('?')[0]).split(path.sep).join('/');
      const stub = LIVE_ONLY_STUBS[repoPath];
      return stub ? path.resolve(__dirname, stub) : resolved;
    },
  };
}

// `--mode guard` (tests/export-analysis-guard.test.ts) only bundles in memory
// to run exportAnalysisGuard over the real graph: nothing is written or renamed.
//
// `--mode docs-widget` (run by `npm run docs:build`) builds the docs site's example app
// (docs-widget.html): the same widgets and guard, as ordinary multi-file output under the docs
// site's public folder, where the detector pages frame it. It is one app for every page, so the
// chunks stay separate files.
const DOCS_WIDGET_OUT_DIR = 'docs-site/public/detector-widget/app';

export default defineConfig(({ mode }) => {
  const templateOnly = mode === 'template';
  const guardOnly = mode === 'guard';
  const docsWidget = mode === 'docs-widget';
  return {
    base: './',
    publicDir: templateOnly || docsWidget ? false : 'public',
    plugins: [
      swapLiveOnlyModules(),
      react(),
      tailwindcss(),
      // Inlines every emitted JS/CSS asset directly into index.html so the
      // export never issues a `type="module" src=`/modulepreload request:
      // those are unconditionally CORS-mode fetches, which Chromium refuses
      // outright under the opaque "null" origin every `file://` page has.
      // `enforce: 'post'` (set by the plugin itself) makes it run its
      // config/generateBundle hooks after the other plugins regardless of
      // array position; it's placed before renameExportEntry() to match the
      // pipeline order: bundle, inline, then rename+cleanup the final HTML.
      ...(docsWidget ? [] : [viteSingleFile()]),
      // Fails the build when the graph reaches analysis or the live ingest path.
      exportAnalysisGuard(__dirname),
      ...(guardOnly || docsWidget ? [] : [renameExportEntry(templateOnly)]),
    ],
    resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
    build: {
      outDir: docsWidget ? DOCS_WIDGET_OUT_DIR : templateOnly ? TEMPLATE_OUT_DIR : 'dist-export',
      target: 'es2022',
      // No `manualChunks` here: vite-plugin-singlefile inlines the whole
      // bundle into one file (it also forces a single JS chunk via its
      // `config` hook), so per-vendor chunk splitting has no effect.
      rollupOptions: {
        input: path.resolve(__dirname, docsWidget ? 'docs-widget.html' : 'index.export.html'),
      },
    },
  };
});
