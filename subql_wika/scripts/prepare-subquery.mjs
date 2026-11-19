import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const originalHash = '6bf66c3e834ed79145bb127cd35843bb36722ded273bc78fae38bbf9394618c9';

// @subql/cli 6.6.3 reads Zod 3 internals. Zod 4 fixes GHSA-mrhx-c7xc-m3w5.
// Keep this small compatibility patch explicit, fingerprinted, and removable
// when upstream supports Zod 4. No dependency install scripts are executed.
export function patchedAdapter(source) {
  return source
    .replace('default: def._def.defaultValue(),', 'default: def._def.defaultValue,')
    .replaceAll('def._def.type', 'def._def.element');
}

async function prepareCli() {
  const manifest = JSON.parse(await readFile(require.resolve('@subql/cli/package.json'), 'utf8'));
  if (manifest.version !== '6.6.3') throw new Error('Review the Zod compatibility patch before changing @subql/cli');
  const file = require.resolve('@subql/cli/lib/adapters/utils.js');
  const source = await readFile(file, 'utf8');
  const hash = createHash('sha256').update(source).digest('hex');
  if (hash === originalHash) {
    await writeFile(file, patchedAdapter(source));
    console.log('Applied reviewed @subql/cli 6.6.3 Zod 4 compatibility patch');
    return;
  }
  // Reconstruct the exact upstream input to accept only our already-applied patch.
  const original = source
    .replace('default: def._def.defaultValue,', 'default: def._def.defaultValue(),')
    .replaceAll('def._def.element', 'def._def.type');
  if (createHash('sha256').update(original).digest('hex') !== originalHash || patchedAdapter(original) !== source)
    throw new Error('Unexpected SubQuery CLI adapter contents; refusing to patch');
}

// vm2 3.12.2 blocks the process-wide DNS module. Neo4j only needs lookup.
// Grant it solely for the operator-configured Neo4j hostname, in unsafe mode.
const dnsFacade = `function wikaMappingDns(env) {
    let allowedHost;
    if (env?.NEO4J_ENABLE === '1') {
        try { allowedHost = new URL(env.NEO4J_HOST).hostname; } catch {}
    }
    return Object.freeze({ lookup(hostname, options, callback) {
        if (typeof options === 'function') { callback = options; options = undefined; }
        if (!allowedHost || hostname !== allowedHost) {
            const error = Object.assign(new Error('Mapping DNS hostname is not configured for Neo4j'), { code: 'EACCES' });
            queueMicrotask(() => callback(error));
            return;
        }
        require('node:dns').lookup(hostname, options, callback);
    } });
}
`;
const runnerOriginalHash = 'f15af32ceef4d72f2695abdf6a0df995d07d0a3d50b12f6eb5b1b0947a7f3d79';
const originalRoot = 'root: option.root,';
const patchedRoot = originalRoot + "\n                mock: config.unsafe ? { dns: wikaMappingDns(option.envConfig) } : {},";

async function prepareRunner() {
  const manifest = JSON.parse(await readFile(require.resolve('@subql/node-core/package.json'), 'utf8'));
  if (manifest.version !== '19.4.0') throw new Error('Review the restricted DNS adapter before changing @subql/node-core');
  const file = require.resolve('@subql/node-core/dist/indexer/sandbox.js');
  const source = await readFile(file, 'utf8');
  const sha = text => createHash('sha256').update(text).digest('hex');
  const apply = text => text.replace('const DEFAULT_OPTION =', dnsFacade + 'const DEFAULT_OPTION =').replace(originalRoot, patchedRoot);
  if (sha(source) === runnerOriginalHash) {
    await writeFile(file, apply(source));
    console.log('Applied restricted Neo4j DNS adapter for @subql/node-core 19.4.0');
    return;
  }
  const original = source.replace(dnsFacade, '').replace(patchedRoot, originalRoot);
  if (sha(original) !== runnerOriginalHash || apply(original) !== source)
    throw new Error('Unexpected SubQuery sandbox contents; refusing to patch');
}

export async function prepareDependencies() {
  await prepareCli();
  await prepareRunner();
  await prepareQuery();
}

// Apollo 3 has no upstream release for GHSA-9q82-xgwf-vj6h. Enable its
// existing CSRF protection and reject GETs with any non-JSON Content-Type,
// including duplicate raw headers, before Apollo sees the request.
const queryOriginalHash = 'b1107e16c4d73dda4f6c5ec74133d198b33c3f3a0b5dd5e21b4adb0f0f452bed';
const queryMiddleware = `        app.use((req, res, next) => {
            if (req.method === 'GET') {
                for (let i = 0; i < req.rawHeaders.length - 1; i += 2) {
                    if (req.rawHeaders[i].toLowerCase() === 'content-type' &&
                        req.rawHeaders[i + 1].split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
                        return res.status(415).json({ error: 'GET Content-Type must be application/json or absent' });
                    }
                }
            }
            next();
        });
`;
async function prepareQuery() {
  const manifest = JSON.parse(await readFile(require.resolve('@subql/query/package.json'), 'utf8'));
  if (manifest.version !== '2.25.0') throw new Error('Review the Apollo request policy before changing @subql/query');
  const file = require.resolve('@subql/query/dist/graphql/graphql.module.js');
  const source = await readFile(file, 'utf8');
  const sha = text => createHash('sha256').update(text).digest('hex');
  const beforeMiddleware = '        app.use(limitBatchedQueries);';
  const csrf = '            csrfPrevention: true,\n';
  const beforeContext = '            context: {\n';
  const apply = text => text.replace(beforeMiddleware, queryMiddleware + beforeMiddleware)
    .replace(beforeContext, csrf + beforeContext);
  if (sha(source) === queryOriginalHash) {
    await writeFile(file, apply(source));
    console.log('Applied Apollo CSRF and GET request policy for @subql/query 2.25.0');
    return;
  }
  const original = source.replace(queryMiddleware, '').replace(csrf + beforeContext, beforeContext);
  if (sha(original) !== queryOriginalHash || apply(original) !== source)
    throw new Error('Unexpected SubQuery GraphQL module contents; refusing to patch');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await prepareDependencies();
