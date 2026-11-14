import { describe, it, expect, vi, beforeEach } from "vitest";

// Use vi.hoisted to create variables that vi.mock factories can reference
const { capturedProcessorHolder } = vi.hoisted(() => ({
  capturedProcessorHolder: { fn: null as any },
}));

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

// ─── Mock cloudinary ───
vi.mock("../../src/config/cloudinary", () => ({
  default: {
    uploader: {
      upload_stream: vi.fn(),
    },
  },
}));

// ─── Mock pool (PostgreSQL) ───
vi.mock("../../src/config/db", () => ({
  default: { query: vi.fn() },
  initDB: vi.fn(),
}));

// ─── Mock bullmq — capture the processor function via hoisted holder ───
vi.mock("bullmq", () => {
  class QueueMock {
    constructor() {}
    add = vi.fn();
    getJob = vi.fn();
    close() {}
  }
  class WorkerMock {
    constructor(_name: string, processor: any, _opts: any) {
      capturedProcessorHolder.fn = processor;
    }
    on() { return this; }
    close() {}
  }
  return { Queue: QueueMock, Worker: WorkerMock };
});

// Import after mocks
import { resumeWorker } from "../../src/workers/resume.worker";
import cloudinary from "../../src/config/cloudinary";
import pool from "../../src/config/db";

describe("Resume Worker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should export a resumeWorker", () => {
    expect(resumeWorker).toBeDefined();
  });

  it("should have captured a processor function", () => {
    expect(capturedProcessorHolder.fn).toBeDefined();
    expect(typeof capturedProcessorHolder.fn).toBe("function");
  });

  describe("processor function", () => {
    const sampleJobData = {
      pdfBase64: Buffer.from("fake-pdf-content").toString("base64"),
      folder: "smartresume/users/1/resumes",
      publicId: "engineer_123456",
      userId: 1,
      job_title: "Software Engineer",
      company_name: "TechCo",
      job_description: "Build features",
      match_score: 90,
      matching_skills: ["JavaScript"],
      missing_skills: ["Rust"],
      added_skills: ["TypeScript"],
      resume_content: {
        personal_info: { name: "John", email: "john@example.com" },
        target_role: "Software Engineer",
      },
    };

    it("should upload PDF to Cloudinary and save to DB", async () => {
      vi.mocked(cloudinary.uploader.upload_stream as any).mockImplementation(
        (_opts: any, callback: any) => ({
          write: vi.fn(),
          end: vi.fn().mockImplementation(() => {
            callback(null, {
              secure_url: "https://res.cloudinary.com/test/resume.pdf",
              public_id: "smartresume/users/1/resumes/engineer_123456",
            });
          }),
        }),
      );

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ id: 42 }],
        command: "INSERT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      const mockJob = { data: sampleJobData };
      const result = await capturedProcessorHolder.fn(mockJob);

      expect(cloudinary.uploader.upload_stream).toHaveBeenCalledTimes(1);
      expect(cloudinary.uploader.upload_stream).toHaveBeenCalledWith(
        expect.objectContaining({
          folder: "smartresume/users/1/resumes",
          public_id: "engineer_123456",
          resource_type: "raw",
          format: "pdf",
        }),
        expect.any(Function),
      );

      expect(pool.query).toHaveBeenCalledTimes(1);
      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO resumes"),
        expect.arrayContaining([1, "Software Engineer", "TechCo"]),
      );

      expect(result).toEqual({
        resumeId: 42,
        pdf_url: "https://res.cloudinary.com/test/resume.pdf",
      });
    });

    it("should correctly decode base64 PDF buffer", async () => {
      const originalContent = "test-pdf-binary-data";
      const base64Content = Buffer.from(originalContent).toString("base64");
      const writtenChunks: Buffer[] = [];

      vi.mocked(cloudinary.uploader.upload_stream as any).mockImplementation(
        (_opts: any, callback: any) => ({
          write: vi.fn().mockImplementation((chunk: Buffer) => {
            writtenChunks.push(chunk);
          }),
          end: vi.fn().mockImplementation(() => {
            callback(null, {
              secure_url: "https://example.com/resume.pdf",
              public_id: "test_id",
            });
          }),
        }),
      );

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ id: 1 }],
        command: "INSERT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await capturedProcessorHolder.fn({
        data: { ...sampleJobData, pdfBase64: base64Content },
      });

      const totalWritten = Buffer.concat(writtenChunks);
      expect(totalWritten.toString()).toBe(originalContent);
    });

    it("should reject if Cloudinary upload fails", async () => {
      vi.mocked(cloudinary.uploader.upload_stream as any).mockImplementation(
        (_opts: any, callback: any) => ({
          write: vi.fn(),
          end: vi.fn().mockImplementation(() => {
            callback(new Error("Cloudinary quota exceeded"), null);
          }),
        }),
      );

      await expect(
        capturedProcessorHolder.fn({ data: sampleJobData }),
      ).rejects.toThrow("Cloudinary quota exceeded");

      expect(pool.query).not.toHaveBeenCalled();
    });

    it("should reject if DB insert fails", async () => {
      vi.mocked(cloudinary.uploader.upload_stream as any).mockImplementation(
        (_opts: any, callback: any) => ({
          write: vi.fn(),
          end: vi.fn().mockImplementation(() => {
            callback(null, {
              secure_url: "https://example.com/resume.pdf",
              public_id: "test_id",
            });
          }),
        }),
      );

      vi.mocked(pool.query as any).mockRejectedValueOnce(
        new Error("DB connection lost"),
      );

      await expect(
        capturedProcessorHolder.fn({ data: sampleJobData }),
      ).rejects.toThrow("DB connection lost");
    });

    it("should store resume_content as JSON string in DB", async () => {
      vi.mocked(cloudinary.uploader.upload_stream as any).mockImplementation(
        (_opts: any, callback: any) => ({
          write: vi.fn(),
          end: vi.fn().mockImplementation(() => {
            callback(null, { secure_url: "https://x.com/r.pdf", public_id: "pid" });
          }),
        }),
      );

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ id: 5 }],
        command: "INSERT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await capturedProcessorHolder.fn({ data: sampleJobData });

      const queryArgs = vi.mocked(pool.query as any).mock.calls[0][1];
      expect(queryArgs[8]).toBe(JSON.stringify(sampleJobData.resume_content));
    });
  });
});
