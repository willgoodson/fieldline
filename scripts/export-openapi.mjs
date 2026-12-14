// openapi/openapi.json is the API contract and is edited by hand. This checks that it parses and writes it back in the
// canonical layout (2-space JSON, trailing newline), so diffs stay small. `npm run openapi:export` then regenerates
// the frontend's types from it (npm run fe:types).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const file = path.resolve(import.meta.dirname, '..', 'openapi', 'openapi.json');
const spec = JSON.parse(await readFile(file, 'utf8'));
if (!spec.openapi || !spec.paths) throw new Error(`${file} is not an OpenAPI document`);
await writeFile(file, JSON.stringify(spec, null, 2) + '\n');
console.log(`normalised ${path.relative(process.cwd(), file)} (${Object.keys(spec.paths).length} paths)`);
