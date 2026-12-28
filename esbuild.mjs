import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';

const args = new Set(process.argv.slice(2));
const test = args.has('--test');
const common = { bundle: true, logLevel: 'info', sourcemap: true };
const text = { '.css': 'text', '.ps1': 'text', '.md': 'text' };

if (test) {
  await esbuild.build({
    ...common,
    entryPoints: readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`),
    outdir: 'dist-test',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: 'inline',
    loader: text,
    outExtension: { '.js': '.cjs' },
  });
} else {
  await Promise.all([
    esbuild.build({ ...common, entryPoints: ['src/factory/main.ts'], outfile: 'dist/factory.cjs', platform: 'node', format: 'cjs', target: 'node20', loader: text }),
    esbuild.build({ ...common, entryPoints: ['src/web/main.ts'], outfile: 'dist/web/app.js', platform: 'browser', format: 'iife', target: 'es2020', minify: true }),
    esbuild.build({ ...common, entryPoints: ['src/web/style.css'], outfile: 'dist/web/app.css', minify: true, sourcemap: false }),
    // pdf.js, served by the factory itself and loaded only when a PDF is attached.
    esbuild.build({ ...common, entryPoints: ['src/web/pdf.ts'], outfile: 'dist/web/pdf.js', platform: 'browser', format: 'esm', target: 'es2022', minify: true, sourcemap: false }),
  ]);
  mkdirSync('dist/web', { recursive: true });
  copyFileSync('src/web/index.html', 'dist/web/index.html');
  copyFileSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'dist/web/pdf.worker.mjs');
}
