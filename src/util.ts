import { inspect } from 'node:util';

/** Loki refuses lines with more than 256 KB, a character has up to 3 bytes here */
const MAX_LINE = 80_000;

/** The server does not want these lines, another try would fail as well */
export class RefusedError extends Error {}

function toText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Error || typeof value !== 'object' || value === null) {
    // With the stack and the cause of an error
    return inspect(value);
  }
  try {
    return (
      JSON.stringify(value, (_, el) => (el instanceof Error ? el.stack : el)) ??
      inspect(value)
    );
  } catch {
    // Refers to itself or has a bigint
    return inspect(value, { breakLength: Infinity });
  }
}

/** One line for the arguments of a log call, it never fails */
export function toLine(args: unknown[]): string {
  const line = args
    .map((el) => {
      try {
        return toText(el);
      } catch {
        return '<unreadable>';
      }
    })
    .join(' ');
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}… (cut)` : line;
}

export type Target = { url: string; user?: string; password?: string };

/** The address may be the one of the server, or the full one with the path */
export function readEndpoint(endpoint: string): Target {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    // Without the value, it may contain a password
    throw new Error('LOKI_ENDPOINT is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('LOKI_ENDPOINT has to start with http:// or https://');
  }
  const user = decodeURIComponent(url.username) || undefined;
  const password = decodeURIComponent(url.password) || undefined;
  url.username = '';
  url.password = '';
  const path = '/loki/api/v1/push';
  if (!url.pathname.endsWith(path)) {
    url.pathname = url.pathname.replace(/\/+$/, '') + path;
  }
  return { url: url.toString(), user, password };
}
