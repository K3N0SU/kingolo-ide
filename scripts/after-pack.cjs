const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  const arch = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }[context.arch] ?? 'x64';
  const platform = context.electronPlatformName;
  const name = `typescript-${platform}-${arch}`;
  const from = path.join(context.packager.projectDir, 'node_modules', '@typescript', name, 'lib');
  if (!fs.existsSync(from)) return;
  const resources = platform === 'darwin' ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources') : path.join(context.appOutDir, 'resources');
  const to = path.join(resources, 'app.asar.unpacked', 'node_modules', '@typescript', name, 'lib');
  fs.mkdirSync(to, { recursive: true });
  for (const f of fs.readdirSync(from)) if (f.endsWith('.d.ts')) fs.copyFileSync(path.join(from, f), path.join(to, f));
};
