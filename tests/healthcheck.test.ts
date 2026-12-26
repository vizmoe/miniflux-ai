import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readServerEndpoint } from '../src/config/endpoint.js';
import { config, writeConfiguration } from './helpers.js';

it.each(['::1', '::'])(
  'healthchecks an IPv6-only listener bound to %s',
  async (bind_address) => {
    const root = mkdtempSync(join(tmpdir(), 'mfai-health-'));
    let requests = 0;
    const server = createServer((request, response) => {
      if (request.url === '/healthz') {
        requests++;
        response.end('ok');
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: bind_address, port: 0, ipv6Only: true }, resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('listener_address_missing');
      const cfg = config();
      cfg.server.bind_address = bind_address;
      cfg.server.port = address.port;
      const store = writeConfiguration(root, cfg);
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', 'src/healthcheck.ts', '--config', store.path],
          {
            stdio: 'ignore',
            env: {
              ...process.env,
              AI_MODEL: 'environment-cannot-override-yaml',
              MFAI_HTTP_PORT: '1',
            },
          },
        );
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(exitCode).toBe(0);
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('reads server endpoints via the lightweight parser and falls back to YAML for flow/alias configs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mfai-endpoint-'));
  try {
    const simplePath = join(root, 'simple.yaml');
    writeFileSync(
      simplePath,
      'miniflux:\n  base_url: http://example.test\nserver:\n  bind_address: "::1" # ipv6\n  port: 9091 # custom\n',
    );
    expect(await readServerEndpoint(simplePath)).toEqual({
      bind_address: '::1',
      port: 9091,
    });

    const defaultsPath = join(root, 'defaults.yaml');
    writeFileSync(defaultsPath, 'miniflux:\n  base_url: http://example.test\n');
    expect(await readServerEndpoint(defaultsPath)).toEqual({
      bind_address: '0.0.0.0',
      port: 8080,
    });

    const flowPath = join(root, 'flow.yaml');
    writeFileSync(
      flowPath,
      'server: { bind_address: "127.0.0.1", port: 8888 }\n',
    );
    expect(await readServerEndpoint(flowPath)).toEqual({
      bind_address: '127.0.0.1',
      port: 8888,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
