import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { redisConfig, type RedisConfig } from '../../config/env';

const LOCAL_MAX_ENTRIES = 5000;
// Startup waits this long for the first connection when Redis is required.
const STARTUP_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 5_000;
// A command that has not answered by then is treated like Redis being down:
// callers already handle that (cache miss, fail-open limiter, closed refresh).
const COMMAND_TIMEOUT_MS = 2_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
// 1 s, 2 s, 4 s ... capped at 30 s: an outage costs Upstash two connection
// attempts a minute per process, not a tight loop.
const MAX_BACKOFF_MS = 30_000;

/** Override for tests; the app always uses the environment. */
export const REDIS_CONFIG = Symbol('REDIS_CONFIG');

export type RedisState = 'disabled' | 'connecting' | 'ready' | 'reconnecting' | 'closed';

export function reconnectDelay(attempt: number): number {
  return Math.min(1000 * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
}

/** Error text without anything that could identify credentials. */
function reason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/WRONGPASS|NOAUTH|invalid password|invalid username/i.test(msg)) return 'authentication failed (check the password in REDIS_URL)';
  return msg.replace(/rediss?:\/\/\S+/gi, '<redis-url>').slice(0, 200);
}

/**
 * The one Redis connection of this process. Every cache, replay window and
 * limiter goes through it.
 *
 * Not required (local default): without REDIS_URL a bounded in-process map stands
 * in, so a single developer API still has a dashboard cache, replay and limits.
 * With several processes those become per process.
 *
 * Required (production default): no map. Boot fails if Redis cannot be reached,
 * readiness fails while it is down, and a command that fails while it is down
 * reports "miss" to the caller, whose own policy then applies (see
 * REDIS_INTEGRATION_AUDIT.md section 2).
 */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly cfg: RedisConfig;
  private readonly client: Redis | null;
  private readonly local = new Map<string, { value: string; expiresAt: number }>();
  private state: RedisState = 'disabled';
  private lastError: string | null = null;
  private wasReady = false;
  private shuttingDown = false;

  constructor(@Optional() @Inject(REDIS_CONFIG) cfg?: RedisConfig) {
    this.cfg = cfg ?? redisConfig();
    if (!this.cfg.url) {
      this.logger.warn('REDIS_URL not set, using a per-process in-memory cache (single instance only)');
      this.client = null;
      return;
    }
    this.client = new Redis(this.cfg.url, {
      lazyConnect: true,
      // Shows in CLIENT LIST, so the API's connections are identifiable on the server.
      connectionName: 'bobs-momo-api',
      keyPrefix: this.cfg.keyPrefix,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: CONNECT_TIMEOUT_MS,
      commandTimeout: COMMAND_TIMEOUT_MS,
      retryStrategy: (attempt) => (this.shuttingDown ? null : reconnectDelay(attempt)),
    });
    this.state = 'connecting';
    this.client.on('ready', () => {
      this.state = 'ready';
      this.lastError = null;
      this.logger.log(
        `${this.wasReady ? 'reconnected' : 'connected'} to ${this.cfg.target} (tls=${this.cfg.tls}, prefix="${this.cfg.keyPrefix}")`,
      );
      this.wasReady = true;
    });
    this.client.on('close', () => {
      if (this.state === 'ready') this.logger.warn(`connection to ${this.cfg.target} lost`);
      if (this.state !== 'closed') this.state = 'reconnecting';
    });
    this.client.on('reconnecting', (delay: number) => {
      this.state = 'reconnecting';
      this.logger.warn(`reconnecting to ${this.cfg.target} in ${Math.round(delay / 1000)} s`);
    });
    this.client.on('end', () => {
      this.state = 'closed';
    });
    // Without a listener ioredis would raise an unhandled 'error' event. The same
    // failure repeats on every retry, so it is logged once until it changes.
    this.client.on('error', (err: unknown) => {
      const text = reason(err);
      if (text !== this.lastError) this.logger.warn(`redis error: ${text}`);
      this.lastError = text;
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.client) return;
    const started = Date.now();
    try {
      await withTimeout(this.client.connect(), STARTUP_TIMEOUT_MS);
      await this.client.ping();
      this.logger.log(`ready in ${Date.now() - started} ms`);
    } catch (err) {
      const text = this.lastError ?? reason(err);
      if (this.cfg.required) {
        this.shuttingDown = true;
        this.client.disconnect();
        throw new Error(`Redis is required but ${this.cfg.target} is unreachable: ${text}`);
      }
      this.logger.warn(`Redis unavailable at startup (${text}); continuing, retrying in the background`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) return;
    this.shuttingDown = true;
    try {
      await withTimeout(this.client.quit(), SHUTDOWN_TIMEOUT_MS);
    } catch {
      this.client.disconnect();
    }
    this.state = 'closed';
    this.logger.log('connection closed');
  }

  get required(): boolean {
    return this.cfg.required;
  }

  get status(): RedisState {
    return this.state;
  }

  async ping(): Promise<boolean> {
    if (!this.client || this.client.status !== 'ready') return false;
    try {
      return (await this.client.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  async get<T>(key: string): Promise<T | null> {
    if (!this.client) {
      const hit = this.local.get(key);
      if (!hit) return null;
      if (hit.expiresAt <= Date.now()) {
        this.local.delete(key);
        return null;
      }
      return JSON.parse(hit.value) as T;
    }
    try {
      const raw = await this.client.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!this.client) {
      // Serialised like Redis, so callers never share a mutable object.
      this.local.delete(key);
      this.local.set(key, { value: JSON.stringify(value), expiresAt: Date.now() + ttlSeconds * 1000 });
      if (this.local.size > LOCAL_MAX_ENTRIES) {
        // Map iterates in insertion order: the first key is the oldest write.
        this.local.delete(this.local.keys().next().value!);
      }
      return;
    }
    try {
      await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    } catch {
      /* cache write failures are never fatal */
    }
  }

  /**
   * Atomic counter whose window starts at its first hit. Returns the new count,
   * or 0 when Redis is unreachable so a Redis outage never locks everyone out of
   * logging in (a limiter that fails closed is an outage of its own).
   */
  async incr(key: string, ttlSeconds: number): Promise<number> {
    if (!this.client) {
      const hit = this.local.get(key);
      const live = hit && hit.expiresAt > Date.now() ? hit : null;
      const next = (live ? Number(live.value) : 0) + 1;
      this.local.set(key, {
        value: String(next),
        expiresAt: live ? live.expiresAt : Date.now() + ttlSeconds * 1000,
      });
      return next;
    }
    try {
      // One round trip, and the expiry is set in the same transaction as the
      // first increment: a counter can never be left without a TTL.
      const res = await this.client.multi().set(key, 0, 'EX', ttlSeconds, 'NX').incr(key).exec();
      const [err, n] = res?.[1] ?? [null, 0];
      return err ? 0 : Number(n);
    } catch {
      return 0;
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (!this.client) {
      for (const k of keys) this.local.delete(k);
      return;
    }
    try {
      await this.client.del(...keys);
    } catch {
      /* ignore */
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
