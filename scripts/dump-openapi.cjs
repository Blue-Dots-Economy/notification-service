// Writes the code-generated OpenAPI document (src/lib/utils/openapi.ts) to
// ./openapi.json, which is committed and linted by the API standard workflow.
// Run through `pnpm spec:dump`, which compiles first; regenerate and commit
// whenever a route or its documentation changes.
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
// The provider registry imports the shared Redis client, which needs this to
// load; the script exits before the client's first connection attempt.
process.env.REDIS_ALLOW_NO_AUTH = 'true';
const { openApiDocument } = require('../dist/lib/utils/openapi.js');

const spec = openApiDocument();
writeFileSync(join(__dirname, '..', 'openapi.json'), JSON.stringify(spec, null, 2) + '\n');
console.log(`openapi.json written (${Object.keys(spec.paths).length} paths)`);
process.exit(0);
