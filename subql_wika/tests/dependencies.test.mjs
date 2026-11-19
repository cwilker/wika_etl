import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { prepareDependencies } from '../scripts/prepare-subquery.mjs';

const require = createRequire(import.meta.url);

test('patched CLI converts Zod 4 defaults, optional values, and repeated flags', async () => {
  await prepareDependencies();
  await prepareDependencies(); // clean-install preparation and repeated builds must agree
  const { z } = require('zod');
  const { zodToFlags, zodToArgs } = require('@subql/cli/lib/adapters/utils.js');
  const flags = zodToFlags(z.object({
    output: z.string().optional().default('dist'),
    names: z.array(z.string()).optional(),
    count: z.number().optional().default(5),
    enabled: z.boolean().optional().default(false),
  }));
  assert.equal(flags.output.default, 'dist');
  assert.equal(flags.count.default, 5);
  assert.equal(flags.enabled.default, false);
  assert.equal(flags.names.multiple, true);
  assert.equal(flags.names.required, false);
  const args = zodToArgs(z.object({ location: z.string().optional() }));
  assert.equal(args.location.required, false);
});

test('oversized Zod collections reject before visiting attacker-controlled elements', () => {
  const { z } = require('zod');
  let visited = 0;
  const limited = z.array(z.any().transform(value => { visited++; return value; })).max(2);
  assert.equal(limited.safeParse(new Array(10000).fill('x')).success, false);
  assert.equal(visited, 0);
});

test('the runner resolves the patched sandbox and supports async mapping callbacks', async () => {
  const runnerRequire = createRequire(require.resolve('@subql/node-core/package.json'));
  assert.equal(runnerRequire('vm2/package.json').version, '3.12.2');
  const { NodeVM } = runnerRequire('vm2');
  const sandbox = new NodeVM({ require: { builtin: ['assert'], external: false } });
  sandbox.freeze({ async get() { return 1234567890123456789n; } }, 'store');
  assert.equal(await sandbox.run('module.exports = store.get().then(value => value + 1n)'), 1234567890123456790n);
  assert.throws(() => sandbox.run("require('child_process')"), /Cannot find module/);
});

test('the real runner grants only the configured Neo4j lookup and preserves safe mode', async () => {
  await prepareDependencies();
  require('@subql/node-core/logger').initLogger(undefined, undefined, 'fatal');
  const { Sandbox } = require('@subql/node-core/dist/indexer/sandbox.js');
  const runnerRequire = createRequire(require.resolve('@subql/node-core/package.json'));
  const { VMScript } = runnerRequire('vm2');
  const run = (code, enabled = '1', unsafe = true) => {
    const sandbox = new Sandbox({ root: tmpdir(), entry: 'unused.js', chainId: 'test',
      envConfig: { NEO4J_ENABLE: enabled, NEO4J_HOST: 'bolt://localhost:7687' },
    }, new VMScript(code), { unsafe, subquery: tmpdir() });
    return sandbox.runTimeout(3000);
  };
  const addresses = await run(`const dns = require('dns');
    if (dns.setServers || dns.resolve || dns.getServers) throw new Error('Broad DNS access');
    module.exports = new Promise((resolve, reject) => dns.lookup('localhost', { all: true },
      (error, addresses) => error ? reject(error) : resolve(addresses.map(value => value.address))));`);
  assert.ok(addresses.some(address => address === '127.0.0.1' || address === '::1'));
  const denied = host => `module.exports = new Promise(resolve => require('dns').lookup('${host}', error => resolve(error?.code)))`;
  assert.equal(await run(denied('unconfigured.invalid')), 'EACCES');
  assert.equal(await run(denied('localhost'), '0'), 'EACCES');
  await assert.rejects(run("require('dns')", '1', false), /Unable to resolve module 'dns'/);
});

test('the actual query service rejects unsafe GET headers and simple requests before executing GraphQL', async () => {
  await prepareDependencies();
  // Exercise SubQuery's real server factory and middleware; only database schema
  // discovery is replaced with a small schema so this also runs in image builds.
  const queryRequire = createRequire(require.resolve('@subql/query/package.json'));
  const express = queryRequire('express');
  const { buildSchema } = queryRequire('graphql');
  const previousName = process.env.SUBQL_QUERY_NAME;
  const previousHotSchema = process.env.SUBQL_QUERY_DISABLE_HOT_SCHEMA;
  process.env.SUBQL_QUERY_NAME = 'test';
  process.env.SUBQL_QUERY_DISABLE_HOT_SCHEMA = 'true';
  let GraphqlModule;
  try {
    ({ GraphqlModule } = queryRequire('./dist/graphql/graphql.module.js'));
  } finally {
    if (previousName === undefined) delete process.env.SUBQL_QUERY_NAME;
    else process.env.SUBQL_QUERY_NAME = previousName;
    if (previousHotSchema === undefined) delete process.env.SUBQL_QUERY_DISABLE_HOT_SCHEMA;
    else process.env.SUBQL_QUERY_DISABLE_HOT_SCHEMA = previousHotSchema;
  }
  const app = express();
  // Nest's Express adapter installs this parser before module initialization.
  app.use(express.json());
  const http = createServer(app);
  const module = new GraphqlModule({ httpAdapter: {
    getInstance: () => app, getHttpServer: () => http,
  } }, { get: key => ({ name: 'test', NODE_ENV: 'production' })[key] },
  { connect: async () => { throw new Error('No database in the HTTP policy test'); } },
  { getProjectSchema: async () => 'test' });
  const schema = buildSchema('type Query { checked: Boolean! }');
  let executions = 0;
  schema.getQueryType().getFields().checked.resolve = () => { executions++; return true; };
  module.buildSchema = async () => schema;
  const apollo = await module.createServer();
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const send = (method, headers, body) => new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: http.address().port,
        path: '/?query=%7Bchecked%7D', method, headers }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', value => { text += value; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
    for (const headers of [
      { 'Content-Type': 'message/http', 'Apollo-Require-Preflight': 'true' },
      { 'Content-Type': 'TEXT/PLAIN; charset=UTF-8' },
    ]) assert.equal((await send('GET', headers)).status, 415);
    for (const headers of [
      ['Content-Type', 'application/json', 'content-type', 'message/http'],
      ['Content-Type', 'message/http', 'content-type', 'application/json'],
    ]) assert.ok([400, 415].includes((await send('GET', headers)).status), 'Node or middleware must reject duplicate unsafe headers');
    assert.equal((await send('GET', {})).status, 400);
    assert.equal((await send('POST', { 'content-type': 'text/plain' }, '{}')).status, 400);
    assert.equal(executions, 0, 'rejected requests must not execute resolvers');
    for (const headers of [{ 'Content-Type': 'Application/JSON; charset=utf-8' },
      { 'Apollo-Require-Preflight': 'true' }]) {
      const result = await send('GET', headers);
      assert.equal(result.status, 200, result.text);
      assert.deepEqual(JSON.parse(result.text).data, { checked: true });
    }
    const post = await send('POST', { 'content-type': 'application/json' }, JSON.stringify({ query: '{ checked }' }));
    assert.equal(post.status, 200, post.text);
    assert.deepEqual(JSON.parse(post.text).data, { checked: true });
    assert.equal(executions, 3);
  } finally {
    await apollo.stop();
    await new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
  }
});
