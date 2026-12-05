import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { IsharaToolsServer, RedactingLogger } from '../src/index.js';

function httpGet(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
  });
}

describe('Phase 3: xterm.js Mobile Web Interface', () => {
  const servers: IsharaToolsServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.stop({ terminateSessions: true });
      }
    }
  });

  it('serves locally bundled xterm.js UI assets with strict CSP and no external CDNs', async () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    assert.equal(fs.existsSync(path.join(publicDir, 'index.html')), true);
    assert.equal(fs.existsSync(path.join(publicDir, 'app.js')), true);
    assert.equal(fs.existsSync(path.join(publicDir, 'styles.css')), true);
    assert.equal(fs.existsSync(path.join(publicDir, 'xterm.css')), true);

    const server = new IsharaToolsServer({
      port: 0,
      publicDir,
      logger: new RedactingLogger({ silent: true }),
    });
    servers.push(server);
    const info = await server.start();

    const baseUrl = `${info.protocol}://${info.host}:${info.port}`;

    // Verify index.html
    const indexRes = await httpGet(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const csp = String(indexRes.headers['content-security-policy'] ?? '');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);

    assert.match(indexRes.body, /interactive-widget=resizes-content/);
    assert.match(indexRes.body, /type="password"/);
    assert.match(indexRes.body, /data-mod="ctrl"/);
    assert.match(indexRes.body, /data-mod="alt"/);
    assert.match(indexRes.body, /xterm\.css/);
    assert.match(indexRes.body, /app\.js/);
    assert.equal(/https?:\/\//i.test(indexRes.body), false);

    // Verify bundled JS and CSS
    const jsRes = await httpGet(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.ok(jsRes.body.length > 10_000, 'Expected bundled xterm.js app.js');
    assert.equal(jsRes.body.includes('localStorage'), false);

    const cssRes = await httpGet(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);

    const xtermCssRes = await httpGet(`${baseUrl}/xterm.css`);
    assert.equal(xtermCssRes.status, 200);
    assert.match(xtermCssRes.body, /\.xterm/);
  });
});
