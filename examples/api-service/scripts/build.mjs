import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const routes = await import(pathToFileURL(path.join(root, 'src', 'routes.js')).href);
const table = Object.entries(routes.default).map(([route, handler]) => ({ route, handler: handler.name }));
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'routes.json'), JSON.stringify(table, null, 2));
console.log(`compiled ${table.length} route(s)`);
