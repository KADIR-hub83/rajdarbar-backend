import { randomUUID } from 'node:crypto';

import { Redis } from 'ioredis';
import { env } from '../config/env.js';

type MemoryEntry = {
  value: string;
  expiresAt: number;
};

const redis = env.REDIS_URL
  ? new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: false,
    })
  : null;

redis?.on('error', (error) => {
  console.error('[redis]', error.message);
});

const memoryCache = new Map<string, MemoryEntry>();

// Prevent concurrent requests from loading the same key repeatedly.
const pendingLoads = new Map<string, Promise<unknown>>();

const DEFAULT_MAX_MEMORY_ENTRIES = 5000;

function cleanExpiredMemoryEntries() {
  const now = Date.now();

  for (const [key, entry] of memoryCache.entries()) {
    if (entry.expiresAt <= now) {
      memoryCache.delete(key);
    }
  }
}

function enforceMemoryLimit() {
  if (memoryCache.size <= DEFAULT_MAX_MEMORY_ENTRIES) return;

  cleanExpiredMemoryEntries();

  while (memoryCache.size > DEFAULT_MAX_MEMORY_ENTRIES) {
    const firstKey = memoryCache.keys().next().value;

    if (firstKey === undefined) break;

    memoryCache.delete(firstKey);
  }
}

async function readCache<T>(key: string): Promise<T | undefined> {
  try {
    if (redis) {
      const value = await redis.get(key);

      if (value !== null) {
        return JSON.parse(value) as T;
      }

      return undefined;
    }

    const entry = memoryCache.get(key);

    if (!entry) return undefined;

    if (entry.expiresAt <= Date.now()) {
      memoryCache.delete(key);
      return undefined;
    }

    return JSON.parse(entry.value) as T;
  } catch (error) {
    console.error('[cache:read]', error);
    return undefined;
  }
}

async function writeCache<T>(
  key: string,
  value: T,
  ttlSeconds: number,
): Promise<void> {
  try {
    const serialized = JSON.stringify(value);

    if (redis) {
      await redis.set(key, serialized, 'EX', ttlSeconds);
      return;
    }

    memoryCache.set(key, {
      value: serialized,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });

    enforceMemoryLimit();
  } catch (error) {
    console.error('[cache:write]', error);
  }
}

/**
 * Cache JSON-serializable results.
 *
 * Uses Redis when REDIS_URL is configured.
 * Otherwise uses in-process memory.
 *
 * Concurrent loads for the same key are deduplicated
 * within the current server process.
 */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return load();
  }

  const cacheHit = await readCache<T>(key);

  if (cacheHit !== undefined) {
    return cacheHit;
  }

  const existingLoad = pendingLoads.get(key);

  if (existingLoad) {
    return existingLoad as Promise<T>;
  }

  const pending = (async () => {
    let lockKey = `${key}:__lock`;
    let lockToken: string | undefined;
    let lockAcquired = false;

    // Redis distributed lock: one backend instance loads a cache key.
    if (redis) {
      const waitUntil = Date.now() + 10000;

      try {
        while (Date.now() < waitUntil) {
          // Another instance may have finished loading while we waited.
          const sharedCacheHit = await readCache<T>(key);

          if (sharedCacheHit !== undefined) {
            return sharedCacheHit;
          }

          lockToken = randomUUID();

          const result = await redis.set(
            lockKey,
            lockToken,
            'PX',
            30000,
            'NX',
          );

          if (result === 'OK') {
            lockAcquired = true;
            break;
          }

          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } catch (error) {
        console.error('[cache:lock]', error);
      }
    }

    try {
      const value = await load();

      await writeCache(key, value, ttlSeconds);

      return value;
    } finally {
      if (redis && lockAcquired && lockToken) {
        try {
          // Release only the lock owned by this instance.
          await redis.eval(
            `if redis.call("get", KEYS[1]) == ARGV[1] then
               return redis.call("del", KEYS[1])
             else
               return 0
             end`,
            1,
            lockKey,
            lockToken,
          );
        } catch (error) {
          console.error('[cache:unlock]', error);
        }
      }
    }
  })();

  pendingLoads.set(key, pending);

  try {
    return await pending;
  } finally {
    if (pendingLoads.get(key) === pending) {
      pendingLoads.delete(key);
    }
  }
}

/**
 * Remove cached keys beginning with the supplied prefix.
 */
export async function invalidate(prefix: string): Promise<void> {
  for (const key of memoryCache.keys()) {
    if (key.startsWith(prefix)) {
      memoryCache.delete(key);
    }
  }

  if (!redis) return;

  try {
    let cursor = '0';

    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        'MATCH',
        `${prefix}*`,
        'COUNT',
        200,
      );

      cursor = nextCursor;

      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== '0');
  } catch (error) {
    console.error('[cache:invalidate]', error);
  }
}

/**
 * Close Redis gracefully during server shutdown.
 */
export async function closeCache(): Promise<void> {
  try {
    if (redis) {
      await redis.quit();
    }
  } catch (error) {
    console.error('[cache:close]', error);
  }
}
