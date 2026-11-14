import { describe, it, expect, vi, beforeEach } from "vitest";
import jwt from "jsonwebtoken";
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

// ─── Mock redis client ───
vi.mock("../../src/config/redis", () => ({
  default: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    on: vi.fn(),
  },
}));

// ─── Mock DB ───
vi.mock("../../src/config/db", () => ({
  default: { query: vi.fn() },
  initDB: vi.fn(),
}));

import pool from "../../src/config/db";
import redisClient from "../../src/config/redis";
import authenticate from "../../src/middlewares/auth.middleware";
import ApiError from "../../src/utils/ApiError";

// AsyncWrapper is fire-and-forget, so we need to flush microtasks
const flush = () => new Promise((r) => setTimeout(r, 10));

describe("Auth Middleware", () => {
  const JWT_SECRET = "test-jwt-secret";
  let mockReq: Partial<Request> & { user?: any };
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;

  beforeEach(() => {
    process.env.JWT_ACCESS_SECRET = JWT_SECRET;
    mockReq = {
      headers: {},
      cookies: {},
    };
    mockRes = {};
    mockNext = vi.fn() as unknown as NextFunction;
    vi.clearAllMocks();
    vi.mocked(redisClient.get as any).mockResolvedValue(null);
  });

  describe("authenticate", () => {
    it("should return unauthorized error when no token is present", async () => {
      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0] as ApiError;
      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("No token provided");
    });

    it("should return 401 on invalid token", async () => {
      mockReq.headers = { authorization: "Bearer invalid.token.value" };

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      const error = (mockNext as any).mock.calls[0]?.[0] as ApiError;
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Invalid access token");
    });

    it("should return 401 when token is expired", async () => {
      const expiredToken = jwt.sign(
        { user_id: 1, email: "test@example.com" },
        JWT_SECRET,
        { expiresIn: "-1s" },
      );
      mockReq.headers = { authorization: `Bearer ${expiredToken}` };

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      const error = (mockNext as any).mock.calls[0]?.[0] as ApiError;
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("expired");
    });

    it("should populate req.user and call next() on valid token and existing user", async () => {
      const validToken = jwt.sign({ user_id: 1, email: "test@example.com" }, JWT_SECRET);
      mockReq.headers = { authorization: `Bearer ${validToken}` };

      const mockUser = { id: 1, name: "Test User", email: "test@example.com", created_at: new Date() };
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [mockUser],
        command: "",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledWith();
      expect(mockReq.user).toEqual(mockUser);
    });

    it("should cache user session in Redis after DB lookup", async () => {
      const validToken = jwt.sign({ user_id: 1 }, JWT_SECRET);
      mockReq.headers = { authorization: `Bearer ${validToken}` };

      const mockUser = { id: 1, name: "Test User", email: "test@example.com" };
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [mockUser],
        command: "",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      expect(redisClient.set).toHaveBeenCalledWith(
        "user:session:1",
        JSON.stringify(mockUser),
        "EX",
        900,
      );
    });

    it("should use cached session from Redis without hitting DB", async () => {
      const validToken = jwt.sign({ user_id: 1 }, JWT_SECRET);
      mockReq.headers = { authorization: `Bearer ${validToken}` };

      const cachedUser = { id: 1, name: "Cached User", email: "cached@example.com" };
      vi.mocked(redisClient.get as any).mockResolvedValueOnce(JSON.stringify(cachedUser));

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      expect(pool.query).not.toHaveBeenCalled();
      expect(mockReq.user).toEqual(cachedUser);
      expect(mockNext).toHaveBeenCalledWith();
    });

    it("should support token from cookies", async () => {
      const validToken = jwt.sign({ user_id: 2, email: "cookie@example.com" }, JWT_SECRET);
      mockReq.cookies = { accessToken: validToken };

      const mockUser = { id: 2, name: "Cookie User", email: "cookie@example.com" };
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [mockUser],
        command: "",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledWith();
      expect(mockReq.user).toEqual(mockUser);
    });

    it("should fail if user in token no longer exists in DB", async () => {
      const validToken = jwt.sign({ user_id: 999 }, JWT_SECRET);
      mockReq.headers = { authorization: `Bearer ${validToken}` };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "",
        rowCount: 0,
        oid: 0,
        fields: [],
      });

      await authenticate(mockReq as Request, mockRes as Response, mockNext);
      await flush();

      const error = (mockNext as any).mock.calls[0]?.[0] as ApiError;
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("no longer exists");
    });
  });
});
