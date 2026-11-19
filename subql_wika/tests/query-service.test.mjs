import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';

const require = createRequire(import.meta.url);
const { Client } = require('pg');

test('the deployed query entrypoint serves exact database values and enforces the request policy', {
  skip: process.env.WIKA_QUERY_SMOKE !== '1', timeout: 90000,
}, async () => {
  const db = new Client();
  const schema = `wika_smoke_${process.pid}_${Date.now()}`;
  let child;
  let output = '';
  try {
    await db.connect();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`CREATE TABLE "${schema}".checks (id text PRIMARY KEY, amount numeric NOT NULL)`);
    await db.query(`INSERT INTO "${schema}".checks VALUES ('exact', 123456789012345678901234567890)`);
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    child = spawn(process.execPath, [require.resolve('@subql/query/bin/run'),
      `--name=${schema}`, `--port=${port}`, '--disable-hot-schema'], {
      env: { ...process.env, NODE_ENV: 'production', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.on('error', error => { output += error.message; });
    const url = `http://127.0.0.1:${port}/`;
    const deadline = Date.now() + 60000;
    let ready = false;
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, output.slice(-12000));
      assert.equal(child.signalCode, null, output.slice(-12000));
      try {
        const response = await fetch(url, { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ checks { nodes { id amount } } }' }),
          signal: AbortSignal.timeout(2000),
        });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.equal(result.errors, undefined, JSON.stringify(result));
        assert.deepEqual(result.data.checks.nodes, [{ id: 'exact', amount: '123456789012345678901234567890' }]);
        ready = true;
        break;
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED' && error.name !== 'TimeoutError') throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    assert.ok(ready, output.slice(-12000));
    const unsafe = await fetch(`${url}?query=%7B__typename%7D`, {
      headers: { 'Content-Type': 'message/http', 'Apollo-Require-Preflight': 'true' },
    });
    assert.equal(unsafe.status, 415);
    await unsafe.text();
    const simple = await fetch(`${url}?query=%7B__typename%7D`);
    assert.equal(simple.status, 400);
    await simple.text();
    const valid = await fetch(`${url}?query=%7B__typename%7D`, {
      headers: { 'Apollo-Require-Preflight': 'true' },
    });
    assert.equal(valid.status, 200);
    assert.deepEqual((await valid.json()).data, { __typename: 'Query' });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      // Query should exit promptly; bound cleanup even if startup failed.
      const exited = once(child, 'exit');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.end();
  }
});
