import { CoreLogger, DefaultLogger, type ICoreKernel } from '@grandlinex/core';
import { readEndpoint, RefusedError, type Target, toLine } from '../util.js';

export interface LokiOptions {
  /** Address of the server such as `http://localhost:3100`, `LOKI_ENDPOINT` by default */
  endpoint?: string;

  /** Login, `LOKI_USER` and `LOKI_PASSWORD` by default */
  user?: string;

  password?: string;

  /** Header `X-Scope-OrgID` for servers with several tenants, `LOKI_TENANT` by default */
  tenant?: string;

  /** More labels for all lines. Only use values that rarely change. */
  labels?: Record<string, string>;

  /** Also write to the console, true by default */
  console?: boolean;

  /** Time in milliseconds that lines are collected, 2 seconds by default */
  interval?: number;

  /** Number of lines that are sent at once, 1000 by default */
  batchSize?: number;

  /** Number of lines that are kept while the server does not answer, 10000 by default */
  maxWaiting?: number;

  /** Longest time in milliseconds for a request, 10 seconds by default */
  timeout?: number;
}

type Level = 'verbose' | 'debug' | 'info' | 'warn' | 'error';

type Entry = { level: Level; channel: string; time: bigint; line: string };

const MAX_PAUSE = 60_000;
/** Characters in one request, servers limit its size */
const MAX_REQUEST = 1_000_000;
const NAME = 'loki';

/**
 * Sends the log to Grafana Loki, with the labels `app`, `level` and `channel`. Without an
 * endpoint it only writes to the console.
 *
 * Lines are collected and sent in the background. If the server does not answer, they wait
 * and it tries again later.
 */
export default class LokiLogger extends CoreLogger {
  readonly consoleLog: DefaultLogger;

  private readonly target: Target | null;

  private readonly headers: Record<string, string>;

  private readonly labels: Record<string, string>;

  private readonly options: Required<
    Pick<
      LokiOptions,
      'console' | 'interval' | 'batchSize' | 'maxWaiting' | 'timeout'
    >
  >;

  private waiting: Entry[] = [];

  private lost = 0;

  private failures = 0;

  private lastTime = 0n;

  private timer: ReturnType<typeof setTimeout> | null = null;

  private sending: Promise<void> | null = null;

  constructor(kernel: ICoreKernel<any>, options: LokiOptions = {}) {
    super();
    this.consoleLog = new DefaultLogger();
    this.options = {
      console: options.console ?? true,
      interval: options.interval ?? 2000,
      batchSize: options.batchSize ?? 1000,
      maxWaiting: options.maxWaiting ?? 10_000,
      timeout: options.timeout ?? 10_000,
    };
    const { interval, batchSize, maxWaiting, timeout } = this.options;
    if (![interval, batchSize, maxWaiting, timeout].every((el) => el >= 1)) {
      throw new Error('LokiLogger: numbers have to be greater than 0');
    }
    this.labels = { ...options.labels, app: kernel.getAppCode() };

    const store = kernel.getConfigStore();
    const endpoint = options.endpoint ?? store.get('LOKI_ENDPOINT');
    this.target = endpoint ? readEndpoint(endpoint) : null;
    this.headers = { 'content-type': 'application/json' };
    if (!this.target) {
      this.consoleLog.warn(NAME, 'No LOKI_ENDPOINT, only use the console');
      return;
    }
    const user = options.user ?? store.get('LOKI_USER') ?? this.target.user;
    const password =
      options.password ?? store.get('LOKI_PASSWORD') ?? this.target.password;
    if (user) {
      const login = Buffer.from(`${user}:${password ?? ''}`);
      this.headers.authorization = `Basic ${login.toString('base64')}`;
    }
    const tenant = options.tenant ?? store.get('LOKI_TENANT');
    if (tenant) {
      this.headers['X-Scope-OrgID'] = tenant;
    }
  }

  /**
   * Send all lines that are waiting. Ends at the first error, the lines stay and are sent
   * later.
   */
  async flush(): Promise<void> {
    this.clearTimer();
    this.sending ??= this.sendAll().finally(() => {
      this.sending = null;
      if (this.waiting.length > 0) {
        this.plan();
      }
    });
    await this.sending;
  }

  private push(level: Level, channel: string, args: unknown[]) {
    if (!this.target) {
      return;
    }
    // Loki sorts by time and drops lines that are equal in everything
    const now = BigInt(Date.now()) * 1_000_000n;
    this.lastTime = now > this.lastTime ? now : this.lastTime + 1n;
    const line = toLine(args);
    this.waiting.push({ level, channel, time: this.lastTime, line });
    this.trim();
    if (this.failures === 0 && this.waiting.length >= this.options.batchSize) {
      this.flush();
    } else {
      this.plan();
    }
  }

  private plan() {
    if (this.timer || this.sending) {
      return;
    }
    const { interval } = this.options;
    const pause = Math.min(
      interval * 2 ** this.failures,
      Math.max(interval, MAX_PAUSE),
    );
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, pause);
    if (this.failures > 0) {
      // The app waits for a first try before it ends, but not for a server that is down
      this.timer.unref();
    }
  }

  private clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private trim() {
    const extra = this.waiting.length - this.options.maxWaiting;
    if (extra > 0) {
      this.waiting.splice(0, extra);
      this.lost += extra;
    }
  }

  private async sendAll(): Promise<void> {
    while (this.waiting.length > 0) {
      const batch = this.waiting.splice(0, this.nextSize());
      try {
        await this.send(batch);
        this.onSuccess();
      } catch (e) {
        if (e instanceof RefusedError) {
          this.consoleLog.error(
            NAME,
            `${batch.length} lines refused`,
            e.message,
          );
        } else {
          this.waiting = batch.concat(this.waiting);
          this.trim();
          this.onFailure(e);
          return;
        }
      }
    }
  }

  private nextSize(): number {
    let size = 0;
    const end = this.waiting
      .slice(0, this.options.batchSize)
      .findIndex(({ line }) => {
        size += line.length;
        return size > MAX_REQUEST;
      });
    return end === -1 ? this.options.batchSize : Math.max(end, 1);
  }

  private async send(batch: Entry[]): Promise<void> {
    const streams = new Map<string, { stream: object; values: string[][] }>();
    batch.forEach(({ level, channel, time, line }) => {
      const key = `${level} ${channel}`;
      let el = streams.get(key);
      if (!el) {
        el = { stream: { ...this.labels, level, channel }, values: [] };
        streams.set(key, el);
      }
      el.values.push([time.toString(), line]);
    });
    const res = await fetch(this.target!.url, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ streams: [...streams.values()] }),
      signal: AbortSignal.timeout(this.options.timeout),
    });
    const text = await res.text();
    if (res.ok) {
      return;
    }
    const message = `status ${res.status} ${text.trim().slice(0, 500)}`;
    // Everything else is about the content of the lines
    if (res.status >= 500 || [401, 403, 404, 408, 429].includes(res.status)) {
      throw new Error(message);
    }
    throw new RefusedError(message);
  }

  private onSuccess() {
    if (this.failures > 0) {
      this.consoleLog.info(NAME, 'Connected again');
      this.failures = 0;
    }
    if (this.lost > 0) {
      const message = `${this.lost} lines lost, too many were waiting`;
      this.lost = 0;
      this.consoleLog.warn(NAME, message);
      this.push('warn', NAME, [message]);
    }
  }

  private onFailure(e: unknown) {
    if (this.failures === 0) {
      const { message, cause } = e as Error;
      // fetch hides the reason
      const reason = cause instanceof Error ? cause.message || cause : '';
      this.consoleLog.error(NAME, `Cannot send, try again: ${message}`, reason);
    }
    this.failures += 1;
  }

  log(channel: string, ...ags: unknown[]): void {
    if (this.options.console) {
      this.consoleLog.log(channel, ...ags);
    }
    this.push('info', channel, ags);
  }

  verbose(channel: string, ...ags: unknown[]): void {
    if (this.options.console) {
      this.consoleLog.verbose(channel, ...ags);
    }
    this.push('verbose', channel, ags);
  }

  debug(channel: string, ...ags: unknown[]): void {
    if (this.options.console) {
      this.consoleLog.debug(channel, ...ags);
    }
    this.push('debug', channel, ags);
  }

  info(channel: string, ...ags: unknown[]): void {
    if (this.options.console) {
      this.consoleLog.info(channel, ...ags);
    }
    this.push('info', channel, ags);
  }

  warn(channel: string, ...ags: unknown[]): void {
    if (this.options.console) {
      this.consoleLog.warn(channel, ...ags);
    }
    this.push('warn', channel, ags);
  }

  error(channel: string, ...ags: unknown[]): void {
    if (this.options.console) {
      this.consoleLog.error(channel, ...ags);
    }
    this.push('error', channel, ags);
  }
}
