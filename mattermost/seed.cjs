const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const state = process.env.MM_STATE_DIR || path.join(os.homedir(), 'actions-runner-romanov', 'state', 'mattermost-practice04');
const origin = 'http://127.0.0.1:8065';
const username = 'romanov_lab';
const teamName = 'romanov-devops-lab';
const channelName = 'migration-test';
const messages = [
  'Проверка исходного стека Mattermost.',
  'База данных MySQL успешно подключена.',
  'Подготовка к миграции на PostgreSQL.',
  'Это сообщение должно сохраниться после обновления.',
];

function password() {
  if (process.env.MM_TEST_PASSWORD) return process.env.MM_TEST_PASSWORD;
  const credentials = fs.readFileSync(path.join(state, 'credentials.env'), 'utf8');
  const line = credentials.split(/\r?\n/).find(value => value.startsWith('MM_TEST_PASSWORD='));
  assert.ok(line, 'Fixture account password is missing');
  return line.split('=')[1];
}

async function request(route, { method = 'GET', body, token, acceptable = [200] } = {}) {
  const form = body instanceof FormData;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body && !form) headers['Content-Type'] = 'application/json';
  const response = await fetch(origin + '/api/v4' + route, {
    method, headers, body: body && (form ? body : JSON.stringify(body)), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  assert.ok(acceptable.includes(response.status), `Mattermost ${method} ${route} returned HTTP ${response.status} (${result.id || 'unexpected response'})`);
  return { result, token: response.headers.get('token'), status: response.status };
}

async function seed() {
  const marker = path.join(state, 'fixture.json');
  assert.ok(!fs.existsSync(marker), 'The practice fixture already exists');
  const login = { login_id: username, password: password() };
  const user = await request('/users', {
    method: 'POST', acceptable: [201, 400],
    body: { username, email: 'romanov-lab@example.test', password: login.password },
  });
  if (user.status === 400) assert.match(user.result.id, /exists|taken/);
  const session = await request('/users/login', { method: 'POST', body: login });
  const { token } = session;
  assert.match(session.result.roles, /system_admin/);

  const create = (route, body) => request(route, { method: 'POST', body, token, acceptable: [201] });
  let team = await request(`/teams/name/${teamName}`, { token, acceptable: [200, 404] });
  if (team.status === 404) team = await create('/teams', { name: teamName, display_name: 'DevOps Lab', type: 'I' });
  const teamId = team.result.id;
  let channel = await request(`/teams/${teamId}/channels/name/${channelName}`, { token, acceptable: [200, 404] });
  if (channel.status === 404) {
    channel = await create('/channels', { team_id: teamId, name: channelName, display_name: 'Migration Test', type: 'P' });
  }
  const channelId = channel.result.id;
  const previous = await request(`/channels/${channelId}/posts`, { token });
  const recorded = Object.values(previous.result.posts);
  const expected = [];
  for (const [index, message] of messages.entries()) {
    let post = recorded.find(row => row.message === message);
    if (!post) {
      const body = { channel_id: channelId, message };
      if (index === messages.length - 1) {
        const form = new FormData();
        form.append('channel_id', channelId);
        form.append('files', new Blob(['Практическая работа №4. Контрольное вложение.\n'], { type: 'text/plain' }), 'migration-check.txt');
        const uploaded = await request('/files', { method: 'POST', token, body: form, acceptable: [201] });
        body.file_ids = uploaded.result.file_infos.map(file => file.id);
      }
      post = (await create('/posts', body)).result;
    }
    expected.push({ id: post.id, message, fileIds: post.file_ids || [] });
  }
  fs.writeFileSync(marker, JSON.stringify({
    userId: session.result.id, teamId, channelId, username, teamName, channelName, posts: expected,
  }, null, 2) + '\n', { flag: 'wx' });
  console.log(`Legacy fixture ready: ${expected.length} posts, ${expected.flatMap(row => row.fileIds).length} attachment(s).`);
}

module.exports = { origin, password, request };

if (require.main === module) {
  seed().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
