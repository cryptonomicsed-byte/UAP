import test from 'node:test';
import assert from 'node:assert/strict';

// Exercise the mounted Hono router with a real SQLite fixture on Linux CI.
// Session ownership is an HTTP gate; it is NOT a Rust kernel tool permit.
process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET = 'v6-route-fixture';
const { db } = await import('../server/src/db.ts');
const { deployment } = await import('../server/src/deployment.ts');
const { v6Api } = await import('../server/src/routes-v6.ts');
const { openWorkforce } = await import('../server/src/lib/workforce-runtime.ts');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('owner-v6', 'owner-v6@example.invalid', 'Owner', 1);
deployment.claimOwner('owner-v6');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('other-v6', 'other-v6@example.invalid', 'Other', 1);
db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('v6-session', 'owner-v6', 1, Date.now() + 60_000);
const insertBot = db.prepare('INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES (?,?,?,?,1,1)');
insertBot.run('mine-v6', 'owner-v6', 'Owned', 'managed');
insertBot.run('foreign-v6', 'other-v6', 'Foreign', 'managed');
const request = (url, method = 'GET', body, authenticated = true) => v6Api.request(url, {
  method,
  headers: { 'Content-Type': 'application/json', ...(authenticated ? { Cookie: 'grokbot_session=v6-session' } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const DIGEST = 'b'.repeat(64);

test('only static public reads bypass the v6 session gate', async () => {
  assert.equal((await request('/health', 'GET', undefined, false)).status, 200);
  assert.equal((await request('/roles/roster', 'GET', undefined, false)).status, 200);
  for (const [url, method, body] of [
    ['/workforce/activate', 'POST', { roleSlug: 'analyst', roleDigest: DIGEST }],
    ['/sid/install', 'POST', { template: 'coding-agent' }],
    ['/bots/mine-v6/theme', 'GET'],
    ['/bots/mine-v6/nostr-identity', 'GET'],
    ['/tickets', 'GET'],
  ]) {
    assert.equal((await request(url, method, body, false)).status, 401, `${method} ${url}`);
  }
});

test('bot id ownership applies before Nostr identity, listeners, and fallback/theme changes', async () => {
  for (const [url, method, body] of [
    ['/bots/foreign-v6/nostr-identity', 'GET'],
    ['/bots/foreign-v6/nostr-listen', 'POST', {}],
    ['/bots/foreign-v6/nostr-listen/stop', 'POST', {}],
    ['/bots/foreign-v6/calls', 'GET'],
    ['/bots/foreign-v6/fallback', 'GET'],
    ['/bots/foreign-v6/theme', 'POST', { css: 'body { color: red }' }],
    ['/bots/foreign-v6/autonomy', 'POST', { mode: 'act' }],
  ]) {
    assert.equal((await request(url, method, body)).status, 404, `${method} ${url}`);
  }
  assert.equal((await request('/bots/mine-v6/fallback/switch-back', 'POST', { loginKey: 'unbound-login' })).status, 404);
});

test('SID birth and workforce activation reject caller-supplied foreign tenants', async () => {
  const activate = { roleSlug: 'analyst', roleDigest: DIGEST };
  assert.equal((await request('/workforce/activate', 'POST', { ...activate, tenantId: 'other-v6' })).status, 403);
  assert.equal((await request('/sid/install', 'POST', { template: 'coding-agent', tenantId: 'other-v6' })).status, 403);
  assert.equal((await request('/sid/spawn', 'POST', { template: 'coding-agent', parentSid: 'foreign', tenantId: 'other-v6' })).status, 403);
  const born = await request('/workforce/activate', 'POST', activate);
  assert.equal(born.status, 200);
  assert.equal((await born.json()).installation.tenantId, 'owner-v6');
  assert.equal((await request('/workforce/task', 'POST', { sid: 'missing', intent: 'review', idempotencyKey: 'mismatch-v6', tenantId: 'other-v6' })).status, 403);
  assert.equal((await request('/sid/spawn', 'POST', { template: 'coding-agent', parentSid: 'foreign' })).status, 400);
});

test('a foreign task ID or replay key cannot leak or mutate another tenant task', async () => {
  const rt = openWorkforce(db);
  const foreign = rt.activateRole({ tenantId: 'other-v6', roleSlug: 'guard', roleDigest: DIGEST });
  const victim = rt.assignTask({ tenantId: 'other-v6', sid: foreign.sid, intent: 'review foreign file', riskClass: 'READ_DRAFT', idempotencyKey: 'shared-v6-key' });
  const own = rt.activateRole({ tenantId: 'owner-v6', roleSlug: 'guard', roleDigest: DIGEST });
  const before = rt.task(victim.taskId).status;
  const replay = await request('/workforce/task', 'POST', { sid: own.sid, intent: 'review own file', riskClass: 'READ_DRAFT', idempotencyKey: 'shared-v6-key' });
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).code, 'idempotency_conflict');
  assert.equal((await request('/workforce/teardown', 'POST', { taskId: victim.taskId, outcome: 'SUCCEEDED' })).status, 404);
  assert.equal(rt.task(victim.taskId).status, before);
});
