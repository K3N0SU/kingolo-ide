import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  external: ['electron', 'node-pty'],
  logLevel: 'warning',
};

await build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'out/main/main.js' });
await build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'out/main/preload.js' });
console.log('main + preload bundled to out/main');
