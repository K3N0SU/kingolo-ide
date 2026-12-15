const fs = require('node:fs');
const path = require('node:path');

const routesFile = path.join(__dirname, '..', '..', 'api-service', 'dist', 'routes.json');
if (!fs.existsSync(routesFile)) {
  console.error(`missing ${path.relative(process.cwd(), routesFile)}; build api-service first`);
  process.exit(2);
}

const served = new Set(JSON.parse(fs.readFileSync(routesFile, 'utf8')).map((r) => r.route));
const needed = ['GET /cart', 'GET /health'];
const missing = needed.filter((r) => !served.has(r));
for (const r of needed) console.log(`${missing.includes(r) ? 'FAIL' : 'ok  '} ${r}`);
if (missing.length) {
  console.error(`${missing.length} route(s) missing from api-service`);
  process.exit(1);
}
console.log(`contract ok: ${needed.length} routes served by api-service`);
