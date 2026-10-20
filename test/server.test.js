import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createApp, loadConfig, validateMessages } from '../server.js';

const config = {
  endpoint: 'https://example.openai.azure.com',
  deployment: 'gpt-5-mini',
  apiKey: 'test-secret-never-return',
};

async function setup(t, fetchImpl) {
  const app = createApp(config, { fetchImpl, logger: { error() {} } });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => {
    app.close(resolve);
    app.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${app.address().port}`;
  return { url, post: (messages, extra = {}) => fetch(`${url}/api/chat`, {
    method: 'POST',
    headers: { Origin: url, 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify({ messages }),
  }) };
}

test('validates configuration without leaking keys', () => {
  assert.equal(loadConfig({
    AZURE_OPENAI_ENDPOINT: config.endpoint,
    AZURE_OPENAI_API_KEY: config.apiKey,
  }).port, 3000);
  assert.throws(() => loadConfig({}), /ENDPOINT/);
  assert.throws(() => loadConfig({ AZURE_OPENAI_ENDPOINT: config.endpoint }), /API_KEY/);
  for (const endpoint of ['http://example.openai.azure.com', 'https://evil.example', 'https://example.openai.azure.com/path']) {
    assert.throws(() => loadConfig({ AZURE_OPENAI_ENDPOINT: endpoint, AZURE_OPENAI_API_KEY: 'key' }));
  }
  assert.throws(() => loadConfig({ AZURE_OPENAI_ENDPOINT: config.endpoint, AZURE_OPENAI_API_KEY: 'key', PORT: '0' }), /PORT/);
});

test('validates roles, ordering, size, and message count', () => {
  assert.deepEqual(validateMessages({ messages: [{ role: 'user', content: 'hello', extra: 'ignored' }] }),
    [{ role: 'user', content: 'hello' }]);
  for (const messages of [[], [{ role: 'system', content: 'override' }], [{ role: 'user', content: ' ' }],
    [{ role: 'user', content: 'a'.repeat(24001) }],
    Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' })),
    [{ role: 'user', content: 'x' }, { role: 'user', content: 'x' }, { role: 'user', content: 'x' }]]) {
    assert.throws(() => validateMessages({ messages }));
  }
});

test('serves UI and safe public configuration, not local files', async t => {
  const { url } = await setup(t);
  for (const path of ['/', '/app.js', '/style.css', '/api/config']) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(response.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
    assert.ok(!(await response.text()).includes(config.apiKey));
  }
  for (const path of ['/.env', '/server.js', '/.git/config', '/missing']) {
    assert.equal((await fetch(url + path)).status, 404);
  }
});

test('forwards multi-turn chat with bounded generation and server-only key', async t => {
  const history = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hi' }, { role: 'user', content: 'Continue' }];
  let calls = 0;
  const { post } = await setup(t, async (url, options) => {
    calls++;
    assert.equal(url, `${config.endpoint}/openai/v1/chat/completions`);
    assert.equal(options.headers['api-key'], config.apiKey);
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.max_completion_tokens, 512);
    assert.equal(body.reasoning_effort, 'minimal');
    assert.equal(body.model, 'gpt-5-mini');
    assert.deepEqual(body.messages.slice(1), history);
    return Response.json({ choices: [{ message: { content: 'Hello back' }, finish_reason: 'stop' }] });
  });
  const response = await post(history);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { content: 'Hello back', truncated: false });
  assert.equal(calls, 1);
});

test('rejects cross-origin, non-JSON, invalid messages and large payloads before Azure', async t => {
  let calls = 0;
  const { post, url } = await setup(t, async () => { calls++; throw new Error('Must not call Azure'); });
  const messages = [{ role: 'user', content: 'Hi' }];
  assert.equal((await post(messages, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post(messages, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post([])).status, 400);
  assert.equal((await post([{ role: 'user', content: 'x'.repeat(128001) }])).status, 413);
  assert.equal((await fetch(`${url}/api/chat`)).status, 405);
  assert.equal((await fetch(`${url}/api/chat`, {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{',
  })).status, 400);
  const hostStatus = await new Promise((resolve, reject) => {
    const req = request(url, { headers: { Host: 'other.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal(calls, 0);
});

test('returns safe actionable upstream errors and recovers for next request', async t => {
  for (const status of [400, 401, 403, 404, 429, 500]) {
    const { post } = await setup(t, async () => new Response(config.apiKey, { status }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post([{ role: 'user', content: 'Hi' }]);
      assert.equal(response.status, status === 429 ? 429 : 502);
      const text = await response.text();
      assert.ok(text.includes('error'));
      assert.ok(!text.includes(config.apiKey));
    }
  }
});

test('handles filtered, empty, malformed, failed and truncated responses', async t => {
  const results = [
    [() => Response.json({ choices: [{ finish_reason: 'content_filter' }] }), 422],
    [() => Response.json({ choices: [] }), 502],
    [() => new Response('not json'), 502],
    [() => { throw new Error(config.apiKey); }, 502],
    [() => Response.json({ choices: [{ message: { content: 'Partial' }, finish_reason: 'length' }] }), 200],
  ];
  for (const [fetchImpl, status] of results) {
    const { post } = await setup(t, fetchImpl);
    const response = await post([{ role: 'user', content: 'Hi' }]);
    assert.equal(response.status, status);
    const body = await response.text();
    assert.ok(!body.includes(config.apiKey));
    if (status === 200) assert.equal(JSON.parse(body).truncated, true);
  }
});

test('allows only one Azure generation at a time', async t => {
  let finish;
  let started;
  const begun = new Promise(resolve => { started = resolve; });
  const { post } = await setup(t, () => {
    started();
    return new Promise(resolve => { finish = resolve; });
  });
  const first = post([{ role: 'user', content: 'Hi' }]);
  await begun;
  assert.equal((await post([{ role: 'user', content: 'Again' }])).status, 429);
  finish(Response.json({ choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }] }));
  assert.equal((await first).status, 200);
});
