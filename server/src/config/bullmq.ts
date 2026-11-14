import { Redis } from "ioredis";

const bullmqConnection = new Redis({
  port: (process.env.REDIS_PORT || 6379) as number,
  host: process.env.REDIS_HOST || "127.0.0.1",
  password: process.env.REDIS_PASSWORD,
  maxRetriesPerRequest: null,
});

export { bullmqConnection };
