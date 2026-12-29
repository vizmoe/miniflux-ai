import { srcsetCandidates } from './minifluxSanitizer.js';

interface ProxyBase {
  origin: string;
  proxyPrefix: string;
}

const MAX_UNWRAP_DEPTH = 5;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+(?:=|==)?$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function parseProxyBase(raw: string): ProxyBase | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return null;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return { origin: parsed.origin, proxyPrefix: `${basePath}/proxy/` };
  } catch {
    return null;
  }
}

export function normalizeProxyBaseUrls(
  urls: ReadonlyArray<string | null | undefined>,
): readonly ProxyBase[] {
  const seen = new Set<string>();
  const bases: ProxyBase[] = [];
  for (const raw of urls) {
    if (!raw) continue;
    const parsed = parseProxyBase(raw);
    if (!parsed) continue;
    const key = `${parsed.origin}${parsed.proxyPrefix}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bases.push(parsed);
  }
  return bases;
}

function decodeBase64UrlUtf8(encoded: string): string | null {
  if (!encoded || !BASE64URL_SEGMENT.test(encoded)) return null;
  if (encoded.includes('=') && encoded.length % 4 !== 0) return null;
  const stripped = encoded.replace(/=+$/, '');
  if (!stripped || stripped.length % 4 === 1) return null;
  const padded = stripped + '='.repeat((4 - (stripped.length % 4)) % 4);
  const bytes = Buffer.from(padded, 'base64url');
  if (!bytes.length) return null;
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function unwrapMediaProxyUrl(
  value: string,
  proxyBases: readonly ProxyBase[],
): string {
  if (!proxyBases.length) return value;
  let current = value;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      break;
    }
    if (parsed.search || parsed.hash) break;
    const match = proxyBases.find(
      (base) =>
        parsed.origin === base.origin &&
        parsed.pathname.startsWith(base.proxyPrefix),
    );
    if (!match) break;
    const rest = parsed.pathname.slice(match.proxyPrefix.length);
    const parts = rest.split('/');
    if (parts.length !== 2 || !BASE64URL_SEGMENT.test(parts[0]!)) break;
    const decoded = decodeBase64UrlUtf8(parts[1]!);
    if (!decoded) break;
    let target: URL;
    try {
      target = new URL(decoded);
    } catch {
      break;
    }
    if (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      !target.host
    )
      break;
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

/**
 * Reverses Miniflux API media-proxy URL rewriting on media element attributes
 * so Source fingerprints and write-backs retain canonical upstream URLs.
 */
export function unwrapMediaProxyTree(
  root: HTMLElement,
  proxyBaseUrls: ReadonlyArray<string | null | undefined>,
): boolean {
  const bases = normalizeProxyBaseUrls(proxyBaseUrls);
  if (!bases.length) return false;
  let changed = false;
  const unwrapAttr = (el: Element, attr: string) => {
    const value = el.getAttribute(attr);
    if (!value) return;
    const next = unwrapMediaProxyUrl(value, bases);
    if (next !== value) {
      el.setAttribute(attr, next);
      changed = true;
    }
  };
  const unwrapSrcset = (el: Element) => {
    const value = el.getAttribute('srcset');
    if (!value) return;
    let localChanged = false;
    const next = srcsetCandidates(value)
      .map(([candidateUrl, descriptor]) => {
        const unwrapped = unwrapMediaProxyUrl(candidateUrl, bases);
        if (unwrapped !== candidateUrl) localChanged = true;
        return descriptor ? `${unwrapped} ${descriptor}` : unwrapped;
      })
      .join(', ');
    if (localChanged) {
      el.setAttribute('srcset', next);
      changed = true;
    }
  };
  for (const img of Array.from(root.querySelectorAll('img'))) {
    unwrapAttr(img, 'src');
    unwrapSrcset(img);
  }
  for (const source of Array.from(
    root.querySelectorAll('picture source, video source, audio source'),
  )) {
    unwrapAttr(source, 'src');
    unwrapSrcset(source);
  }
  for (const video of Array.from(root.querySelectorAll('video'))) {
    unwrapAttr(video, 'poster');
    unwrapAttr(video, 'src');
  }
  for (const audio of Array.from(root.querySelectorAll('audio'))) {
    unwrapAttr(audio, 'src');
  }
  return changed;
}
