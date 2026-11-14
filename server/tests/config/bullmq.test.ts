import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock ioredis as a class constructor ───
vi.mock("ioredis", () => {
  class RedisMock {
    options: any;
    constructor(opts: any) {
      this.options = opts;
    }
    on() { return this; }
    get() { return Promise.resolve(null); }
    set() { return Promise.resolve("OK"); }
  }
  return { Redis: RedisMock, default: RedisMock };
});

// Mock bullmq
vi.mock("bullmq", () => {
  class QueueMock {
    name: string;
    constructor(name: string, _opts: any) { this.name = name; }
    add = vi.fn().mockResolvedValue({ id: "mock-job-id" });
    getJob = vi.fn();
    close = vi.fn();
  }
  class WorkerMock {
    constructor(_name: string, _processor: any, _opts: any) {}
    on() { return this; }
    close() {}
  }
  return { Queue: QueueMock, Worker: WorkerMock };
});

import { bullmqConnection } from "../../src/config/bullmq";

describe("BullMQ Config", () => {
  it("should export a bullmqConnection (Redis instance)", () => {
    expect(bullmqConnection).toBeDefined();
    expect(typeof bullmqConnection).toBe("object");
  });

  it("should have maxRetriesPerRequest set to null", () => {
    // bullmqConnection is a Redis instance — check its options
    expect(bullmqConnection.options).toBeDefined();
    expect(bullmqConnection.options.maxRetriesPerRequest).toBeNull();
  });

  it("should default to host 127.0.0.1 and port 6379", () => {
    expect(bullmqConnection.options.host).toBe("127.0.0.1");
    // port may be string from env or number
    expect(Number(bullmqConnection.options.port)).toBe(6379);
  });
});
