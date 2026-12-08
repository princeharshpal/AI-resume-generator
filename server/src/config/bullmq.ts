import { Redis } from "ioredis";

const redisUrl = process.env.REDIS_URL;

const bullmqConnection = redisUrl
  ? new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    })
  : new Redis({
      port: Number(process.env.REDIS_PORT) || 6379,
      host: process.env.REDIS_HOST || "127.0.0.1",
      password: process.env.REDIS_PASSWORD || undefined,
      maxRetriesPerRequest: null,
    });

export { bullmqConnection };
