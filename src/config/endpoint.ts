import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

export interface ServerEndpoint {
  bind_address: string;
  port: number;
}

const DEFAULT_BIND_ADDRESS = '0.0.0.0';
const DEFAULT_PORT = 8080;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

function readConfigText(configPath: string): string {
  const path = resolve(configPath);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES)
      throw new Error('invalid_configuration_file');
    return readFileSync(fd, 'utf8');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseSimpleScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const quote = trimmed[0];
  if (quote === "'" || quote === '"') {
    if (quote === '"' && trimmed.includes('\\')) return null;
    const end = trimmed.indexOf(quote, 1);
    if (end === -1) return null;
    const rest = trimmed.slice(end + 1).trim();
    if (rest && !rest.startsWith('#')) return null;
    return trimmed.slice(1, end);
  }
  if (/^[&*!{[\]|>]/.test(trimmed)) return null;
  const comment = trimmed.search(/\s+#/);
  return (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
}

function tryParseFastServerBlock(text: string): ServerEndpoint | null {
  if (/^---|\.\.\./m.test(text) || /[&*]/.test(text)) return null;
  const lines = text.split(/\r?\n/);
  let bind_address = DEFAULT_BIND_ADDRESS;
  let port = DEFAULT_PORT;
  let inServer = false;
  let serverIndent = -1;
  let sawServer = false;

  for (const line of lines) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      if (inServer) inServer = false;
      const top = /^server\s*:(.*)$/.exec(line);
      if (top) {
        if (sawServer) return null;
        sawServer = true;
        const tail = top[1]!.trim();
        if (tail && !tail.startsWith('#')) return null;
        inServer = true;
      }
      continue;
    }
    if (!inServer) continue;
    if (serverIndent === -1) serverIndent = indent;
    if (indent !== serverIndent) continue;
    const kv = /^([a-z_]+)\s*:(.*)$/.exec(stripped);
    if (!kv) return null;
    const [, key, rawVal] = kv;
    if (key === 'bind_address') {
      const val = parseSimpleScalar(rawVal!);
      if (val === null || !val.trim()) return null;
      bind_address = val;
    } else if (key === 'port') {
      const val = parseSimpleScalar(rawVal!);
      if (val === null || !/^\d+$/.test(val)) return null;
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
      port = n;
    }
  }
  return { bind_address, port };
}

/**
 * Reads only `server.bind_address` and `server.port` for `/healthz` probing,
 * avoiding `zod`, `fs-ext`, and `yaml` cold-start overhead on standard configs.
 */
export async function readServerEndpoint(
  configPath: string,
): Promise<ServerEndpoint> {
  const text = readConfigText(configPath);
  const fast = tryParseFastServerBlock(text);
  if (fast) return fast;

  const { parseDocument } = await import('yaml');
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length) throw new Error('invalid_configuration_yaml');
  const parsed = doc.toJS({ maxAliasCount: 20 }) as {
    server?: { bind_address?: unknown; port?: unknown };
  } | null;
  const server =
    parsed && typeof parsed === 'object' && parsed.server
      ? parsed.server
      : undefined;
  const bind_address =
    server?.bind_address === undefined
      ? DEFAULT_BIND_ADDRESS
      : server.bind_address;
  const port = server?.port === undefined ? DEFAULT_PORT : server.port;
  if (typeof bind_address !== 'string' || !bind_address.trim())
    throw new Error('invalid_bind_address');
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error('invalid_port');
  return { bind_address, port };
}
