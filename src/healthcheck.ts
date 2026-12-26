import { get } from 'node:http';
import { argumentsOf } from './config/cli.js';
import { readServerEndpoint } from './config/endpoint.js';

function probe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = get(
      { host, port, path: '/healthz', timeout: 4000 },
      (response) => {
        response.resume();
        const code = response.statusCode ?? 0;
        resolve(code >= 200 && code < 300);
      },
    );
    req.once('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.once('error', () => resolve(false));
  });
}

try {
  const { bind_address, port } = await readServerEndpoint(argumentsOf().path);
  const loopback: Record<string, string> = {
    '0.0.0.0': '127.0.0.1',
    '::': '::1',
  };
  const host = loopback[bind_address] ?? bind_address;
  const ok = await probe(host, port);
  process.exitCode = ok ? 0 : 1;
} catch {
  process.exitCode = 1;
}
