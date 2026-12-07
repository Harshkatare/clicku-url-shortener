import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { JwtPayload } from "jsonwebtoken";
import request from "supertest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { db, pool } from "../src/db/index.js";
import { users } from "../src/db/schema/users.js";
import { refreshTokens } from "../src/db/schema/refresh-tokens.js";
import { protect } from "../src/middleware/auth.middleware.js";
import { REFRESH_COOKIE_MAX_AGE_MS } from "../src/modules/auth/auth.cookies.js";
import { hashRefreshToken } from "../src/modules/auth/auth.tokens.js";
import { eq } from "drizzle-orm";
import { describe, it, expect, afterAll, vi } from "vitest";

type VerifiedJwt = JwtPayload & {
  userId: string;
  sid?: string;
};

function verifyJwt(token: string): VerifiedJwt {
  return jwt.verify(token, env.JWT_SECRET) as VerifiedJwt;
}

function extractRefreshCookie(
  setCookieHeader: string | string[] | undefined
): { rawCookie: string; token: string } {
  expect(setCookieHeader).toBeDefined();
  const cookies = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : [setCookieHeader!];
  const rawCookie = cookies.find((c) => c.startsWith("refreshToken="));
  expect(rawCookie).toBeDefined();
  expect(rawCookie).toContain("refreshToken=");
  expect(rawCookie).toContain("HttpOnly");
  expect(rawCookie).toContain("SameSite=Lax");
  expect(rawCookie).toContain("Path=/api/v1/auth");
  expect(rawCookie).toContain("Max-Age=604800");
  expect(rawCookie).not.toMatch(/Domain=/i);

  const rawValue = rawCookie!.slice("refreshToken=".length).split(";")[0];
  return {
    rawCookie: rawCookie!,
    token: decodeURIComponent(rawValue),
  };
}

describe("Auth API Integration Tests", () => {
  // Use a uniques email for this test run
  const testEmail = `test_${Date.now()}@example.com`;
  const testPassword = "securePassword123";
  let authToken = "";
  let accessToken = "";
  let createdUserId = "";
  let signupFamilyId = "";
  let signupTokenHash = "";

  // 1. Test Successful Signup
  it("should register a new user with status 201 and return a JWT token", async () => {
    const beforeRequest = Date.now();
    const res = await request(app)
      .post("/api/v1/auth/signup")
      .set("x-forwarded-for", "8.8.8.8")
      .set(
        "user-agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      )
      .send({
        name: "Test User",
        email: testEmail,
        password: testPassword,
      });
    const afterRequest = Date.now();

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty("token");
    expect(typeof res.body.data.token).toBe("string");
    expect(res.body.data).toHaveProperty("accessToken");
    expect(typeof res.body.data.accessToken).toBe("string");
    expect(res.body.data).not.toHaveProperty("refreshToken");
    expect(res.body.data).not.toHaveProperty("tokenHash");

    const decodedLegacy = verifyJwt(res.body.data.token);
    expect((decodedLegacy.exp as number) - (decodedLegacy.iat as number)).toBe(
      604_800
    );
    expect(decodedLegacy.sid).toBeUndefined();

    const decodedAccess = verifyJwt(res.body.data.accessToken);
    expect((decodedAccess.exp as number) - (decodedAccess.iat as number)).toBe(
      900
    );
    expect(typeof decodedAccess.userId).toBe("string");
    expect(typeof decodedAccess.sid).toBe("string");

    createdUserId = decodedAccess.userId;
    signupFamilyId = decodedAccess.sid!;

    const { token: rawCookieToken } = extractRefreshCookie(
      res.headers["set-cookie"]
    );
    signupTokenHash = hashRefreshToken(rawCookieToken);

    const rows = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.userId, createdUserId));

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.familyId).toBe(signupFamilyId);
    expect(row.tokenHash).toBe(signupTokenHash);
    expect(row.lastUsedAt).toBeNull();
    expect(row.revokedAt).toBeNull();
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(
      beforeRequest + REFRESH_COOKIE_MAX_AGE_MS - 1000
    );
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(
      afterRequest + REFRESH_COOKIE_MAX_AGE_MS + 1000
    );
    expect(row.deviceType).toBe("Desktop");
    expect(row.browser).toBe("Chrome");
    expect(row.os).toBe("Windows");
    expect(row.ipHash).toMatch(/^[a-f0-9]{64}$/);
    if (row.location !== null) {
      expect(row.location.startsWith(", ")).toBe(false);
      expect(row.location.length).toBeLessThanOrEqual(100);
    }

    // save tokens for later tests
    authToken = res.body.data.token;
    accessToken = res.body.data.accessToken;
  });

  // 2. Test Dulplicate Email Prevention (409 Conflict)
  it("should reject duplicates registration with 409 Conflict", async () => {
    const res = await request(app).post("/api/v1/auth/signup").send({
      name: "Test User Duplicate",
      email: testEmail,
      password: testPassword,
    });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("User already exists");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  // 3. Test Successful Login
  it("should login successfully with status 200 and return a JWT token", async () => {
    const beforeRequest = Date.now();
    const res = await request(app).post("/api/v1/auth/login").send({
      email: testEmail,
      password: testPassword,
    });
    const afterRequest = Date.now();

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty("token");
    expect(res.body.data).toHaveProperty("accessToken");
    expect(res.body.data).not.toHaveProperty("refreshToken");
    expect(res.body.data).not.toHaveProperty("tokenHash");

    const decodedLoginAccess = verifyJwt(res.body.data.accessToken);
    expect(typeof decodedLoginAccess.sid).toBe("string");

    const { token: loginRawCookieToken } = extractRefreshCookie(
      res.headers["set-cookie"]
    );
    const loginTokenHash = hashRefreshToken(loginRawCookieToken);

    const rows = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.userId, createdUserId));

    expect(rows).toHaveLength(2);
    const loginRow = rows.find((r) => r.tokenHash === loginTokenHash);
    expect(loginRow).toBeDefined();
    expect(loginRow!.familyId).toBe(decodedLoginAccess.sid);
    expect(loginRow!.familyId).not.toBe(signupFamilyId);
    expect(loginRow!.tokenHash).not.toBe(signupTokenHash);
    expect(loginRow!.lastUsedAt).toBeNull();
    expect(loginRow!.revokedAt).toBeNull();
    expect(loginRow!.expiresAt.getTime()).toBeGreaterThanOrEqual(
      beforeRequest + REFRESH_COOKIE_MAX_AGE_MS - 1000
    );
    expect(loginRow!.expiresAt.getTime()).toBeLessThanOrEqual(
      afterRequest + REFRESH_COOKIE_MAX_AGE_MS + 1000
    );
  });

  // 4. Test Invalid Password (401 Unauthorized)
  it("should reject login with wrong password with 401 Unauthorized", async () => {
    const res = await request(app).post("/api/v1/auth/login").send({
      email: testEmail,
      password: "WrongPassword999",
    });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("Invalid credentials");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  // 5. Test Protected Route with Valid Bearer Token (/me)
  it("should return the current user profile when valid token is provided", async () => {
    const res = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.email).toBe(testEmail);
    expect(res.body.data.name).toBe("Test User");
    expect(res.body.data.role).toBe("user");
  });

  // 5b. Test Protected Route and protect middleware with 15m accessToken (with sid)
  it("should authenticate /me with accessToken and populate req.user.sid", async () => {
    const res = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(createdUserId);
    expect(res.body.data.email).toBe(testEmail);
    expect(res.body.data.name).toBe("Test User");
    expect(res.body.data.role).toBe("user");

    const reqWithAccess = {
      headers: { authorization: `Bearer ${accessToken}` },
    } as Request;
    const nextWithAccess = vi.fn() as unknown as NextFunction;
    await protect(reqWithAccess, {} as Response, nextWithAccess);
    expect(nextWithAccess).toHaveBeenCalledTimes(1);
    expect(reqWithAccess.user).toEqual({
      id: createdUserId,
      role: "user",
      sid: signupFamilyId,
    });

    const reqWithLegacy = {
      headers: { authorization: `Bearer ${authToken}` },
    } as Request;
    const nextWithLegacy = vi.fn() as unknown as NextFunction;
    await protect(reqWithLegacy, {} as Response, nextWithLegacy);
    expect(nextWithLegacy).toHaveBeenCalledTimes(1);
    expect(reqWithLegacy.user?.sid).toBeUndefined();
  });

  // 6. Test Protected Route without Token (401 Unauthorized)
  it("should reject /me request with 401 when no token is provided", async () => {
    const res = await request(app).get("/api/v1/auth/me");

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("Unauthorized");
  });

  // 7. Verify /me is decoupled from strict 10-request authRateLimit
  it("should allow repeated /me requests without being throttled by authRateLimit", async () => {
    for (let i = 0; i < 6; i++) {
      const res = await request(app)
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${authToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    }
  });

  // 8. Test Login Rejection for Deactivated Account
  it("should reject login for deactivated user with 401 Invalid credentials", async () => {
    await db
      .update(users)
      .set({ isActive: false })
      .where(eq(users.email, testEmail));

    const res = await request(app).post("/api/v1/auth/login").send({
      email: testEmail,
      password: testPassword,
    });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("Invalid credentials");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  // 9. Test Protected Route Rejection for Deactivated Account Token
  it("should reject /me request for deactivated user with 401 Account is deactivated", async () => {
    const res = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${authToken}`);

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("Account is deactivated");

    // Restore active status
    await db
      .update(users)
      .set({ isActive: true })
      .where(eq(users.email, testEmail));
  });

  // 10. Test Rejecting Oversized Name on Signup (400 Bad Request)
  it("should reject signup when name exceeds 100 characters with 400 Bad Request", async () => {
    const res = await request(app).post("/api/v1/auth/signup").send({
      name: "A".repeat(101),
      email: `toolong_${Date.now()}@example.com`,
      password: "securePassword123",
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  // 11. Test Rejecting Oversized Password on Signup (400 Bad Request)
  it("should reject signup when password exceeds 128 characters with 400 Bad Request", async () => {
    const res = await request(app).post("/api/v1/auth/signup").send({
      name: "Test User",
      email: `toolongpw_${Date.now()}@example.com`,
      password: "A".repeat(129),
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  // 12. Test Rejecting Oversized Password on Login (400 Bad Request)
  it("should reject login when password exceeds 128 characters with 400 Bad Request", async () => {
    const res = await request(app).post("/api/v1/auth/login").send({
      email: testEmail,
      password: "A".repeat(129),
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("should reject login with 401 when password_hash is null", async () => {
    const nullPwEmail = `test_nullpw_${Date.now()}@example.com`;
    const testUserId = crypto.randomUUID();

    try {
      await db.insert(users).values({
        id: testUserId,
        name: "Null Password User",
        email: nullPwEmail,
        passwordHash: null,
      });

      const res = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: nullPwEmail, password: "anyPassword123" });

      expect(res.status).toBe(401);
      expect(res.headers["set-cookie"]).toBeUndefined();
    } finally {
      await db.delete(users).where(eq(users.id, testUserId));
    }
  });

  // Clean up database connection after tests finish
  afterAll(async () => {
    try {
      if (createdUserId) {
        const rows = await db
          .select()
          .from(refreshTokens)
          .where(eq(refreshTokens.userId, createdUserId));
        expect(rows.length).toBe(2);

        await db.delete(users).where(eq(users.email, testEmail));

        const remaining = await db
          .select()
          .from(refreshTokens)
          .where(eq(refreshTokens.userId, createdUserId));
        expect(remaining).toHaveLength(0);
      } else {
        await db.delete(users).where(eq(users.email, testEmail));
      }
    } finally {
      await pool.end();
    }
  });
});

