// @invariant Workspace curation rereads authorized bounded source revisions and never copies files into shared markers.
// @covers packages/api/src/routes/knowledge-curation.ts
// @covers packages/api/src/routes/knowledge-curation-workspace.ts
// @mutation packages/api/dist/routes/knowledge-curation-workspace.js :: input.expectedSha256 !== preview.sha256 :: false
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { registerWorktrees } from '../dist/domains/workspace/workspace-security.js';
import { knowledgeCurationRoutes } from '../dist/routes/knowledge-curation.js';

const cleanups = [];
const content = '# Local deployment\nWhen the build fails, collect logs before retrying.';
const sha = (value) => createHash('sha256').update(value).digest('hex');
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'curation-workspace-'));
  const worktreeId = `curation-${randomUUID()}`;
  registerWorktrees([{ id: worktreeId, root, branch: 'fixture', head: 'fixture' }]);
  await writeFile(join(root, 'guide.md'), content);
  const db = new Database(':memory:');
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-test-session']) request.sessionUserId = request.headers['x-test-session'];
  });
  await knowledgeCurationRoutes(app, {
    db,
    markerQueue: {
      list: async () => [],
      submit: async () => {
        throw new Error('Files must not enter shared MarkerQueue');
      },
      transition: async () => {
        throw new Error('No approval allowed');
      },
    },
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const payload = { worktreeId, path: 'guide.md', expectedSha256: sha(content) };
  const preview = (patch = {}, extra = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/knowledge/curation-workspace-source',
      headers: { 'x-test-session': 'owner' },
      payload: { ...payload, ...patch },
      ...extra,
    });
  return { root, app, payload, preview };
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test('previews a registered file and produces separate trigger and execution sections in a draft-only task', async () => {
  const { app, preview, payload } = await fixture();
  const response = await preview();
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.match(body.ownerScopeKey, /^[a-f0-9]{64}$/);
  assert.match(body.candidate.revision, /^sha256:[a-f0-9]{64}$/);
  assert.equal(body.candidate.content, content);
  assert.deepEqual(body.candidate.workspaceSource, { worktreeId: payload.worktreeId, path: payload.path });
  const prepared = await app.inject({
    method: 'POST',
    url: '/api/knowledge/curation-context',
    headers: { 'x-test-session': 'owner' },
    payload: {
      outputKind: 'workflow',
      workspaceSource: { ...body.candidate.workspaceSource, revision: body.candidate.revision },
    },
  });
  assert.equal(prepared.statusCode, 200);
  assert.equal(prepared.json().ownerScopeKey, body.ownerScopeKey);
  assert.equal(prepared.json().sources[0].id, body.candidate.id);
  assert.ok(prepared.json().prompt.includes('触发条件'));
  assert.ok(prepared.json().prompt.includes('执行内容'));
  assert.ok(prepared.json().prompt.includes('不自动保存、启用规则'));
  assert.ok(prepared.json().prompt.includes(content.replaceAll('\n', '\\n')));
});

test('rejects stale displayed file hashes and changes after task preview', async () => {
  const { root, app, preview } = await fixture();
  assert.equal((await preview({ expectedSha256: '0'.repeat(64) })).statusCode, 409);
  const body = (await preview()).json();
  await writeFile(join(root, 'guide.md'), 'Changed after preview');
  const prepared = await app.inject({
    method: 'POST',
    url: '/api/knowledge/curation-context',
    headers: { 'x-test-session': 'owner' },
    payload: {
      outputKind: 'method',
      workspaceSource: { ...body.candidate.workspaceSource, revision: body.candidate.revision },
    },
  });
  assert.equal(prepared.statusCode, 409);
  assert.ok(!prepared.body.includes('Changed after preview'));
});

test('requires local authenticated identity and rejects client-supplied file contents', async () => {
  const { app, preview } = await fixture();
  assert.equal((await preview({}, { headers: {} })).statusCode, 401);
  assert.equal((await preview({}, { remoteAddress: '10.0.0.8' })).statusCode, 401);
  assert.equal(
    (await preview({}, { headers: { 'x-cat-cafe-user': 'owner', origin: 'http://localhost:3003' } })).statusCode,
    401,
  );
  assert.equal((await preview({ content: 'forged' })).statusCode, 400);
  const body = (await preview()).json();
  const payload = {
    outputKind: 'method',
    workspaceSource: { ...body.candidate.workspaceSource, revision: body.candidate.revision },
  };
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/knowledge/curation-context',
        headers: { 'x-test-session': 'owner' },
        remoteAddress: '10.0.0.8',
        payload,
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/knowledge/curation-context',
        headers: { 'x-test-session': 'owner' },
        payload: { ...payload, markerIds: ['fake'] },
      })
    ).statusCode,
    400,
  );
});

test('blocks missing roots, traversal, secrets, binary and oversized documents', async () => {
  const { root, preview } = await fixture();
  assert.equal((await preview({ worktreeId: 'not-registered' })).statusCode, 404);
  await writeFile(join(root, '.env'), 'SECRET=file');
  for (const path of ['../outside.md', '.env', '.git/config']) {
    assert.equal((await preview({ path })).statusCode, 403);
  }
  await writeFile(join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
  assert.equal((await preview({ path: 'binary.dat' })).statusCode, 415);
  await writeFile(join(root, 'large.md'), 'x'.repeat(48_001));
  assert.equal((await preview({ path: 'large.md' })).statusCode, 413);
});

test('blocks a directory symlink that escapes the registered workspace', async () => {
  const { root, preview } = await fixture();
  const outside = await mkdtemp(join(tmpdir(), 'curation-outside-'));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'secret.md'), 'outside');
  await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await preview({ path: 'linked/secret.md' })).statusCode, 403);
});
