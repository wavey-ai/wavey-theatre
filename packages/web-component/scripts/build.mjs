import { build } from 'esbuild';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outdir = path.join(root, 'dist');
await mkdir(outdir, { recursive: true });

const common = {
  entryPoints: [path.join(root, 'src/index.ts')],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
  legalComments: 'none',
  banner: { js: '/* @wavey/player (<wavey-player>) — wavey.io, powered by Needletail */' },
  logLevel: 'warning',
};

await build({ ...common, format: 'esm', outfile: path.join(outdir, 'wavey-player.mjs') });
await build({
  ...common,
  format: 'iife',
  globalName: 'WaveyPlayer',
  minify: true,
  outfile: path.join(outdir, 'wavey-player.iife.js'),
});

for (const f of ['wavey-player.mjs', 'wavey-player.iife.js']) {
  const s = await stat(path.join(outdir, f));
  console.log(`dist/${f}  ${(s.size / 1024).toFixed(1)} KiB`);
}
