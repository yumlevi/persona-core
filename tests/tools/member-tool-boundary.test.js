'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolSystem } = require('../../src/tools');

function makeTools(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-member-'));
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const tools = new ToolSystem({ dataDir: dir, workspacePath: dir, sharedSkillsDir: path.join(dir, 'skills'), sessionDbPath: path.join(dir, 'sessions.db'), ...config }, log, null, null, null);
  return { tools, dir };
}
const MEMBER = { sessionKey: 'dm:temp', platform: 'web', userRole: 'webapp', userName: 'temp' };
const OPERATOR = { sessionKey: 'dm:owner', platform: 'web', userRole: 'creator', userName: 'owner' };

test('a user who is not the operator cannot run commands, touch files or control the operator devices', async () => {
  const { tools, dir } = makeTools();
  const marker = path.join(dir, 'ran.txt');
  const attempts = [
    ['exec', { command: `echo lights-off > ${marker}` }],
    ['write_file', { path: marker, content: 'x' }],
    ['edit_file', { path: marker, old_string: 'a', new_string: 'b' }],
    ['read_file', { path: path.join(dir, '.ha-mcp.env') }],
    ['remote_exec', { host: 'tower', command: 'uptime' }],
    ['delegate_task', { task: 'turn off the garage lights' }],
    ['schedule_wakeup', { delaySeconds: 60, prompt: 'turn off the lights' }],
    ['settings_read', {}],
    ['save_tool', { name: 'lights', code: '' }],
    ['some_plugin_tool', { entity: 'light.garage_office' }],
  ];
  for (const [name, input] of attempts) {
    const result = await tools.executeTool(name, input, MEMBER);
    assert.equal(result?.blocked, true, `${name} should be refused for a non-operator user`);
    assert.equal(result.reason, 'not_operator');
  }
  assert.equal(fs.existsSync(marker), false);
});

test('a non-operator user cannot use web_fetch to reach the home network', async () => {
  const { tools } = makeTools();
  for (const url of ['http://192.168.0.50:9584/x', 'http://127.0.0.1:18801/api/settings', 'http://homeassistant.local:8123/', 'http://homelab/', 'http://10.0.0.5/']) {
    const result = await tools.executeTool('web_fetch', { url }, MEMBER);
    assert.equal(result?.reason, 'not_operator', url);
  }
});

test('the operator is not affected, and other users are not shown tools they cannot use', async () => {
  const { tools, dir } = makeTools();
  const file = path.join(dir, 'note.txt');
  const result = await tools.executeTool('write_file', { path: file, content: 'hello' }, OPERATOR);
  assert.notEqual(result?.reason, 'not_operator');

  const all = tools.getToolDefinitions({ platform: 'web' });
  const forMember = tools.toolDefinitionsForRole(all, 'webapp').map(d => d.name);
  assert.ok(all.some(d => d.name === 'exec'));
  for (const name of ['exec', 'write_file', 'edit_file', 'read_file', 'delegate_task', 'self_edit', 'remote_exec', 'web_serve']) {
    assert.equal(forMember.includes(name), false, `${name} offered to a non-operator user`);
  }
  assert.ok(forMember.includes('web_search'));
  assert.deepEqual(tools.toolDefinitionsForRole(all, 'creator'), all);
});

test('the operator can change the list in config', async () => {
  const { tools } = makeTools({ memberTools: ['web_search', 'read_file'] });
  const read = await tools.executeTool('read_file', { path: '/nonexistent' }, MEMBER);
  assert.notEqual(read?.reason, 'not_operator');
  const exec = await tools.executeTool('exec', { command: 'true' }, MEMBER);
  assert.equal(exec?.reason, 'not_operator');
});

function withAccounts(dir) {
  fs.writeFileSync(path.join(dir, 'webapp-users.json'), JSON.stringify([
    { username: 'owner', role: 'creator' }, { username: 'temp', role: 'webapp' },
  ]));
}

test('the boundary follows the account when a non-operator user signs in from Spore Code or Desktop', async () => {
  const { tools, dir } = makeTools();
  withAccounts(dir);
  const member = { sessionKey: 'cli:temp@proj', platform: 'cli', userRole: 'cli', userId: 'temp' };
  const owner = { sessionKey: 'cli:owner@proj', platform: 'cli', userRole: 'cli', userId: 'owner' };
  const stranger = { sessionKey: 'cli:who@proj', platform: 'cli', userRole: 'cli', userId: 'someone-else' };

  // Anything that would run on the server is refused.
  const marker = path.join(dir, 'ran.txt');
  for (const who of [member, stranger]) {
    for (const [name, input] of [['exec', { command: `echo x > ${marker}` }], ['remote_exec', { host: 'tower', command: 'uptime' }], ['delegate_task', { task: 'lights off' }], ['some_plugin_tool', {}]]) {
      const result = await tools.executeTool(name, input, who);
      assert.equal(result?.reason, 'not_operator', `${name} for ${who.userId}`);
    }
  }
  assert.equal(fs.existsSync(marker), false);
  const ownerResult = await tools.executeTool('write_file', { path: path.join(dir, 'ok.txt'), content: 'x' }, owner);
  assert.notEqual(ownerResult?.reason, 'not_operator');

  // They keep the tools that run on their own computer, and lose the server-side ones.
  const all = tools.getToolDefinitions({ platform: 'cli', projectContext: { cwd: '/p', localTools: ['exec', 'read_file', 'powershell_exec'] } });
  const offered = tools.toolDefinitionsForRole(all, 'cli', { userId: 'temp', platform: 'cli', clientTools: ['exec', 'read_file', 'powershell_exec'] }).map(d => d.name);
  assert.ok(offered.includes('exec') && offered.includes('read_file') && offered.includes('graph_query'));
  for (const name of ['delegate_task', 'self_edit', 'task_create', 'skill_update']) assert.ok(!offered.includes(name), name);
  assert.equal(tools.toolDefinitionsForRole(all, 'cli', { userId: 'owner', platform: 'cli' }).length, all.length);
});

test('an instance with no accounts treats its Spore Code user as the operator', async () => {
  const { tools } = makeTools();
  assert.equal(tools.isMemberSpeaker({ userRole: 'cli', userId: 'anyone' }), false);
});
