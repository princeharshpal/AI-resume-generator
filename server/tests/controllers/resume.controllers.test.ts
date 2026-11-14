import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response, NextFunction } from "express";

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

// ─── Mock DB ───
vi.mock("../../src/config/db", () => ({
  default: { query: vi.fn() },
  initDB: vi.fn(),
}));

// ─── Mock Cloudinary ───
vi.mock("../../src/config/cloudinary", () => ({
  default: {
    uploader: {
      upload_stream: vi.fn(),
      destroy: vi.fn().mockResolvedValue({ result: "ok" }),
    },
  },
}));

// ─── Mock Gemini ───
vi.mock("../../src/config/gemini", () => ({
  ai: { files: { get: vi.fn() } },
  analyseResumeFromGemini: vi.fn(),
  generateTailoredResumeFromGemini: vi.fn(),
}));

// ─── Mock pdfGenerator ───
vi.mock("../../src/utils/pdfGenerator", () => ({
  generateAtsResumePdf: vi.fn(),
}));

// ─── Mock resume queue ───
vi.mock("../../src/queues/resume.queue", () => ({
  resumeQueue: {
    add: vi.fn(),
    getJob: vi.fn(),
    close: vi.fn(),
  },
}));

// ─── Mock redis client ───
vi.mock("../../src/config/redis", () => ({
  default: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    on: vi.fn(),
  },
}));

// ─── Mock bullmq ───
vi.mock("bullmq", () => {
  class QueueMock {
    constructor() {}
    add = vi.fn();
    getJob = vi.fn();
    close() {}
  }
  class WorkerMock {
    constructor() {}
    on() { return this; }
    close() {}
  }
  return { Queue: QueueMock, Worker: WorkerMock };
});

// Import AFTER all mocks
import {
  analyseResume,
  generateTailoredResume,
  downloadAndSaveResume,
  getResumeHistory,
  getResumeById,
  deleteResumeHistory,
} from "../../src/controllers/resume.controllers";
import pool from "../../src/config/db";
import redisClient from "../../src/config/redis";
import {
  ai,
  analyseResumeFromGemini,
  generateTailoredResumeFromGemini,
} from "../../src/config/gemini";
import { generateAtsResumePdf } from "../../src/utils/pdfGenerator";
import { resumeQueue } from "../../src/queues/resume.queue";
import ApiError from "../../src/utils/ApiError";

// AsyncWrapper is fire-and-forget — flush microtasks
const flush = () => new Promise((r) => setTimeout(r, 10));

// Helper
function createMocks(overrides: {
  body?: any;
  user?: any;
  params?: any;
  query?: any;
} = {}) {
  const mockReq = {
    body: overrides.body || {},
    user: overrides.user ?? { id: 1, name: "Test User", email: "test@example.com" },
    params: overrides.params || {},
    query: overrides.query || {},
    headers: {},
    cookies: {},
  } as unknown as Request;

  const jsonFn = vi.fn().mockReturnThis();
  const statusFn = vi.fn().mockReturnValue({ json: jsonFn });
  const setHeaderFn = vi.fn();
  const endFn = vi.fn();

  const mockRes = {
    status: statusFn,
    json: jsonFn,
    setHeader: setHeaderFn,
    end: endFn,
  } as unknown as Response;

  const mockNext = vi.fn() as unknown as NextFunction;

  return { mockReq, mockRes, mockNext, statusFn, jsonFn, setHeaderFn, endFn };
}

describe("Resume Controllers with BullMQ & Redis", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(redisClient.get as any).mockResolvedValue(null);
    vi.mocked(redisClient.set as any).mockResolvedValue("OK");
  });

  const sampleResumeContent = {
    personal_info: {
      name: "John Doe",
      email: "john@example.com",
      phone: "1234567890",
      location: "New York",
    },
    target_role: "Software Engineer",
    professional_summary: "Experienced engineer",
    skills_matrix: { languages: ["JavaScript", "TypeScript"] },
    experience: [
      {
        role: "Developer",
        company: "TechCo",
        start_date: "2020",
        end_date: "2024",
        bullet_points: ["Built features"],
      },
    ],
    education: [{ institution: "MIT", degree: "BS CS" }],
    projected_match_score: 92,
    highlighted_keywords: ["React"],
    applied_added_skills: ["TypeScript"],
  };

  // ──────────────────────────────────────────
  // 1. analyseResume
  // ──────────────────────────────────────────
  describe("analyseResume", () => {
    it("should return cached analysis if present in Redis", async () => {
      const cachedData = { match_score: 88, matching_skills: ["TypeScript"] };
      vi.mocked(redisClient.get as any).mockResolvedValueOnce(JSON.stringify(cachedData));

      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        body: {
          file_name: "files/resume_123",
          job_title: "Fullstack Engineer",
          job_description: "Build web apps with React and Node",
        },
      });

      await analyseResume(mockReq, mockRes, mockNext);
      await flush();

      expect(redisClient.get).toHaveBeenCalledTimes(1);
      expect(ai.files.get).not.toHaveBeenCalled();
      expect(analyseResumeFromGemini).not.toHaveBeenCalled();
      expect(statusFn).toHaveBeenCalledWith(200);
      expect(jsonFn).toHaveBeenCalledWith({
        success: true,
        message: "Resume analysis completed successfully",
        data: cachedData,
      });
    });

    it("should call Gemini AI, cache result in Redis for 24h, and return 200 when cache misses", async () => {
      vi.mocked(redisClient.get as any).mockResolvedValueOnce(null);

      const mockFileRef = { name: "files/resume_123" };
      vi.mocked(ai.files.get as any).mockResolvedValueOnce(mockFileRef);

      const analysisResult = {
        match_score: 85,
        key_matching_skills: ["Node.js", "TypeScript"],
        critical_missing_skills: ["GraphQL"],
        feedback: "Solid foundation",
      };
      vi.mocked(analyseResumeFromGemini as any).mockResolvedValueOnce({
        text: JSON.stringify(analysisResult),
      });

      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        body: {
          file_name: "files/resume_123",
          job_title: "Backend Engineer",
          job_description: "Node.js microservices",
        },
      });

      await analyseResume(mockReq, mockRes, mockNext);
      await flush();

      expect(ai.files.get).toHaveBeenCalledWith({ name: "files/resume_123" });
      expect(analyseResumeFromGemini).toHaveBeenCalledWith(
        mockFileRef,
        "Backend Engineer",
        "Node.js microservices",
      );
      expect(redisClient.set).toHaveBeenCalledWith(
        expect.stringMatching(/^resume:analysis:[a-f0-9]{64}$/),
        JSON.stringify(analysisResult),
        "EX",
        86400,
      );
      expect(statusFn).toHaveBeenCalledWith(200);
      expect(jsonFn).toHaveBeenCalledWith({
        success: true,
        message: "Resume analysis completed successfully",
        data: analysisResult,
      });
    });

    it("should throw 500 when Gemini AI returns empty text", async () => {
      vi.mocked(redisClient.get as any).mockResolvedValueOnce(null);
      vi.mocked(ai.files.get as any).mockResolvedValueOnce({ name: "files/empty" });
      vi.mocked(analyseResumeFromGemini as any).mockResolvedValueOnce({ text: "" });

      const { mockReq, mockRes, mockNext } = createMocks({
        body: {
          file_name: "files/empty",
          job_title: "QA Engineer",
          job_description: "Automated testing",
        },
      });

      await analyseResume(mockReq, mockRes, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0] as ApiError;
      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(500);
      expect(error.message).toContain("Gemini AI returned empty response");
    });
  });

  // ──────────────────────────────────────────
  // 2. generateTailoredResume
  // ──────────────────────────────────────────
  describe("generateTailoredResume", () => {
    it("should generate ATS resume content from Gemini and return 200", async () => {
      const mockFileRef = { name: "files/sample_doc" };
      vi.mocked(ai.files.get as any).mockResolvedValueOnce(mockFileRef);

      vi.mocked(generateTailoredResumeFromGemini as any).mockResolvedValueOnce({
        text: JSON.stringify(sampleResumeContent),
      });

      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        body: {
          file_name: "files/sample_doc",
          job_title: "Software Engineer",
          job_description: "Build robust distributed systems",
          added_skills: ["Docker", "Kubernetes"],
        },
      });

      await generateTailoredResume(mockReq, mockRes, mockNext);
      await flush();

      expect(ai.files.get).toHaveBeenCalledWith({ name: "files/sample_doc" });
      expect(generateTailoredResumeFromGemini).toHaveBeenCalledWith(
        mockFileRef,
        "Software Engineer",
        "Build robust distributed systems",
        ["Docker", "Kubernetes"],
      );
      expect(statusFn).toHaveBeenCalledWith(200);
      expect(jsonFn).toHaveBeenCalledWith({
        success: true,
        message: "ATS-optimized tailored resume generated successfully",
        data: sampleResumeContent,
      });
    });

    it("should throw 500 when Gemini AI fails to return resume content", async () => {
      vi.mocked(ai.files.get as any).mockResolvedValueOnce({ name: "files/failed_doc" });
      vi.mocked(generateTailoredResumeFromGemini as any).mockResolvedValueOnce(null);

      const { mockReq, mockRes, mockNext } = createMocks({
        body: {
          file_name: "files/failed_doc",
          job_title: "Product Manager",
          job_description: "Lead product development",
        },
      });

      await generateTailoredResume(mockReq, mockRes, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0] as ApiError;
      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(500);
      expect(error.message).toContain("Failed to generate tailored ATS resume content");
    });
  });

  // ──────────────────────────────────────────
  // 3. downloadAndSaveResume (BullMQ Enqueue)
  // ──────────────────────────────────────────
  describe("downloadAndSaveResume", () => {
    it("should enqueue a job and return 202 with jobId", async () => {
      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        body: {
          job_title: "Software Engineer",
          company_name: "Google",
          resume_content: sampleResumeContent,
        },
        user: { id: 1, name: "Test User" },
      });

      const fakePdfBuffer = Buffer.from("fake-pdf");
      vi.mocked(generateAtsResumePdf as any).mockResolvedValueOnce(fakePdfBuffer);
      vi.mocked(resumeQueue.add as any).mockResolvedValueOnce({ id: "queue-job-123" });

      await downloadAndSaveResume(mockReq, mockRes, mockNext);
      await flush();

      expect(generateAtsResumePdf).toHaveBeenCalledWith(sampleResumeContent);
      expect(resumeQueue.add).toHaveBeenCalledTimes(1);
      expect(resumeQueue.add).toHaveBeenCalledWith(
        "upload-and-save-resume",
        expect.objectContaining({
          pdfBase64: fakePdfBuffer.toString("base64"),
          userId: 1,
          job_title: "Software Engineer",
          company_name: "Google",
        }),
      );

      expect(statusFn).toHaveBeenCalledWith(202);
      expect(jsonFn).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            jobId: "queue-job-123",
          }),
        }),
      );
    });

    it("should return PDF directly when format=pdf query param is set", async () => {
      const { mockReq, mockRes, mockNext, setHeaderFn, endFn } = createMocks({
        body: {
          job_title: "Designer",
          resume_content: sampleResumeContent,
        },
        query: { format: "pdf" },
        user: { id: 1, name: "Test User" },
      });

      const fakePdfBuffer = Buffer.from("fake-pdf-binary");
      vi.mocked(generateAtsResumePdf as any).mockResolvedValueOnce(fakePdfBuffer);
      vi.mocked(resumeQueue.add as any).mockResolvedValueOnce({ id: "queue-job-pdf" });

      await downloadAndSaveResume(mockReq, mockRes, mockNext);
      await flush();

      expect(setHeaderFn).toHaveBeenCalledWith("Content-Type", "application/pdf");
      expect(setHeaderFn).toHaveBeenCalledWith("Content-Length", fakePdfBuffer.length);
      expect(setHeaderFn).toHaveBeenCalledWith("X-Job-Id", "queue-job-pdf");
      expect(endFn).toHaveBeenCalledWith(fakePdfBuffer);
    });

    it("should throw 400 when no resume_content and no file_name", async () => {
      const { mockReq, mockRes, mockNext } = createMocks({
        body: { job_title: "Engineer" },
        user: { id: 1, name: "Test" },
      });

      await downloadAndSaveResume(mockReq, mockRes, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error).toBeDefined();
      expect(error.statusCode).toBe(400);
      expect(error.message).toContain("resume_content or file_name");
    });

    it("should use projected_match_score from resume content", async () => {
      const { mockReq, mockRes, mockNext } = createMocks({
        body: {
          job_title: "Dev",
          match_score: 50,
          resume_content: { ...sampleResumeContent, projected_match_score: 95 },
        },
        user: { id: 1, name: "Test" },
      });

      vi.mocked(generateAtsResumePdf as any).mockResolvedValueOnce(Buffer.from("pdf"));
      vi.mocked(resumeQueue.add as any).mockResolvedValueOnce({ id: "j1" });

      await downloadAndSaveResume(mockReq, mockRes, mockNext);
      await flush();

      const queueCallData = vi.mocked(resumeQueue.add as any).mock.calls[0][1];
      expect(queueCallData.match_score).toBe(95);
    });

    it("should pass base64-encoded PDF to the queue", async () => {
      const { mockReq, mockRes, mockNext } = createMocks({
        body: {
          job_title: "Engineer",
          resume_content: sampleResumeContent,
        },
        user: { id: 1, name: "Test" },
      });

      const pdfContent = "binary-pdf-data";
      const fakePdfBuffer = Buffer.from(pdfContent);
      vi.mocked(generateAtsResumePdf as any).mockResolvedValueOnce(fakePdfBuffer);
      vi.mocked(resumeQueue.add as any).mockResolvedValueOnce({ id: "j2" });

      await downloadAndSaveResume(mockReq, mockRes, mockNext);
      await flush();

      const queueCallData = vi.mocked(resumeQueue.add as any).mock.calls[0][1];
      const decoded = Buffer.from(queueCallData.pdfBase64, "base64");
      expect(decoded.toString()).toBe(pdfContent);
    });
  });

  // ──────────────────────────────────────────
  // 4. getResumeHistory
  // ──────────────────────────────────────────
  describe("getResumeHistory", () => {
    it("should return resume history for authenticated user", async () => {
      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        user: { id: 1, name: "Test" },
      });

      const mockRows = [
        { id: 1, job_title: "Engineer", pdf_url: "https://example.com/1.pdf" },
        { id: 2, job_title: "Designer", pdf_url: "https://example.com/2.pdf" },
      ];

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: mockRows,
        command: "SELECT",
        rowCount: 2,
        oid: 0,
        fields: [],
      });

      await getResumeHistory(mockReq, mockRes, mockNext);
      await flush();

      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining("FROM resumes"),
        [1],
      );
      expect(statusFn).toHaveBeenCalledWith(200);
      expect(jsonFn).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: mockRows,
        }),
      );
    });

    it("should throw unauthorized if no user", async () => {
      const { mockReq, mockRes, mockNext } = createMocks();
      (mockReq as any).user = undefined;

      await getResumeHistory(mockReq, mockRes, mockNext);
      await flush();

      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error).toBeDefined();
      expect(error.statusCode).toBe(401);
    });
  });

  // ──────────────────────────────────────────
  // 5. getResumeById
  // ──────────────────────────────────────────
  describe("getResumeById", () => {
    it("should return a specific resume by id", async () => {
      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        user: { id: 1 },
        params: { id: "5" },
      });

      const mockRow = { id: 5, user_id: 1, job_title: "Engineer" };
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [mockRow],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await getResumeById(mockReq, mockRes, mockNext);
      await flush();

      expect(statusFn).toHaveBeenCalledWith(200);
      expect(jsonFn).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, data: mockRow }),
      );
    });

    it("should throw 404 if resume not found", async () => {
      const { mockReq, mockRes, mockNext } = createMocks({
        user: { id: 1 },
        params: { id: "999" },
      });

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "SELECT",
        rowCount: 0,
        oid: 0,
        fields: [],
      });

      await getResumeById(mockReq, mockRes, mockNext);
      await flush();

      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error.statusCode).toBe(404);
    });
  });

  // ──────────────────────────────────────────
  // 6. deleteResumeHistory
  // ──────────────────────────────────────────
  describe("deleteResumeHistory", () => {
    it("should delete resume and return success", async () => {
      const { mockReq, mockRes, mockNext, statusFn, jsonFn } = createMocks({
        user: { id: 1 },
        params: { id: "3" },
      });

      // SELECT cloudinary_public_id
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ cloudinary_public_id: "some/id" }],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });
      // DELETE
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "DELETE",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await deleteResumeHistory(mockReq, mockRes, mockNext);
      await flush();

      expect(pool.query).toHaveBeenCalledTimes(2);
      expect(statusFn).toHaveBeenCalledWith(200);
      expect(jsonFn).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          message: "Resume history deleted successfully",
        }),
      );
    });
  });
});
