import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

vi.mock("../../src/config/db", () => ({
  default: {
    query: vi.fn(),
  },
  initDB: vi.fn(),
}));

vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(),
    compare: vi.fn(),
  },
}));

vi.mock("jsonwebtoken", () => ({
  default: {
    sign: vi.fn(),
    verify: vi.fn(),
    decode: vi.fn(),
  },
}));

import pool from "../../src/config/db";
import {
  registerUser,
  loginUser,
  refreshToken,
  getProfile,
  logoutUser,
} from "../../src/controllers/user.controllers";
import ApiError from "../../src/utils/ApiError";

const flush = () => new Promise((r) => setTimeout(r, 10));

describe("User Controllers Unit Tests", () => {
  let mockReq: Partial<Request> & { user?: any };
  let mockRes: {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
    cookie: ReturnType<typeof vi.fn>;
    clearCookie: ReturnType<typeof vi.fn>;
  };
  let mockNext: NextFunction;

  beforeEach(() => {
    process.env.JWT_ACCESS_SECRET = "test-access-secret";
    process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
    mockReq = {
      body: {},
      cookies: {},
      headers: {},
    };
    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      cookie: vi.fn().mockReturnThis(),
      clearCookie: vi.fn().mockReturnThis(),
    };
    mockNext = vi.fn() as unknown as NextFunction;
    vi.clearAllMocks();
  });

  // ──────────────────────────────────────────
  // 1. registerUser
  // ──────────────────────────────────────────
  describe("registerUser", () => {
    it("should throw 400 if user already exists", async () => {
      mockReq.body = {
        name: "Alice",
        email: "alice@example.com",
        password: "password123",
      };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ email: "alice@example.com" }],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await registerUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(400);
      expect(error.message).toContain("User Already Exists");
    });

    it("should hash password, insert user into DB, and return 201", async () => {
      mockReq.body = {
        name: "Bob",
        email: "bob@example.com",
        password: "password123",
      };

      // Email check returns empty (not existing)
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "SELECT",
        rowCount: 0,
        oid: 0,
        fields: [],
      });

      // bcrypt.hash returns hashed password
      vi.mocked(bcrypt.hash as any).mockResolvedValueOnce("hashed_password_123");

      // INSERT query succeeds
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "INSERT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await registerUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(bcrypt.hash).toHaveBeenCalledWith("password123", 10);
      expect(pool.query).toHaveBeenCalledWith(
        "INSERT INTO users (name, email, password) VALUES ($1, $2, $3)",
        ["Bob", "bob@example.com", "hashed_password_123"],
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalledWith({
        message: "User registered Successfully",
      });
    });
  });

  // ──────────────────────────────────────────
  // 2. loginUser
  // ──────────────────────────────────────────
  describe("loginUser", () => {
    it("should throw 401 if user is not found by email", async () => {
      mockReq.body = { email: "notfound@example.com", password: "pwd" };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "SELECT",
        rowCount: 0,
        oid: 0,
        fields: [],
      });

      await loginUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Invalid Credentials");
    });

    it("should throw 401 if password does not match", async () => {
      mockReq.body = { email: "alice@example.com", password: "wrong_password" };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ id: 1, email: "alice@example.com", password: "hashed_pwd" }],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      vi.mocked(bcrypt.compare as any).mockResolvedValueOnce(false);

      await loginUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Invalid Credentials");
    });

    it("should login successfully, set cookies, and return tokens + user without password", async () => {
      mockReq.body = { email: "alice@example.com", password: "correct_password" };

      const dbUser = {
        id: 1,
        name: "Alice",
        email: "alice@example.com",
        password: "hashed_pwd",
      };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [dbUser],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      vi.mocked(bcrypt.compare as any).mockResolvedValueOnce(true);
      vi.mocked(jwt.sign as any)
        .mockReturnValueOnce("signed-access-token")
        .mockReturnValueOnce("signed-refresh-token");

      // INSERT into refresh_tokens
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "INSERT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await loginUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(pool.query).toHaveBeenCalledWith(
        "INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)",
        [1, "signed-refresh-token", expect.any(Date)],
      );

      expect(mockRes.cookie).toHaveBeenCalledWith("accessToken", "signed-access-token", expect.any(Object));
      expect(mockRes.cookie).toHaveBeenCalledWith("refreshToken", "signed-refresh-token", expect.any(Object));
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        message: "User logged in Successfully",
        accessToken: "signed-access-token",
        user: { id: 1, name: "Alice", email: "alice@example.com" },
      });
    });
  });

  // ──────────────────────────────────────────
  // 3. refreshToken
  // ──────────────────────────────────────────
  describe("refreshToken", () => {
    it("should throw 401 and clear cookies if no token provided", async () => {
      mockReq.cookies = {};
      mockReq.body = {};
      mockReq.headers = {};

      await refreshToken(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockRes.clearCookie).toHaveBeenCalledWith("accessToken", expect.any(Object));
      expect(mockRes.clearCookie).toHaveBeenCalledWith("refreshToken", expect.any(Object));
      expect(mockNext).toHaveBeenCalledTimes(1);
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Unauthorized request");
    });

    it("should delete token from DB, clear cookies, and throw 401 if jwt.verify fails", async () => {
      mockReq.cookies = { refreshToken: "bad-token" };

      vi.mocked(jwt.verify as any).mockImplementation(() => {
        throw new Error("jwt expired");
      });

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "DELETE",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await refreshToken(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(pool.query).toHaveBeenCalledWith(
        "DELETE FROM refresh_tokens WHERE token = $1",
        ["bad-token"],
      );
      expect(mockRes.clearCookie).toHaveBeenCalledWith("accessToken", expect.any(Object));
      expect(mockRes.clearCookie).toHaveBeenCalledWith("refreshToken", expect.any(Object));
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Invalid or expired refresh token");
    });

    it("should throw 401 if token is not found in DB refresh_tokens table", async () => {
      mockReq.cookies = { refreshToken: "valid-jwt-but-not-in-db" };

      vi.mocked(jwt.verify as any).mockReturnValue({
        user_id: 10,
        email: "u@example.com",
        name: "User",
      });

      // Token not in refresh_tokens table
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "SELECT",
        rowCount: 0,
        oid: 0,
        fields: [],
      });

      await refreshToken(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockRes.clearCookie).toHaveBeenCalledWith("accessToken", expect.any(Object));
      expect(mockRes.clearCookie).toHaveBeenCalledWith("refreshToken", expect.any(Object));
      const error = (mockNext as any).mock.calls[0]?.[0];
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain("Invalid refresh token or session expired");
    });

    it("should issue new tokens, update DB, set cookies, and return 200 on valid refresh token", async () => {
      mockReq.cookies = { refreshToken: "valid-refresh-token" };

      vi.mocked(jwt.verify as any).mockReturnValue({
        user_id: 1,
        email: "alice@example.com",
        name: "Alice",
      });

      // 1. SELECT * FROM refresh_tokens
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 1, token: "valid-refresh-token" }],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      // 2. SELECT id, name, email FROM users
      const existingUser = { id: 1, name: "Alice", email: "alice@example.com" };
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [existingUser],
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      // jwt.sign for access and refresh
      vi.mocked(jwt.sign as any)
        .mockReturnValueOnce("new-access-token")
        .mockReturnValueOnce("new-refresh-token");

      // 3. UPDATE refresh_tokens
      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "UPDATE",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await refreshToken(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockRes.cookie).toHaveBeenCalledWith("accessToken", "new-access-token", expect.any(Object));
      expect(mockRes.cookie).toHaveBeenCalledWith("refreshToken", "new-refresh-token", expect.any(Object));
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        message: "Access token refreshed successfully",
        accessToken: "new-access-token",
        user: existingUser,
      });
    });
  });

  // ──────────────────────────────────────────
  // 4. getProfile
  // ──────────────────────────────────────────
  describe("getProfile", () => {
    it("should return the user details from req.user", async () => {
      const user = {
        id: 1,
        name: "Alice",
        email: "alice@example.com",
        created_at: new Date(),
      };
      mockReq.user = user;

      await getProfile(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        user,
      });
    });
  });

  // ──────────────────────────────────────────
  // 5. logoutUser
  // ──────────────────────────────────────────
  describe("logoutUser", () => {
    it("should clear auth cookies and return 200 message when refresh token is provided", async () => {
      mockReq.cookies = {
        refreshToken: "refresh-token-123",
      };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "DELETE",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await logoutUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(pool.query).toHaveBeenCalledWith(
        "DELETE FROM refresh_tokens WHERE token = $1",
        ["refresh-token-123"],
      );
      expect(mockRes.clearCookie).toHaveBeenCalledWith("accessToken", expect.any(Object));
      expect(mockRes.clearCookie).toHaveBeenCalledWith("refreshToken", expect.any(Object));
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        message: "Logged out successfully",
      });
    });

    it("should delete token from DB and clear cookies when authorization header is provided", async () => {
      mockReq.headers = {
        authorization: "Bearer some-token-abc",
      };

      vi.mocked(pool.query as any).mockResolvedValueOnce({
        rows: [],
        command: "DELETE",
        rowCount: 1,
        oid: 0,
        fields: [],
      });

      await logoutUser(mockReq as Request, mockRes as unknown as Response, mockNext);
      await flush();

      expect(pool.query).toHaveBeenCalledWith(
        "DELETE FROM refresh_tokens WHERE token = $1",
        ["some-token-abc"],
      );
      expect(mockRes.clearCookie).toHaveBeenCalledWith("accessToken", expect.any(Object));
      expect(mockRes.clearCookie).toHaveBeenCalledWith("refreshToken", expect.any(Object));
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });
  });
});
