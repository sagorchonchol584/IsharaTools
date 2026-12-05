import * as fs from 'node:fs';
import * as path from 'node:path';
import { build } from 'esbuild';

const rootDir = path.resolve(import.meta.dirname, '..');
const webDir = path.join(rootDir, 'web');
const publicDir = path.join(rootDir, 'public');

fs.mkdirSync(publicDir, { recursive: true });

await build({
  entryPoints: [path.join(webDir, 'app.ts')],
  bundle: true,
  minify: true,
  sourcemap: true,
  platform: 'browser',
  target: ['es2022', 'chrome110'],
  outfile: path.join(publicDir, 'app.js'),
});

fs.copyFileSync(path.join(webDir, 'index.html'), path.join(publicDir, 'index.html'));
fs.copyFileSync(path.join(webDir, 'styles.css'), path.join(publicDir, 'styles.css'));
fs.copyFileSync(
  path.join(rootDir, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'),
  path.join(publicDir, 'xterm.css')
);

console.log('Built IsharaTools web assets into public/');
