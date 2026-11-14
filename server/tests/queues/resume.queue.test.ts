import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock ioredis as class ───
vi.mock("ioredis", () => {
  class RedisMock {
    options: any;
    constructor(opts: any) { this.options = opts; }
    on() { return this; }
    get() { return Promise.resolve(null); }
    set() { return Promise.resolve("OK"); }
  }
  return { Redis: RedisMock, default: RedisMock };
});

// ─── Mock bullmq ───
// We track calls via module-level functions inside the factory (no external refs)
vi.mock("bullmq", () => {
  const _addCalls: any[] = [];
  const _getJobCalls: any[] = [];
  let _addReturnValue: any = { id: "default-job-id" };
  let _getJobReturnValue: any = null;

  class QueueMock {
    name: string;
    opts: any;
    constructor(name: string, opts: any) {
      this.name = name;
      this.opts = opts;
    }
    async add(jobName: string, data: any) {
      _addCalls.push({ jobName, data });
      return _addReturnValue;
    }
    async getJob(jobId: string) {
      _getJobCalls.push(jobId);
      return _getJobReturnValue;
    }
    close() {}
    // Expose for assertions
    static _addCalls = _addCalls;
    static _getJobCalls = _getJobCalls;
    static _setAddReturn(val: any) { _addReturnValue = val; }
    static _setGetJobReturn(val: any) { _getJobReturnValue = val; }
    static _reset() {
      _addCalls.length = 0;
      _getJobCalls.length = 0;
      _addReturnValue = { id: "default-job-id" };
      _getJobReturnValue = null;
    }
  }
  class WorkerMock {
    constructor() {}
    on() { return this; }
    close() {}
  }
  return { Queue: QueueMock, Worker: WorkerMock };
});

import { resumeQueue } from "../../src/queues/resume.queue";
import { Queue } from "bullmq";

describe("Resume Queue", () => {
  beforeEach(() => {
    (Queue as any)._reset();
  });

  it("should export a resumeQueue object", () => {
    expect(resumeQueue).toBeDefined();
    expect(typeof resumeQueue.add).toBe("function");
  });

  it("should be created with the queue name 'resume-upload'", () => {
    expect((resumeQueue as any).name).toBe("resume-upload");
  });

  it("should add a job to the queue with correct data", async () => {
    const jobData = {
      pdfBase64: "dGVzdA==",
      folder: "smartresume/users/1/resumes",
      publicId: "test_resume_123",
      userId: 1,
      job_title: "Software Engineer",
      company_name: "Test Corp",
      job_description: "Build stuff",
      match_score: 85,
      matching_skills: ["JavaScript", "React"],
      missing_skills: ["Go"],
      added_skills: ["TypeScript"],
      resume_content: { personal_info: { name: "Test" } },
    };

    const result = await resumeQueue.add("upload-and-save-resume", jobData);

    expect(result.id).toBe("default-job-id");
    expect((Queue as any)._addCalls.length).toBe(1);
    expect((Queue as any)._addCalls[0].jobName).toBe("upload-and-save-resume");
    expect((Queue as any)._addCalls[0].data).toEqual(jobData);
  });

  it("should support getJob to retrieve a job by id", async () => {
    const mockJob = {
      id: "job-456",
      data: { userId: 1 },
      getState: vi.fn().mockResolvedValue("completed"),
      progress: 100,
    };

    (Queue as any)._setGetJobReturn(mockJob);

    const job = await resumeQueue.getJob("job-456");
    expect(job).toBeDefined();
    expect(job!.id).toBe("job-456");
  });

  it("should return null/undefined for non-existent job", async () => {
    (Queue as any)._setGetJobReturn(null);

    const job = await resumeQueue.getJob("non-existent-id");
    expect(job).toBeNull();
  });
});
