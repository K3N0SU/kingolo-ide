const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, 'src');
const files = fs.readdirSync(src).filter((f) => f.endsWith('.js')).sort();
const out = files.map((f) => `// ${f}\n` + fs.readFileSync(path.join(src, f), 'utf8')).join('\n');
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'dist', 'bundle.js'), out);
console.log(`bundled ${files.length} file(s), ${out.length} bytes`);
