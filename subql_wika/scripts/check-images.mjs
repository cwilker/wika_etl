import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// No registry publishing, host bind mounts, operator credentials, or chain are
// needed. All test containers/networks are uniquely named and removed afterward.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const id = `${Date.now()}-${process.pid}`;
const directory = resolve(process.argv[2] ?? resolve(root, '../compatibility/reports', `images-${id}`));
// Share the large vulnerability database across retries, outside report
// artifacts, without reading ambient scanner policy/configuration variables.
const scannerCache = resolve(directory, '../.trivy-cache');
await mkdir(directory, { recursive: true });
const report = { startedAt: new Date().toISOString(), passed: false, stages: [], images: [], scope:
  'Locked images, non-root dependency tests, PostgreSQL query smoke, OS/library scans. Full chain indexing and optional search images are separate gates.' };
const createdContainers = [];
const createdImages = [];
const network = `wika-etl-check-${id}`;
const volume = `wika-etl-data-${id}`;
const nodeExecutable = '/nodejs/bin/node';
let networkCreated = false;
let volumeCreated = false;

async function run(label, command, args, options = {}) {
  console.log(label);
  const started = Date.now();
  const child = spawn(command, args, { cwd: root, env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeout ?? 1200000);
  let code;
  try {
    code = await new Promise((accept, reject) => {
      child.once('error', reject);
      child.once('close', accept);
    });
  } finally {
    clearTimeout(timer);
    await writeFile(resolve(directory, `${label}.log`), output);
  }
  report.stages.push({ label, passed: code === 0, exitCode: code, elapsedMs: Date.now() - started });
  if (code !== 0) throw new Error(`${label} failed (${code}): ${output.slice(-6000)}`);
  return output;
}
const hardened = ['--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev', '--cap-drop=ALL', '--security-opt=no-new-privileges'];
async function runContainer(label, args) {
  const name = `wika-etl-${label}-${id}`;
  createdContainers.push(name);
  return run(label, 'docker', ['run', '--name', name, ...args]);
}
try {
  await run('docker-info', 'docker', ['info', '--format', '{{json .}}']);
  const scannerEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TRIVY_')));
  const version = await run('scanner-version', 'trivy', ['--version'], { env: scannerEnv });
  assert.match(version, /Version: 0\.76\.2\b/, 'Use the reviewed Trivy 0.76.2 scanner');
  await writeFile(resolve(directory, 'trivy.yaml'), '{}\n');
  const hashes = {};
  for (const path of ['Dockerfile', 'Dockerfile.postgres', '.dockerignore', 'package.json', 'package-lock.json', 'scripts/prepare-subquery.mjs',
    'tests/dependencies.test.mjs', 'tests/query-service.test.mjs', 'scripts/check-images.mjs']) {
    hashes[path] = createHash('sha256').update(await readFile(resolve(root, path))).digest('hex');
  }
  report.sourceHashes = hashes;
  for (const target of ['indexer', 'query']) {
    const tag = `wika-etl-${target}:check-${id}`;
    await run(`build-${target}`, 'docker', ['build', '--pull', '--target', target, '--tag', tag, '.']);
    createdImages.push(tag);
    const [image] = JSON.parse(await run(`inspect-${target}`, 'docker', ['image', 'inspect', tag]));
    assert.equal(image.Config.User, '65532:65532');
    assert.deepEqual(image.Config.Entrypoint, [nodeExecutable, `/opt/wika-etl/node_modules/@subql/${target === 'indexer' ? 'node' : 'query'}/bin/run`]);
    report.images.push({ target, tag, imageId: image.Id, architecture: image.Architecture, os: image.Os, user: image.Config.User });
    await runContainer(`runtime-policy-${target}`, [...hardened, '--entrypoint', nodeExecutable, tag, '-e',
      `const fs = require('node:fs'), assert = require('node:assert/strict');
       assert.notEqual(process.getuid(), 0);
       assert.equal(process.env.NODE_ENV, 'production');
       assert.equal(process.env.NO_UPDATE_NOTIFIER, '1');
       const [major, minor] = process.versions.node.split('.').map(Number);
       assert.equal(major, 22); assert.ok(minor >= 12);
       for (const path of ['/usr/local/lib/node_modules/npm', '/usr/local/lib/node_modules/corepack',
         '/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/bin/yarn', '/usr/local/bin/yarnpkg', '/bin/sh',
         'node_modules/tsx', 'node_modules/esbuild', 'node_modules/@esbuild'])
         assert.equal(fs.existsSync(path), false, path);
       assert.equal(fs.statSync('node_modules').uid, 0);
       assert.throws(() => fs.accessSync('node_modules', fs.constants.W_OK));
       console.log(JSON.stringify({ node: process.version, uid: process.getuid() }));`]);
    await runContainer(`dependencies-${target}`, [...hardened,
      '--entrypoint', nodeExecutable, tag, '--test', 'tests/dependencies.test.mjs']);
    await runContainer(`entrypoint-${target}`, [...hardened, tag, '--version']);
  }
  // Scan all three mandatory service images. Optional search services are not
  // launched or treated as reviewed by this gate.
  const postgresTag = `wika-etl-postgres:check-${id}`;
  await run('build-postgres', 'docker', ['build', '--pull', '--file', 'Dockerfile.postgres', '--tag', postgresTag, '.']);
  createdImages.push(postgresTag);
  const [postgres] = JSON.parse(await run('inspect-postgres', 'docker', ['image', 'inspect', postgresTag]));
  assert.equal(postgres.Config.User, 'postgres');
  await runContainer('postgres-policy', ['--entrypoint', '/bin/sh', postgresTag, '-ec',
    'test "$(id -u)" = 70; test ! -e /usr/local/bin/gosu; test ! -e /usr/local/bin/su-exec']);
  report.images.push({ target: 'postgres', tag: postgresTag, imageId: postgres.Id,
    architecture: postgres.Architecture, os: postgres.Os, repoDigests: postgres.RepoDigests });
  const blockers = [];
  for (const image of report.images) {
    const output = resolve(directory, `${image.target}.vulnerabilities.json`);
    await run(`scan-${image.target}`, 'trivy', ['image', '--cache-dir', scannerCache, '--config', resolve(directory, 'trivy.yaml'),
      '--scanners', 'vuln', '--pkg-types', 'os,library', '--severity', 'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL',
      '--ignore-unfixed=false', '--ignorefile', '/dev/null', '--list-all-pkgs', '--image-src', 'docker',
      '--format', 'json', '--output', output, '--exit-code', '0', image.imageId], { env: scannerEnv });
    const scan = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(scan.Metadata.ImageID, image.imageId, 'Scan must refer to the inspected image');
    assert.ok(scan.Results?.some(result => result.Class === 'os-pkgs'), 'An OS package scan is required');
    if (image.target !== 'postgres') {
      // Image scans inspect installed package.json files, irrespective of npm's
      // devDependency label. Fail closed if deployed service packages are absent.
      const packages = scan.Results.flatMap(result => result.Packages ?? []);
      for (const name of ['@subql/node', '@subql/query', 'vm2', 'apollo-server-core'])
        assert.ok(packages.some(pkg => pkg.Name === name), `Missing installed-package scan coverage: ${name}`);
    }
    image.findings = {};
    for (const result of scan.Results) for (const finding of result.Vulnerabilities ?? []) {
      image.findings[finding.Severity] = (image.findings[finding.Severity] ?? 0) + 1;
      if (['HIGH', 'CRITICAL'].includes(finding.Severity)) blockers.push({ image: image.target,
        package: finding.PkgName, id: finding.VulnerabilityID, severity: finding.Severity, fixed: finding.FixedVersion });
    }
    await run(`sbom-${image.target}`, 'trivy', ['convert', '--format', 'cyclonedx',
      '--output', resolve(directory, `${image.target}.cdx.json`), output], { env: scannerEnv });
  }
  report.blockers = blockers;
  // Preserve scan reports and still exercise startup when advisories are found.
  await run('network-create', 'docker', ['network', 'create', network]);
  networkCreated = true;
  await run('volume-create', 'docker', ['volume', 'create', volume]);
  volumeCreated = true;
  const db = `wika-etl-db-${id}`;
  const password = `test-${id}`; // disposable isolated fixture, never an operator credential
  await run('postgres-start', 'docker', ['run', '-d', '--name', db, '--network', network,
    '--network-alias', 'postgres', '--mount', `type=volume,source=${volume},target=/var/lib/postgresql/data`,
    '--env', `POSTGRES_PASSWORD=${password}`, postgres.Id]);
  createdContainers.push(db);
  // TCP readiness avoids mistaking initdb's temporary socket-only server for
  // the final service. Keep retries inside one explicitly bounded gate stage.
  const waitForPostgres = label => run(label, 'docker', ['exec', db, '/bin/sh', '-ec',
    'attempt=0; until pg_isready -h 127.0.0.1 -U postgres; do attempt=$((attempt + 1)); test "$attempt" -lt 60 || exit 1; sleep 1; done'],
    { timeout: 90000 });
  await waitForPostgres('postgres-ready');
  await run('postgres-extension', 'docker', ['exec', db, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1',
    '-c', 'CREATE EXTENSION IF NOT EXISTS btree_gist']);
  await run('postgres-persistence-write', 'docker', ['exec', db, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1',
    '-c', 'CREATE TABLE public.wika_image_persistence (amount numeric NOT NULL); INSERT INTO public.wika_image_persistence VALUES (123456789012345678901234567890)']);
  await run('postgres-restart', 'docker', ['restart', db]);
  await waitForPostgres('postgres-ready-after-restart');
  const persisted = await run('postgres-persistence-read', 'docker', ['exec', db, 'psql', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-At', '-c', 'SELECT amount FROM public.wika_image_persistence']);
  assert.equal(persisted.trim(), '123456789012345678901234567890');
  const query = report.images.find(image => image.target === 'query');
  await runContainer('query-postgres-smoke', [...hardened, '--network', network,
    '--env', 'WIKA_QUERY_SMOKE=1', '--env', 'PGHOST=postgres', '--env', 'PGUSER=postgres',
    '--env', `PGPASSWORD=${password}`, '--env', 'PGDATABASE=postgres',
    '--env', 'DB_HOST=postgres', '--env', 'DB_USER=postgres', '--env', `DB_PASS=${password}`,
    '--env', 'DB_DATABASE=postgres', '--env', 'DB_PORT=5432', '--entrypoint', nodeExecutable, query.imageId,
    '--test', 'tests/query-service.test.mjs']);
  assert.equal(blockers.length, 0, `Image security gate found ${blockers.length} high/critical findings; review the saved reports`);
  report.passed = true;
} catch (error) {
  report.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  const cleanupErrors = [];
  for (const container of createdContainers) {
    try {
      await run(`logs-${container}`, 'docker', ['logs', container]);
    } catch (error) { cleanupErrors.push(error.message); }
    try {
      await run(`remove-${container}`, 'docker', ['rm', '--force', container]);
    } catch (error) { cleanupErrors.push(error.message); }
  }
  if (networkCreated) {
    try { await run('network-remove', 'docker', ['network', 'rm', network]); }
    catch (error) { cleanupErrors.push(error.message); }
  }
  if (volumeCreated) {
    try { await run('volume-remove', 'docker', ['volume', 'rm', volume]); }
    catch (error) { cleanupErrors.push(error.message); }
  }
  for (const tag of createdImages) {
    // Remove only this run's tags; never prune the host's Docker cache or images.
    try { await run(`remove-${tag.split(':')[0]}`, 'docker', ['image', 'rm', tag]); }
    catch (error) { cleanupErrors.push(error.message); }
  }
  if (cleanupErrors.length) {
    report.cleanupErrors = cleanupErrors;
    report.passed = false;
    process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  await writeFile(resolve(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`Evidence: ${directory}`);
}
