import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createServer as dev, preview } from 'vite';
import { createWebHandler } from '../../dist/web.js';

const aliases = ['/locations', '/train-locations', '/providers', '/train-providers', '/journeys', '/train-journeys', '/train-status'];

test('only the seven Node GET aliases reach the development and preview API target', async context => {
  const calls = [];
  const backend = createServer((request, response) => {
    calls.push(request.url);
    response.end(request.url);
  }).listen(0, '127.0.0.1');
  context.after(() => backend.close());
  await once(backend, 'listening');
  process.env.API_ORIGIN = 'http://127.0.0.1:' + backend.address().port;
  const node = createWebHandler(async request => {
    const url = new URL(request.url);
    return new Response(url.pathname + url.search);
  });
  for (const kind of ['dev', 'preview']) {
    const local = { host: '127.0.0.1', port: 0 };
    const server = kind === 'dev' ? await dev({ server: local }) : await preview({ preview: local });
    try {
      if (kind === 'dev') await server.listen();
      const base = 'http://127.0.0.1:' + server.httpServer.address().port;
      calls.length = 0;
      for (const path of aliases) {
        const url = base + '/api' + path + '?query=A%20B&offset=0';
        const expected = path + '?query=A%20B&offset=0';
        assert.equal(await (await node(new Request(url))).text(), expected);
        assert.equal(await (await fetch(url)).text(), expected);
      }
      for (const path of ['/api/health', '/api/mcp', '/api/station-board', '/api/providers/other', '/api/unknown']) {
        assert.equal((await fetch(base + path, { headers: { accept: 'text/html' } })).status, 404, path);
      }
      for (const path of ['/api/mcp', '/api/providers']) {
        assert.equal((await fetch(base + path, { method: 'POST' })).status, 405, path);
      }
      assert.equal(calls.length, 7);
    } finally { await server.close(); }
  }
});
