import { connectRedis } from '../src/services/cache';

type Command = [op: string, ...args: unknown[]];

/** In-process stand-in for the Upstash REST API that counts the commands Upstash would bill. */
export class FakeUpstash {
  readonly commands: string[] = [];
  /** 'quota' answers like an exhausted plan, 'offline' refuses the connection. */
  mode: 'ok' | 'quota' | 'offline' = 'ok';
  private readonly store = new Map<string, { value: string; expiresAt: number }>();
  private readonly originalFetch = globalThis.fetch;

  /** Answers Upstash calls itself and passes every other request to the given handler. */
  static async connect(upstream: (url: string) => unknown = () => []): Promise<FakeUpstash> {
    const fake = new FakeUpstash();
    process.env['UPSTASH_REDIS_REST_URL'] = 'https://upstash.test';
    process.env['UPSTASH_REDIS_REST_TOKEN'] = 'token';
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://upstash.test')) return fake.respond(JSON.parse(String(init?.body)));
      return Response.json(await upstream(url));
    }) as typeof fetch;
    await connectRedis();
    fake.commands.length = 0;
    return fake;
  }

  async disconnect(): Promise<void> {
    globalThis.fetch = this.originalFetch;
    delete process.env['UPSTASH_REDIS_REST_URL'];
    delete process.env['UPSTASH_REDIS_REST_TOKEN'];
    await connectRedis();
  }

  count(prefix: string): number {
    return this.commands.filter((command) => command.startsWith(prefix)).length;
  }

  /** Stores a value the way another backend instance would. */
  seed(key: string, data: unknown, ttlSeconds: number): void {
    const entry = { data, cachedAt: Date.now(), ttl: ttlSeconds };
    this.store.set(key, { value: JSON.stringify(entry), expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  private respond(body: Command | Command[]): Response {
    if (this.mode === 'offline') throw new TypeError('fetch failed');
    const batch = Array.isArray(body[0]) ? (body as Command[]) : [body as Command];
    this.commands.push(...batch.map(([op, ...args]) => `${op.toUpperCase()} ${args[0] ?? ''}`));
    if (this.mode === 'quota') {
      return Response.json({ error: 'ERR max requests limit exceeded' }, { status: 400 });
    }
    const results = batch.map((command) => ({ result: this.execute(command) }));
    return Response.json(Array.isArray(body[0]) ? results : results[0]);
  }

  private execute([op, ...args]: Command): unknown {
    const key = String(args[0]);
    const live = this.store.get(key);
    if (live && live.expiresAt <= Date.now()) this.store.delete(key);
    const encode = (value: string) => Buffer.from(value).toString('base64');

    switch (op.toUpperCase()) {
      case 'PING':
        return encode('PONG');
      case 'GET': {
        const value = this.store.get(key)?.value;
        return value === undefined ? null : encode(value);
      }
      case 'SET': {
        const options = args.slice(2).map((option) => String(option).toLowerCase());
        if (options.includes('nx') && this.store.has(key)) return null;
        const seconds = Number(options[options.indexOf('ex') + 1]);
        const value = typeof args[1] === 'string' ? args[1] : JSON.stringify(args[1]);
        this.store.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
        return 'OK';
      }
      case 'DEL':
        return args.filter((k) => this.store.delete(String(k))).length;
      case 'EVAL': {
        const [, , lockKey, token] = args.map(String);
        return this.store.get(lockKey)?.value === token && this.store.delete(lockKey) ? 1 : 0;
      }
      case 'KEYS':
        return [...this.store.keys()].filter((k) => k.startsWith(key.replace(/\*$/, ''))).map(encode);
      default:
        throw new Error(`FakeUpstash does not support ${op}`);
    }
  }
}
