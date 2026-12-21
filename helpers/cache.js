// Cache chave→JSON com TTL. Usa o Redis do compose quando REDIS_URL está
// definido (ex.: redis://redis:6379); sem ele, ou com o Redis fora do ar, cai num
// Map em memória — o cache é só otimização, nunca pode derrubar a requisição.

const REDIS_TIMEOUT_MS = 300;
const MEMORY_MAX_KEYS = 5000;

const memory = new Map(); // key -> { value, expiresAt }
let redisClient = null;
let redisReady = false;
let redisStarted = false;

const startRedis = () => {
  if (redisStarted || !process.env.REDIS_URL) return;
  redisStarted = true;
  try {
    const { createClient } = require("redis");
    redisClient = createClient({
      url: process.env.REDIS_URL,
      // Sem fila offline: com o Redis fora, o comando falha na hora e usamos a memória.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 2000,
        reconnectStrategy: (retries) => Math.min(1000 * (retries + 1), 30_000),
      },
    });
    let warned = false;
    redisClient.on("ready", () => {
      redisReady = true;
      warned = false;
    });
    redisClient.on("end", () => { redisReady = false; });
    redisClient.on("error", (err) => {
      redisReady = false;
      if (!warned) console.warn(`[cache] Redis indisponível, usando memória: ${err.message}`);
      warned = true;
    });
    redisClient.connect().catch(() => {});
  } catch (err) {
    console.warn(`[cache] Redis desativado: ${err.message}`);
    redisClient = null;
  }
};

const withTimeout = (promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), REDIS_TIMEOUT_MS).unref?.()),
  ]);

const memoryGet = (key) => {
  const entry = memory.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return undefined;
  }
  return entry.value;
};

const memorySet = (key, value, ttlSeconds) => {
  if (memory.size >= MEMORY_MAX_KEYS) {
    // Descarta a entrada mais antiga (ordem de inserção do Map).
    memory.delete(memory.keys().next().value);
  }
  memory.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
};

/** Valor guardado (já desserializado) ou undefined se não houver. */
const get = async (key) => {
  startRedis();
  if (redisClient && redisReady) {
    try {
      const raw = await withTimeout(redisClient.get(key));
      return raw == null ? undefined : JSON.parse(raw);
    } catch (_) {
      /* cai para a memória */
    }
  }
  return memoryGet(key);
};

const set = async (key, value, ttlSeconds) => {
  startRedis();
  memorySet(key, value, ttlSeconds);
  if (redisClient && redisReady) {
    try {
      await withTimeout(redisClient.set(key, JSON.stringify(value), { EX: ttlSeconds }));
    } catch (_) {
      /* memória já tem o valor */
    }
  }
};

module.exports = { get, set };
