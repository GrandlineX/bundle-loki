import { afterEach, describe, expect, test, vi } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ICoreKernel } from '@grandlinex/core';
import { LokiLogger, type LokiOptions } from '../src/index.js';
import { readEndpoint, toLine } from '../src/util.js';

type Stream = { stream: Record<string, string>; values: [string, string][] };
type Received = {
  url: string;
  headers: IncomingHttpHeaders;
  streams: Stream[];
};

const servers: Server[] = [];

/** Stands in for Loki, with an answer of your choice */
async function createLoki(answer: () => number = () => 204, port = 0) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => {
      body += data;
    });
    req.on('end', () => {
      const status = answer();
      if (status < 300) {
        const { streams } = JSON.parse(body);
        received.push({ url: req.url!, headers: req.headers, streams });
      }
      res.writeHead(status);
      res.end(status < 300 ? undefined : 'the reason');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(port, '127.0.0.1', resolve);
  });
  const lines = () =>
    received
      .flatMap((el) => el.streams.flatMap((stream) => stream.values))
      .sort((a, b) => (BigInt(a[0]) < BigInt(b[0]) ? -1 : 1))
      .map((el) => el[1]);
  const address = server.address() as AddressInfo;
  return { received, lines, endpoint: `http://127.0.0.1:${address.port}` };
}

function createLogger(options: LokiOptions, store = {}) {
  const kernel = {
    getAppCode: () => 'shop',
    getConfigStore: () => new Map(Object.entries(store)),
  } as unknown as ICoreKernel<any>;
  const logger = new LokiLogger(kernel, {
    console: false,
    interval: 20,
    ...options,
  });
  const notes: string[] = [];
  (['info', 'warn', 'error'] as const).forEach((name) => {
    vi.spyOn(logger.consoleLog, name).mockImplementation((...args) => {
      notes.push(args.join(' '));
    });
  });
  return { logger, notes };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        }),
    ),
  );
});

describe('LokiLogger', () => {
  test('sends lines with labels and in order', async () => {
    const loki = await createLoki();
    const { logger } = createLogger({
      endpoint: loki.endpoint,
      labels: { stage: 'test', app: 'other' },
    });
    logger.info('a', 'first', { b: 1 });
    logger.log('a', 'second');
    logger.error('b', new Error('broken'));
    logger.verbose('a', 'v');
    logger.debug('a', 'd');
    logger.warn('a', 'w');
    await vi.waitFor(() => expect(loki.received).toHaveLength(1));
    const [{ url, headers, streams }] = loki.received;
    expect(url).toBe('/loki/api/v1/push');
    expect(headers.authorization).toBeUndefined();
    const base = { stage: 'test', app: 'shop' };
    expect(streams.map((el) => el.stream)).toEqual([
      { ...base, channel: 'a', level: 'info' },
      { ...base, channel: 'b', level: 'error' },
      { ...base, channel: 'a', level: 'verbose' },
      { ...base, channel: 'a', level: 'debug' },
      { ...base, channel: 'a', level: 'warn' },
    ]);
    const [first, second] = streams[0].values;
    expect(first[1]).toBe('first {"b":1}');
    expect(BigInt(second[0])).toBeGreaterThan(BigInt(first[0]));
    expect(
      Math.abs(Number(BigInt(first[0]) / 1_000_000n) - Date.now()),
    ).toBeLessThan(5000);
    expect(streams[1].values[0][1]).toContain('Error: broken\n    at ');
  });

  test('reads the settings of the kernel, options count more', async () => {
    const loki = await createLoki();
    const store = {
      LOKI_ENDPOINT: loki.endpoint,
      LOKI_USER: 'bob',
      LOKI_PASSWORD: 'pw',
      LOKI_TENANT: 'one',
    };
    const first = createLogger({}, store).logger;
    first.info('a', '1');
    await first.flush();
    const second = createLogger({ user: 'eve', tenant: 'two' }, store).logger;
    second.info('a', '2');
    await second.flush();
    const login = (el: Received) =>
      Buffer.from(el.headers.authorization!.split(' ')[1], 'base64').toString();
    expect(loki.received.map(login)).toEqual(['bob:pw', 'eve:pw']);
    expect(loki.received.map((el) => el.headers['x-scope-orgid'])).toEqual([
      'one',
      'two',
    ]);
  });

  test('only uses the console without an endpoint', async () => {
    const send = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { logger, notes } = createLogger({ console: true });
    logger.info('a', 'hello');
    await logger.flush();
    expect(notes).toEqual(['a hello']);
    expect(send).not.toHaveBeenCalled();
  });

  test('sends a full batch at once and splits long ones', async () => {
    const loki = await createLoki();
    const { logger } = createLogger({
      endpoint: loki.endpoint,
      interval: 60_000,
      batchSize: 3,
    });
    for (let i = 0; i < 7; i += 1) {
      logger.info('a', i);
    }
    await vi.waitFor(() => expect(loki.lines()).toHaveLength(7));
    expect(loki.received.length).toBeGreaterThan(2);
    expect(loki.lines()).toEqual(['0', '1', '2', '3', '4', '5', '6']);

    const large = createLogger({ endpoint: loki.endpoint }).logger;
    loki.received.length = 0;
    for (let i = 0; i < 30; i += 1) {
      large.info('a', 'x'.repeat(70_000));
    }
    await large.flush();
    expect(loki.lines()).toHaveLength(30);
    expect(loki.received).toHaveLength(3);
  });

  test.each([500, 429, 401])(
    'keeps the lines and tries again after status %i',
    async (status) => {
      let isDown = true;
      const loki = await createLoki(() => (isDown ? status : 204));
      const { logger, notes } = createLogger({ endpoint: loki.endpoint });
      logger.info('a', '1');
      await logger.flush();
      logger.info('a', '2');
      await logger.flush();
      // One note, not one for every try
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(`status ${status} the reason`);
      isDown = false;
      logger.info('a', '3');
      await vi.waitFor(() => expect(loki.lines()).toEqual(['1', '2', '3']));
      expect(notes).toEqual([notes[0], 'loki Connected again']);
    },
  );

  test('a server that starts later gets the lines, the oldest are dropped', async () => {
    const before = await createLoki();
    const port = Number(new URL(before.endpoint).port);
    await new Promise((resolve) => {
      servers.pop()!.close(resolve);
    });
    const { logger, notes } = createLogger({
      endpoint: before.endpoint,
      maxWaiting: 3,
    });
    for (let i = 0; i < 5; i += 1) {
      logger.info('a', i);
    }
    await logger.flush();
    expect(notes[0]).toContain('ECONNREFUSED');
    const loki = await createLoki(() => 204, port);
    await vi.waitFor(() => expect(loki.lines()).toHaveLength(4), 5000);
    expect(loki.lines()).toEqual([
      '2',
      '3',
      '4',
      '2 lines lost, too many were waiting',
    ]);
  });

  test('refused lines do not block the next ones', async () => {
    const answers = [400];
    const loki = await createLoki(() => answers.shift() ?? 204);
    const { logger, notes } = createLogger({ endpoint: loki.endpoint });
    logger.info('a', 'bad');
    await logger.flush();
    logger.info('a', 'good');
    await logger.flush();
    expect(loki.lines()).toEqual(['good']);
    expect(notes).toEqual(['loki 1 lines refused status 400 the reason']);
  });

  test('does not wait forever for an answer', async () => {
    const server = createServer(() => {});
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const { logger, notes } = createLogger({
      endpoint: `http://127.0.0.1:${port}`,
      timeout: 50,
    });
    logger.info('a', '1');
    await logger.flush();
    expect(notes[0]).toContain('timeout');
  });
});

describe('util', () => {
  test('every value becomes a line', () => {
    const loop: Record<string, unknown> = { a: 1 };
    loop.self = loop;
    const evil = {
      toJSON() {
        throw new Error('no');
      },
      get [Symbol.toStringTag]() {
        throw new Error('no');
      },
    };
    expect(toLine(['a', 1, null, undefined, true, 5n])).toBe(
      'a 1 null undefined true 5n',
    );
    expect(toLine([loop])).toContain('[Circular');
    expect(toLine([{ id: 5n }])).toBe('{ id: 5n }');
    expect(toLine([{ error: new Error('inner') }])).toContain('Error: inner');
    expect(typeof toLine([evil])).toBe('string');
    expect(toLine(['100% %s', 'b'])).toBe('100% %s b');
    expect(toLine(['x'.repeat(300_000)]).length).toBeLessThan(80_100);
  });

  test.each([
    ['http://loki:3100', 'http://loki:3100/loki/api/v1/push'],
    ['http://loki:3100/', 'http://loki:3100/loki/api/v1/push'],
    ['https://host/sub/', 'https://host/sub/loki/api/v1/push'],
    ['https://host/loki/api/v1/push', 'https://host/loki/api/v1/push'],
  ])('%s is %s', (endpoint, url) => {
    expect(readEndpoint(endpoint).url).toBe(url);
  });

  test('takes the login out of the address', () => {
    expect(readEndpoint('https://bob:p%40w@host')).toEqual({
      url: 'https://host/loki/api/v1/push',
      user: 'bob',
      password: 'p@w',
    });
  });

  test('an error does not show the address', () => {
    expect(() => readEndpoint('bob:secret@host')).toThrow('http');
    try {
      readEndpoint('http://bob:secret@');
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain('secret');
    }
  });
});
