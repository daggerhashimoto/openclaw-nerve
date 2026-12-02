/** Tests for the HTTPS listener: when it starts, and how it answers. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { httpsListenerEnabled, startHttpsListener } from './https-listener.js';

describe('httpsListenerEnabled', () => {
  it('stays off without the certificate pair', () => {
    expect(httpsListenerEnabled(undefined, false)).toBe(false);
    expect(httpsListenerEnabled('3443', false)).toBe(false);
  });

  it('starts with certificates and an explicit SSL_PORT', () => {
    expect(httpsListenerEnabled('3443', true)).toBe(true);
    expect(httpsListenerEnabled('4443', true)).toBe(true);
  });

  it('keeps an older .env with certificates and no SSL_PORT line on HTTPS', () => {
    // The rule does not depend on the bind address, so a loopback install whose
    // Tailscale Serve endpoint proxies to https+insecure://localhost:3443 keeps working.
    expect(httpsListenerEnabled(undefined, true)).toBe(true);
  });

  it('stays off when SSL_PORT is explicitly empty, even with certificates', () => {
    expect(httpsListenerEnabled('', true)).toBe(false);
  });
});

function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Resolve with `value` after `ms`, so a race can report what did not happen. */
function after(ms: number, value: string): Promise<string> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

/** GET over TLS from the loopback listener; its certificate is self-signed. */
function get(port: number, urlPath: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port, path: urlPath, rejectUnauthorized: false, agent: false }, resolve)
      .on('error', reject);
  });
}

async function readBody(res: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of res) text += chunk;
  return text;
}

describe.skipIf(!opensslAvailable())('startHttpsListener', () => {
  let certDir: string;
  let cert: Buffer;
  let key: Buffer;
  const servers: https.Server[] = [];

  beforeAll(() => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-https-listener-'));
    const keyFile = path.join(certDir, 'key.pem');
    const certFile = path.join(certDir, 'cert.pem');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost'],
      { stdio: 'ignore' },
    );
    cert = fs.readFileSync(certFile);
    key = fs.readFileSync(keyFile);
  });

  afterAll(() => {
    fs.rmSync(certDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** Start the listener on a free loopback port, as server/index.ts does for SSL_PORT. */
  function listen(fetch: Parameters<typeof startHttpsListener>[0]['fetch']): Promise<{ server: https.Server; port: number }> {
    return new Promise((resolve) => {
      const server = startHttpsListener({ fetch, port: 0, hostname: '127.0.0.1', cert, key }, (info) => {
        resolve({ server, port: info.port });
      });
      servers.push(server);
    });
  }

  it('streams a video body while the route is still producing it', async () => {
    // The route sends the start of the body and holds the rest back until the
    // test opens the gate, the way a long video file arrives from disk. A
    // listener that reads the whole body before answering never sends the
    // start, so the gate would never open.
    const head = 'first';
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const encoder = new TextEncoder();
    const { port } = await listen(() => new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(head));
          await gate;
          controller.enqueue(encoder.encode('second'));
          controller.close();
        },
      }),
      { headers: { 'Content-Type': 'video/mp4' } },
    ));

    // A stream keeps no frame boundaries, so the head may arrive in pieces:
    // collect bytes until all of it is in, and only then open the gate.
    const headArrived = get(port, '/api/files/raw?path=clip.mp4').then((res) => new Promise<string>((resolve) => {
      let received = '';
      res.on('data', (chunk) => {
        received += String(chunk);
        if (received.length >= head.length) resolve(received);
      });
    }));
    const arrived = await Promise.race([headArrived, after(3000, 'no data within 3 s')]);
    openGate();

    expect(arrived).toBe(head);
  });

  it('gives the route the client address and an https URL', async () => {
    const app = new Hono();
    app.get('/who', (c) => c.json({ address: getConnInfo(c).remote.address, url: c.req.url }));
    const { port } = await listen(app.fetch);

    const who = JSON.parse(await readBody(await get(port, '/who')));

    // getConnInfo() feeds the rate limits, and the session cookie is Secure
    // only for an https URL (server/routes/auth.ts).
    expect(['127.0.0.1', '::ffff:127.0.0.1']).toContain(who.address);
    expect(who.url).toBe(`https://127.0.0.1:${port}/who`);
  });

  it('hands WebSocket upgrades to the server it returns', async () => {
    const { server, port } = await listen(() => new Response('not a socket'));
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => ws.send(`encrypted=${(req.socket as TLSSocket).encrypted}`));
    });

    const greeting = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false });
      ws.on('message', (data) => { resolve(String(data)); ws.close(); });
      ws.on('error', reject);
    });
    wss.close();

    expect(greeting).toBe('encrypted=true');
  });
});
