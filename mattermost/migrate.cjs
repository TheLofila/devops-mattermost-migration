const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { origin, password, request } = require('./seed.cjs');

const state = process.env.MM_STATE_DIR || path.join(os.homedir(), 'actions-runner-romanov', 'state', 'mattermost-practice04');
const artifact = process.env.RUNNER_TEMP
  ? path.join(process.env.RUNNER_TEMP, 'romanov-mattermost-evidence')
  : path.join(state, 'local-evidence');
const legacyProject = 'romanov-pr4-legacy';
const targetProject = 'romanov-pr4-mattermost';
const legacy = ['compose', '-p', legacyProject, '-f', 'legacy/docker-compose.yml'];
const prod = ['compose', '-p', targetProject, '-f', 'docker-compose.prod.yml'];
const bridge = 'romanov-pr4_mattermost_network';
const dataVolume = 'romanov-pr4_mattermost_data';
const targetVolume = 'romanov-pr4-mattermost_postgres_data';
const mysqlName = 'romanov-pr4-legacy-mysql-1';
const postgresName = 'romanov-pr4-mattermost-postgres-1';
const serverName = 'romanov-pr4-mattermost-mattermost-1';
const release = '12.0.1';
const images = 'mattermost/mattermost-team-edition:';
const loader = 'mattermost/mattermost-pgloader:latest';
const finalMarker = '.mattermost_migration_completed';
const run = process.env.GITHUB_RUN_ID || 'local';
const attempt = process.env.GITHUB_RUN_ATTEMPT || '1';
const secretKeys = ['DB_MYSQL_ROOT_PASSWORD', 'DB_MYSQL_PASSWORD', 'DB_POSTGRES_PASSWORD', 'MM_TEST_PASSWORD'];

function redacted(text) {
  const secrets = secretKeys.map(key => process.env[key]).filter(Boolean);
  const clean = secrets.reduce((result, value) => result.replaceAll(value, '***'), text);
  return clean.replace(/(?:mysql|postgres(?:ql)?|pgsql):\/\/[^\s'"]+/gi, '[database connection redacted]');
}

function docker(args, { input, stdio, env, timeout = 120_000 } = {}) {
  const result = spawnSync('docker', args, {
    stdio, input, env: env && { ...process.env, ...env }, encoding: 'utf8',
    timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const details = redacted([result.error?.code, result.stderr, result.stdout].filter(Boolean).join('\n'));
    throw new Error(`Docker ${args[0]} failed (${result.status ?? 'no exit status'}): ${details.slice(-1800)}`);
  }
  return { stdout: result.stdout || '', stderr: result.stderr || '' };
}

function field(name) { return path.join(state, name); }
function exists(name) { return fs.existsSync(field(name)); }
function read(name) { return JSON.parse(fs.readFileSync(field(name), 'utf8')); }
function save(name, value) {
  const temporary = field(`${name}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, field(name));
}

function evidence(name, content) {
  fs.mkdirSync(artifact, { recursive: true });
  fs.writeFileSync(path.join(artifact, name), redacted(content) + '\n');
}

function note(message) {
  console.log(message);
  fs.mkdirSync(artifact, { recursive: true });
  fs.appendFileSync(path.join(artifact, 'test-report.md'), `- ${message}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
}

function sha(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function shaFile(filename) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(65536);
  const fd = fs.openSync(filename, 'r');
  try {
    for (let size; (size = fs.readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function inspectOrNull(name, format) {
  const result = spawnSync('docker', ['inspect', '--format', format, name], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    if (/no such (object|container|volume|network)/i.test(result.stderr || '')) return null;
    throw new Error(`Docker inspect failed for ${name}`);
  }
  return result.stdout.trim();
}

function expectedContainer(name, project, service) {
  const labels = inspectOrNull(name, '{{json .Config.Labels}}');
  if (labels === null) return false;
  assert.equal(JSON.parse(labels)['com.docker.compose.project'], project);
  assert.equal(JSON.parse(labels)['com.docker.compose.service'], service);
  return true;
}

function legacyReady() {
  assert.ok(expectedContainer(mysqlName, legacyProject, 'mysql'), 'Legacy MySQL is missing');
  assert.equal(inspectOrNull(mysqlName, '{{.State.Health.Status}}'), 'healthy');
}

function bridgeAndVolume() {
  assert.equal(docker(['network', 'inspect', '--format', '{{.Driver}}|{{index .Labels "romanov.practice"}}', bridge]).stdout.trim(), 'bridge|4');
  assert.equal(docker(['volume', 'inspect', '--format', '{{index .Labels "romanov.practice"}}', dataVolume]).stdout.trim(), '4');
}

function mount(name, destination) {
  const mounts = JSON.parse(inspectOrNull(name, '{{json .Mounts}}'));
  return mounts.find(item => item.Destination === destination)?.Name;
}

function mysql(sql) {
  return docker(['exec', '-i', mysqlName, 'sh', '-ec',
    'export MYSQL_PWD="$MYSQL_PASSWORD"; exec mysql --default-character-set=utf8mb4 -NBr -u "$MYSQL_USER" "$MYSQL_DATABASE"'],
  { input: sql + '\n' }).stdout.trim();
}

function postgres(sql, name = postgresName) {
  return docker(['exec', '-i', name, 'sh', '-ec',
    'export PGPASSWORD="$POSTGRES_PASSWORD"; exec psql -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -XAtw -v ON_ERROR_STOP=1'],
  { input: sql + '\n' }).stdout.trim();
}

function snapshot(mode) {
  const fixture = read('fixture.json');
  for (const id of [fixture.userId, fixture.teamId, fixture.channelId, ...fixture.posts.flatMap(post => [post.id, ...post.fileIds])]) {
    assert.match(id, /^[a-z0-9]{26}$/);
  }
  const { userId, teamId, channelId } = fixture;
  const postIds = fixture.posts.map(post => `'${post.id}'`).join(',');
  const build = mode === 'mysql' ? 'JSON_OBJECT' : 'json_build_object';
  const query = mode === 'mysql' ? mysql : postgres;
  const rows = (fields, table, clause) => query(`SELECT ${build}(${fields}) FROM ${table} WHERE ${clause};`)
    .split(/\r?\n/).filter(Boolean).map(row => JSON.parse(row));
  const files = fixture.posts.flatMap(post => post.fileIds);
  return {
    users: rows("'id', Id, 'username', Username", 'Users', `Id = '${userId}'`),
    teams: rows("'id', Id, 'name', Name, 'displayName', DisplayName", 'Teams', `Id = '${teamId}'`),
    channels: rows("'id', Id, 'teamId', TeamId, 'name', Name, 'type', Type", 'Channels', `Id = '${channelId}'`),
    members: rows("'channelId', ChannelId, 'userId', UserId", 'ChannelMembers',
      `ChannelId = '${channelId}' AND UserId = '${userId}'`),
    posts: rows("'id', Id, 'userId', UserId, 'message', Message", 'Posts',
      `ChannelId = '${channelId}' AND UserId = '${userId}' AND DeleteAt = 0 AND Id IN (${postIds}) ORDER BY CreateAt, Id`),
    files: files.length ? rows("'id', Id, 'postId', PostId, 'name', Name, 'size', Size", 'FileInfo',
      `Id IN (${files.map(id => `'${id}'`).join(',')}) ORDER BY Id`) : [],
  };
}

async function appProof() {
  const fixture = read('fixture.json');
  const session = await request('/users/login', {
    method: 'POST', body: { login_id: fixture.username, password: password() },
  });
  assert.equal(session.result.id, fixture.userId);
  const team = await request(`/teams/${fixture.teamId}`, { token: session.token });
  assert.equal(team.result.name, fixture.teamName);
  const channel = await request(`/channels/${fixture.channelId}`, { token: session.token });
  assert.equal(channel.result.name, fixture.channelName);
  assert.equal(channel.result.type, 'P');
  const posts = await request(`/channels/${fixture.channelId}/posts`, { token: session.token });
  const checksums = {};
  for (const expected of fixture.posts) {
    const post = posts.result.posts[expected.id];
    assert.ok(post, `Post ${expected.id} is missing`);
    assert.equal(post.message, expected.message);
    assert.deepEqual(post.file_ids || [], expected.fileIds);
    for (const id of expected.fileIds) {
      const response = await fetch(origin + `/api/v4/files/${id}`, {
        headers: { Authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200);
      checksums[id] = sha(Buffer.from(await response.arrayBuffer()));
    }
  }
  if (fixture.hasAvatar) {
    const avatar = await fetch(origin + `/api/v4/users/${fixture.userId}/image`, {
      headers: { Authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(10_000),
    });
    assert.equal(avatar.status, 200);
    assert.match(avatar.headers.get('content-type'), /image\//i);
    checksums.avatar = sha(Buffer.from(await avatar.arrayBuffer()));
  }
  return checksums;
}

function validate() {
  assert.ok(fs.existsSync(state), 'Protected state directory must already exist on the runner');
  for (const key of secretKeys) assert.match(process.env[key] || '', /^[a-f0-9]{48}$/, `Invalid or missing ${key}`);
  if (process.env.GITHUB_ACTIONS) {
    assert.equal(process.env.GITHUB_REPOSITORY, 'TheLofila/devops-mattermost-migration');
    assert.equal(process.env.GITHUB_REF, 'refs/heads/migration');
  }
  bridgeAndVolume();
  docker([...legacy, 'config', '-q']);
  docker([...prod, 'config', '-q']);
  read('fixture.json');
}

function cluster() {
  assert.ok(expectedContainer(postgresName, targetProject, 'postgres'), 'Target PostgreSQL container missing');
  assert.equal(mount(postgresName, '/var/lib/postgresql/data'), targetVolume);
  return postgres("SELECT current_database() || ':' || system_identifier::text FROM pg_control_system();");
}

function assertTransfer(checkpoint) {
  assert.equal(cluster(), checkpoint.cluster);
  assert.equal(shaFile(field('source-snapshot.json')), checkpoint.snapshot);
  assert.deepEqual(snapshot('postgres'), read('source-snapshot.json').rows);
}

function status() {
  const completed = exists(finalMarker);
  const transferred = completed || exists('transferred.json');
  if (transferred) {
    assert.ok(docker(['volume', 'ls', '-q', '--filter', `name=^${targetVolume}$`]).stdout.trim(), 'Existing PostgreSQL volume is required');
    docker([...prod, 'up', '-d', '--wait', '--wait-timeout', '120', 'postgres']);
    assertTransfer(read(completed ? finalMarker : 'transferred.json'));
  } else {
    legacyReady();
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `needs_migration=${!transferred}\nneeds_finalize=${!completed}\n`);
  }
  note(completed ? 'Permanent marker found. PostgreSQL system identifier and test data verified.'
    : transferred ? 'Verified transfer checkpoint found. Resuming the version upgrade.'
      : 'No completed migration or transfer checkpoint. Legacy MySQL is healthy.');
}

function dumpTo(name, args) {
  const temp = field(name + '.partial');
  assert.ok(!exists(name), 'Backup filename already exists');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { docker(args, { stdio: ['ignore', fd, 'pipe'], timeout: 240_000 }); }
  finally { fs.closeSync(fd); }
  assert.ok(fs.statSync(temp).size > 0, 'Backup is empty');
  fs.renameSync(temp, field(name));
  return { name, bytes: fs.statSync(field(name)).size, sha256: shaFile(field(name)) };
}

function validBackup() {
  const backup = read('backup.json');
  assert.equal(backup.run, `${run}-${attempt}`, 'Backup must belong to this migration attempt');
  for (const [prefix, copy] of [['mattermost_mysql_backup_', backup.mysql], ['mattermost_files_backup_', backup.files]]) {
    assert.ok(copy.name.startsWith(prefix) && path.basename(copy.name) === copy.name);
    assert.equal(fs.statSync(field(copy.name)).size, copy.bytes);
    assert.equal(shaFile(field(copy.name)), copy.sha256);
  }
  assert.equal(shaFile(field('source-snapshot.json')), backup.snapshot);
  return backup;
}

async function backup() {
  assert.ok(!exists(finalMarker) && !exists('transferred.json'));
  legacyReady();
  const server = 'romanov-pr4-legacy-mattermost-1';
  let checksums;
  if (expectedContainer(server, legacyProject, 'mattermost') && inspectOrNull(server, '{{.State.Running}}') === 'true') {
    assert.equal(mount(server, '/mattermost/data'), dataVolume);
    checksums = await appProof();
    save('source-file-checksums.json', checksums);
    docker([...legacy, 'stop', 'mattermost']);
  } else {
    checksums = read('source-file-checksums.json');
  }
  const rows = snapshot('mysql');
  const reference = read('fixture.json');
  assert.deepEqual(rows.posts.map(({ id, message }) => ({ id, message })).sort((a, b) => a.id.localeCompare(b.id)),
    reference.posts.map(({ id, message }) => ({ id, message })).sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal(rows.files.length + Number(!!reference.hasAvatar), Object.keys(checksums).length);
  save('source-snapshot.json', { rows, checksums });
  const suffix = `${run}_${attempt}`;
  const sql = dumpTo(`mattermost_mysql_backup_${suffix}.sql`, [
    'exec', mysqlName, 'sh', '-ec',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysqldump -uroot --single-transaction --quick --hex-blob --no-tablespaces --routines --events --triggers --set-gtid-purged=OFF --default-character-set=utf8mb4 "$MYSQL_DATABASE"',
  ]);
  const dump = fs.readFileSync(field(sql.name), 'utf8');
  assert.match(dump, /CREATE TABLE `Posts`/i);
  assert.match(dump, /-- Dump completed on /);
  const files = dumpTo(`mattermost_files_backup_${suffix}.tar.gz`, [
    'run', '--rm', '--network', 'none', '--mount', `type=volume,source=${dataVolume},target=/source,readonly`,
    '--entrypoint', 'tar', 'postgres:15-alpine', '-czf', '-', '-C', '/source', '.',
  ]);
  const tar = spawnSync('tar', ['-tzf', field(files.name)], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(tar.status, 0, 'User file archive is unreadable');
  assert.match(tar.stdout, /migration-check\.txt/);
  save('backup.json', { run: `${run}-${attempt}`, mysql: sql, files, snapshot: shaFile(field('source-snapshot.json')) });
  note(`Legacy writes stopped. MySQL dump: ${sql.name}, ${sql.bytes} bytes, SHA-256 ${sql.sha256}.`);
  note(`User files archived: ${files.name}, ${files.bytes} bytes, SHA-256 ${files.sha256}.`);
  evidence('backup-metadata.json', JSON.stringify({ mysql: sql, files }, null, 2));
}

function mattermostSchema(version) {
  const env = {
    MM_SQLSETTINGS_DRIVERNAME: 'postgres',
    MM_SQLSETTINGS_DATASOURCE: `postgres://mmuser:${process.env.DB_POSTGRES_PASSWORD}@postgres:5432/mattermost?sslmode=disable`,
  };
  docker([
    'run', '--rm', '--network', bridge, '-e', 'MM_SQLSETTINGS_DRIVERNAME', '-e', 'MM_SQLSETTINGS_DATASOURCE',
    '--entrypoint', '/mattermost/bin/mattermost', images + version, 'db', 'migrate',
  ], { env, timeout: 240_000 });
}

function prepare() {
  validBackup();
  assert.ok(!exists(finalMarker) && !exists('transferred.json'));
  assert.notEqual(inspectOrNull(serverName, '{{.State.Running}}'), 'true');
  const existing = docker(['volume', 'ls', '-q', '--filter', `name=^${targetVolume}$`]).stdout.trim();
  if (existing) assert.ok(exists('target-owner.json'), 'Refusing to overwrite an unregistered PostgreSQL volume');
  docker([...prod, 'up', '-d', '--wait', '--wait-timeout', '120', 'postgres']);
  const identity = cluster();
  assert.match(identity, /^mattermost:[0-9]+$/);
  if (exists('target-owner.json')) assert.equal(read('target-owner.json').cluster, identity);
  else save('target-owner.json', { cluster: identity });
  postgres('DROP SCHEMA IF EXISTS mattermost CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public AUTHORIZATION mmuser; ALTER ROLE mmuser SET search_path TO public;');
  mattermostSchema('9.5.0');
  note('Dedicated target identity validated. PostgreSQL 15 ready with native Mattermost 9.5.0 schema.');
}

function runLoader(load, title) {
  const name = `romanov-pr4-pgloader-${run}-${attempt}-${title}`;
  const { stdout, stderr } = docker(['run', '--rm', '-i', '--name', name, '--network', bridge,
    '--entrypoint', 'pgloader', loader, '--on-error-stop', '/dev/stdin'],
  { input: load, timeout: 240_000 });
  const log = redacted(stdout + stderr);
  evidence(`pgloader-${title}.txt`, log);
  assert.ok(!/\b(?:ERROR|FATAL|KABOOM)\b/i.test(log), 'pgloader reported errors');
}

function loadPrefix(destination, db = 'mattermost') {
  return `LOAD DATABASE
    FROM mysql://mmuser:${process.env.DB_MYSQL_PASSWORD}@mysql:3306/mattermost
    INTO pgsql://mmuser:${process.env.DB_POSTGRES_PASSWORD}@${destination}:5432/${db}\n`;
}

function waitSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function recoveryProbe() {
  const name = `romanov-pr4-recovery-${run}-${attempt}`;
  docker(['run', '--rm', '-d', '--name', name, '--network', bridge,
    '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=mmuser', '-e', 'POSTGRES_DB=recovery',
    'postgres:15-alpine'], { env: { POSTGRES_PASSWORD: process.env.DB_POSTGRES_PASSWORD } });
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      try { postgres('SELECT 1;', name); break; }
      catch (error) { if (Date.now() >= deadline) throw error; waitSync(1500); }
    }
    postgres("CREATE SCHEMA mattermost; CREATE TABLE mattermost.posts(probe text); INSERT INTO mattermost.posts VALUES ('partial');", name);
    runLoader(loadPrefix(name, 'recovery') + `
      WITH include drop, create tables, create no indexes, workers = 2, concurrency = 1
      INCLUDING ONLY TABLE NAMES MATCHING ~/^Posts$/;
    `, 'include-drop');
    const rows = postgres("SELECT json_build_object('id',id,'message',message) FROM mattermost.posts WHERE type='' ORDER BY createat,id;", name)
      .split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(rows, read('source-snapshot.json').rows.posts.map(({ id, message }) => ({ id, message })));
    assert.equal(postgres("SELECT count(*) FROM information_schema.columns WHERE table_schema='mattermost' AND table_name='posts' AND column_name='probe';", name), '0');
    note('include drop replaced the partial Posts table in a disposable PostgreSQL instance.');
  } finally {
    docker(['stop', name]);
  }
}

function transfer() {
  validBackup();
  assert.ok(!exists(finalMarker) && !exists('transferred.json'));
  assert.equal(cluster(), read('target-owner.json').cluster);
  recoveryProbe();
  runLoader(loadPrefix('postgres') + `
    WITH data only, create no tables, create no indexes, workers = 2, concurrency = 1
    CAST column Channels.Type to "channel_type" drop typemod,
         column Teams.Type to "team_type" drop typemod,
         column UploadSessions.Type to "upload_session_type" drop typemod,
         type json to jsonb drop typemod using remove-null-characters
    EXCLUDING TABLE NAMES MATCHING 'db_migrations', 'schema_migrations', 'db_lock', 'Systems',
         'Configurations', 'ConfigurationFiles', 'db_config_migrations', ~<IR_>, ~<focalboard>, 'calls'
    BEFORE LOAD DO
         $$ ALTER SCHEMA public RENAME TO mattermost; $$,
         $$ DROP INDEX IF EXISTS mattermost.idx_posts_message_txt; $$,
         $$ DROP INDEX IF EXISTS mattermost.idx_fileinfo_content_txt; $$
    AFTER LOAD DO
         $$ ALTER SCHEMA mattermost RENAME TO public; $$,
         $$ ALTER ROLE mmuser SET search_path TO public; $$;
  `, 'data');
  postgres("CREATE INDEX IF NOT EXISTS idx_posts_message_txt ON public.posts USING gin(to_tsvector('english', message)); CREATE INDEX IF NOT EXISTS idx_fileinfo_content_txt ON public.fileinfo USING gin(to_tsvector('english', content));");
  const checkpoint = { cluster: cluster(), snapshot: shaFile(field('source-snapshot.json')), versions: ['9.5.0'] };
  assertTransfer(checkpoint);
  save('transferred.json', checkpoint);
  note('Official Mattermost pgloader copied data into the prepared PostgreSQL schema. SQL fixture rows match.');
}

function upgrade() {
  assert.ok(!exists(finalMarker));
  const checkpoint = read('transferred.json');
  assertTransfer(checkpoint);
  for (const version of ['9.11.0', '10.11.0', '11.7.0']) {
    if (checkpoint.versions.includes(version)) continue;
    mattermostSchema(version);
    checkpoint.versions.push(version);
    save('transferred.json', checkpoint);
    note(`Applied native schema migrations from Mattermost ${version}.`);
  }
}

async function health() {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(origin + '/api/v4/system/ping', { signal: AbortSignal.timeout(4000) });
      if (response.status === 200 && (await response.json()).status === 'OK') {
        assert.equal(inspectOrNull(serverName, '{{.Config.Image}}'), images + release);
        assert.equal(mount(serverName, '/mattermost/data'), dataVolume);
        note(`Mattermost ${release}: GET /api/v4/system/ping returned HTTP 200 and status OK.`);
        return;
      }
    } catch (error) { if (error.code === 'ERR_ASSERTION') throw error; }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  throw new Error('Mattermost did not become ready in 150 seconds');
}

async function verify() {
  const checkpoint = read(exists(finalMarker) ? finalMarker : 'transferred.json');
  assertTransfer(checkpoint);
  const source = read('source-snapshot.json');
  assert.deepEqual(await appProof(), source.checksums);
  note(`Verified ${source.rows.posts.length} original post IDs and texts, account, team, private channel and ${source.rows.files.length} file checksum(s) by SQL and HTTP.`);
  if (source.checksums.avatar) note('Original avatar SHA-256 matches.');
  evidence('verified-fixture.json', JSON.stringify(source, null, 2));
}

async function finalize() {
  if (!exists(finalMarker)) {
    await health();
    await verify();
    save(finalMarker, { ...read('transferred.json'), release, run, completedUtc: new Date().toISOString() });
    note('Permanent migration marker created after successful application and data verification.');
  }
  if (expectedContainer(mysqlName, legacyProject, 'mysql') ||
      expectedContainer('romanov-pr4-legacy-mattermost-1', legacyProject, 'mattermost')) {
    docker([...legacy, 'rm', '-f', '-s', 'mattermost', 'mysql']);
  }
  assert.equal(inspectOrNull(mysqlName, '{{.Id}}'), null);
  note('Legacy MySQL container is absent. Its source volume and protected backups remain.');
}

function diagnostics() {
  const snapshots = [
    ['containers.txt', ['ps', '-a', '--filter', 'label=com.docker.compose.project=romanov-pr4-mattermost']],
    ['mattermost-logs.txt', ['logs', '--tail', '120', serverName]],
    ['postgres-logs.txt', ['logs', '--tail', '80', postgresName]],
  ];
  for (const [name, args] of snapshots) {
    if (args[0] === 'logs' && !inspectOrNull(args.at(-1), '{{.Id}}')) continue;
    const result = docker(args);
    evidence(name, result.stdout + result.stderr);
  }
}

const commands = {
  validate, status, backup, prepare, transfer, upgrade,
  deploy: () => docker([...prod, 'up', '-d', '--remove-orphans'], { timeout: 180_000 }),
  health, verify, finalize, diagnostics,
};

Promise.resolve().then(() => {
  const mode = process.argv[2];
  assert.ok(Object.hasOwn(commands, mode), 'Unknown migration phase');
  return commands[mode]();
}).catch(error => {
  const message = redacted(error.message);
  console.error(message);
  if (fs.existsSync(state)) evidence('failure.txt', message);
  process.exitCode = 1;
});
