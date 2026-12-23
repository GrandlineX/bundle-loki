import { afterAll, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  setupDevKernel,
  TestContext,
  TestKernel,
  TestLib,
} from '@grandlinex/core/dev';
import { LokiLogger } from '../src/index.js';

// Two tests need a server, see .env.example and docker-compose.yml. They are left out
// without LOKI_ENDPOINT.
const [kernel] = TestContext.getEntity({
  kernel: new TestKernel(
    'TestKernel',
    'tkernel',
    import.meta.dirname,
    (k) => new LokiLogger(k, { labels: { run: randomUUID() } }),
  ),
  cleanUp: true,
});

setupDevKernel(kernel);

const logger = kernel.getLogger() as LokiLogger;
const { run } = (logger as any).labels;

const hasServer = Boolean(kernel.getConfigStore().get('LOKI_ENDPOINT'));

async function query(selector: string): Promise<any[]> {
  const url = new URL(
    '/loki/api/v1/query_range',
    kernel.getConfigStore().get('LOKI_ENDPOINT')!,
  );
  url.searchParams.set('query', `{app="tkernel", run="${run}"${selector}}`);
  url.searchParams.set('limit', '5000');
  const res = await fetch(url);
  expect(res.status).toBe(200);
  return ((await res.json()) as any).data.result;
}

afterAll(async () => {
  await logger.flush();
});

kernel.on('stop', async () => {
  kernel.warn('goodbye');
});

TestLib.testStart();
TestLib.testCore();

test.runIf(hasServer)(
  'the lines arrive in Loki',
  async () => {
    const error = vi.spyOn(logger.consoleLog, 'error');
    logger.warn('channel-a', 'same');
    logger.warn('channel-a', 'same');
    logger.error('channel-a', 'text', { id: 5 });
    logger.info('channel-a', 'x'.repeat(300_000));
    await logger.flush();
    expect(error.mock.calls.filter((el) => el[0] === 'loki')).toEqual([]);
    await vi.waitFor(async () => {
      const streams = await query(', channel="channel-a"');
      const lines = Object.fromEntries(
        streams.map((el) => [
          el.stream.level,
          el.values.map((value: string[]) => value[1]),
        ]),
      );
      expect(lines.warn).toEqual(['same', 'same']);
      expect(lines.error).toEqual(['text {"id":5}']);
      expect(lines.info[0]).toHaveLength(80_000 + '… (cut)'.length);
    }, 10_000);
  },
  15_000,
);

TestLib.testEnd();

test.runIf(hasServer)(
  'the last lines of the kernel arrive, too',
  async () => {
    await vi.waitFor(async () => {
      const lines = (await query(', channel="kernel"')).flatMap((el) =>
        el.values.map((value: string[]) => value[1]),
      );
      expect(lines).toContain('goodbye');
    }, 10_000);
  },
  15_000,
);
