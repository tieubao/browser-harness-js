import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('./browser-cdp', import.meta.url));

type Tab = {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl: string;
};

type HttpLog = { method: string; url: string };
type WsLog = { path: string; method: string; params: Record<string, unknown> };

function fakeCdp(opts: { lagTicks?: number } = {}): Promise<{
  server: http.Server;
  httpRequests: HttpLog[];
  wsCalls: WsLog[];
  port: number;
}> {
  const httpRequests: HttpLog[] = [];
  const wsCalls: WsLog[] = [];
  const tabs: Tab[] = [];
  let remainingLag = opts.lagTicks ?? 0;

  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    httpRequests.push({ method, url });
    const { port } = server.address() as { port: number };

    if (url === '/json/version') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/ws/browser` }));
      return;
    }

    if (method === 'PUT' && url.startsWith('/json/new?')) {
      const targetUrl = decodeURIComponent(url.slice('/json/new?'.length));
      const tab: Tab = {
        id: 'FG111',
        type: 'page',
        url: targetUrl,
        title: 'Foreground Tab',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/ws/page/FG111`,
      };
      tabs.push(tab);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(tab));
      return;
    }

    if (url === '/json') {
      res.setHeader('content-type', 'application/json');
      if (remainingLag > 0) {
        remainingLag -= 1;
        res.end(JSON.stringify(tabs.filter((t) => t.id !== 'BG222')));
        return;
      }
      res.end(JSON.stringify(tabs));
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  server.on('upgrade', (req, sock) => {
    const path = req.url ?? '/';
    const { port } = server.address() as { port: number };
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key'] ?? ''}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    sock.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    sock.on('data', (b: Buffer) => {
      const first = b[0];
      const second = b[1];
      if (first === undefined || second === undefined) return;
      if ((first & 0x0f) === 0x08) return void sock.end();
      if (first !== 0x81) return void sock.end();

      let len = second & 127;
      let off = 2;
      if (len === 126) {
        len = b.readUInt16BE(2);
        off = 4;
      }
      const mask = b.subarray(off, off + 4);
      const masked = b.subarray(off + 4, off + 4 + len);
      const body = Buffer.alloc(masked.length);
      for (let i = 0; i < masked.length; i += 1) {
        body[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }

      const msg = JSON.parse(body.toString()) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      const params = msg.params ?? {};
      wsCalls.push({ path, method: msg.method, params });

      let result: unknown = {};
      if (path === '/ws/browser' && msg.method === 'Target.createTarget') {
        const targetUrl = String(params.url ?? '');
        tabs.push({
          id: 'BG222',
          type: 'page',
          url: targetUrl,
          title: 'Background Tab',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/ws/page/BG222`,
        });
        result = { targetId: 'BG222' };
      } else if (path.startsWith('/ws/page/') && msg.method === 'Runtime.evaluate') {
        const targetId = path.slice('/ws/page/'.length);
        const tab = tabs.find((t) => t.id === targetId);
        result = {
          result: {
            value: JSON.stringify({
              url: tab?.url ?? '',
              title: tab?.title ?? '',
              text: `body for ${targetId}`,
            }),
          },
        };
      }

      const out = Buffer.from(JSON.stringify({ id: msg.id, result }));
      const head =
        out.length < 126
          ? Buffer.from([0x81, out.length])
          : Buffer.from([0x81, 126, out.length >> 8, out.length & 255]);
      sock.write(Buffer.concat([head, out]));
    });
  });

  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        httpRequests,
        wsCalls,
        port: (server.address() as { port: number }).port,
      }),
    ),
  );
}

function run(port: number, args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', bin, ...args], {
      env: { ...process.env, BROWSER_CDP_PORT: String(port) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ stdout, stderr, code }));
    child.stdin.end();
  });
}

test('open <url> 50 --background uses /json/version + Target.createTarget, retries /json lag, never hits /json/new', async () => {
  const { server, httpRequests, wsCalls, port } = await fakeCdp({ lagTicks: 2 });
  try {
    const url = 'https://bg.example/after';
    const r = await run(port, ['open', url, '50', '--background']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^URL: https:\/\/bg\.example\/after$/m);
    assert.match(r.stdout, /^TITLE: Background Tab$/m);
    assert.match(r.stdout, /^TARGET: BG222$/m);
    assert.match(r.stdout, /body for BG222/);

    assert.ok(httpRequests.some((req) => req.method === 'GET' && req.url === '/json/version'));
    assert.equal(httpRequests.filter((req) => req.url === '/json').length, 3);
    assert.equal(
      httpRequests.some((req) => req.url.startsWith('/json/new')),
      false,
    );

    const createCall = wsCalls.find((c) => c.method === 'Target.createTarget');
    assert.deepEqual(createCall, {
      path: '/ws/browser',
      method: 'Target.createTarget',
      params: { url, background: true },
    });
    assert.ok(wsCalls.some((c) => c.path === '/ws/page/BG222' && c.method === 'Runtime.evaluate'));
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('open --background <url> 50 (flag before URL) works identically', async () => {
  const { server, httpRequests, wsCalls, port } = await fakeCdp();
  try {
    const url = 'https://bg.example/before';
    const r = await run(port, ['open', '--background', url, '50']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^URL: https:\/\/bg\.example\/before$/m);
    assert.match(r.stdout, /^TITLE: Background Tab$/m);
    assert.match(r.stdout, /^TARGET: BG222$/m);

    assert.ok(httpRequests.some((req) => req.method === 'GET' && req.url === '/json/version'));
    assert.equal(
      httpRequests.some((req) => req.url.startsWith('/json/new')),
      false,
    );
    assert.deepEqual(
      wsCalls.find((c) => c.method === 'Target.createTarget'),
      {
        path: '/ws/browser',
        method: 'Target.createTarget',
        params: { url, background: true },
      },
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('open <url> 50 without --background keeps PUT /json/new behavior and skips Target.createTarget', async () => {
  const { server, httpRequests, wsCalls, port } = await fakeCdp();
  try {
    const url = 'https://fg.example/page';
    const r = await run(port, ['open', url, '50']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^URL: https:\/\/fg\.example\/page$/m);
    assert.match(r.stdout, /^TITLE: Foreground Tab$/m);
    assert.match(r.stdout, /^TARGET: FG111$/m);

    assert.ok(
      httpRequests.some((req) => req.method === 'PUT' && req.url === `/json/new?${encodeURIComponent(url)}`),
    );
    assert.equal(
      httpRequests.some((req) => req.url === '/json/version'),
      false,
    );
    assert.equal(
      wsCalls.some((c) => c.method === 'Target.createTarget'),
      false,
    );
    assert.ok(wsCalls.some((c) => c.path === '/ws/page/FG111' && c.method === 'Runtime.evaluate'));
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('open --background without URL exits non-zero', async () => {
  const r = await run(1, ['open', '--background']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /open needs a url/);
});
