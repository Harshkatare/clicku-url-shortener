import crypto from "crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import app from "../src/app.js";
import { db, pool } from "../src/db/index.js";
import { refreshTokens } from "../src/db/schema/refresh-tokens.js";
import { users } from "../src/db/schema/users.js";
import { REFRESH_COOKIE_MAX_AGE_MS } from "../src/modules/auth/auth.cookies.js";
import { generateRefreshToken } from "../src/modules/auth/auth.tokens.js";

function assertClearedRefreshCookie(
  setCookieHeader: string | string[] | undefined
): void {
  expect(setCookieHeader).toBeDefined();
  const cookies = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : [setCookieHeader!];
  const rawCookie = cookies.find((c) => c.startsWith("refreshToken="));
  expect(rawCookie).toBeDefined();
  expect(rawCookie).toContain("refreshToken=;");
  expect(rawCookie).toContain("Max-Age=0");
  expect(rawCookie).toContain("Path=/api/v1/auth");
  expect(rawCookie).toContain("HttpOnly");
  expect(rawCookie).toContain("SameSite=Lax");
  expect(rawCookie).not.toMatch(/Domain=/i);
}

async function seedRefreshRow(overrides: {
  userId: string;
  familyId: string;
  replacedBy?: string | null;
  revokedAt?: Date | null;
  expiresAt?: Date;
}) {
  const { token, tokenHash } = generateRefreshToken();
  const [row] = await db
    .insert(refreshTokens)
    .values({
      id: crypto.randomUUID(),
      userId: overrides.userId,
      tokenHash,
      familyId: overrides.familyId,
      replacedBy: overrides.replacedBy ?? null,
      revokedAt: overrides.revokedAt ?? null,
      expiresAt:
        overrides.expiresAt ?? new Date(Date.now() + REFRESH_COOKIE_MAX_AGE_MS),
      lastUsedAt: null,
    })
    .returning();

  return { token, row };
}

describe("POST /api/v1/auth/logout", () => {
  const userId = crypto.randomUUID();
  const email = `logout_${Date.now()}@example.com`;

  beforeAll(async () => {
    await db.insert(users).values({
      id: userId,
      name: "Logout Test User",
      email,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await db.delete(users).where(eq(users.id, userId));
    } finally {
      await pool.end();
    }
  });

  it("rejects missing or empty refresh cookie with 401 and zero Set-Cookie", async () => {
    const missingRes = await request(app).post("/api/v1/auth/logout");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body).toEqual({
      success: false,
      message: "Refresh token missing",
    });
    expect(missingRes.headers["set-cookie"]).toBeUndefined();

    const emptyRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", "refreshToken=");
    expect(emptyRes.status).toBe(401);
    expect(emptyRes.body).toEqual({
      success: false,
      message: "Refresh token missing",
    });
    expect(emptyRes.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects unknown refresh cookie with 401 and clears the cookie", async () => {
    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", "refreshToken=non-existent-logout-token");

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      success: false,
      message: "Invalid refresh token",
    });
    assertClearedRefreshCookie(res.headers["set-cookie"]);
  });

  it("revokes the session family, clears cookie, and leaves sessionsInvalidatedAt null", async () => {
    const familyId = crypto.randomUUID();
    const { token, row } = await seedRefreshRow({ userId, familyId });

    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `refreshToken=${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { message: "Logged out successfully" },
    });
    assertClearedRefreshCookie(res.headers["set-cookie"]);

    const [updatedRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, row.id))
      .limit(1);
    expect(updatedRow.revokedAt).not.toBeNull();

    const [userRow] = await db
      .select({ sessionsInvalidatedAt: users.sessionsInvalidatedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    expect(userRow.sessionsInvalidatedAt).toBeNull();

    const refreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${token}`);
    expect(refreshRes.status).toBe(401);
    assertClearedRefreshCookie(refreshRes.headers["set-cookie"]);
  });

  it("isolates logout to the presented family and keeps other device families active", async () => {
    const loggedOutFamily = crypto.randomUUID();
    const otherFamily = crypto.randomUUID();
    const { token: logoutToken, row: logoutRow } = await seedRefreshRow({
      userId,
      familyId: loggedOutFamily,
    });
    const { token: otherToken, row: otherRow } = await seedRefreshRow({
      userId,
      familyId: otherFamily,
    });

    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `refreshToken=${logoutToken}`);
    expect(logoutRes.status).toBe(200);
    assertClearedRefreshCookie(logoutRes.headers["set-cookie"]);

    const [revokedRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, logoutRow.id))
      .limit(1);
    const [untouchedRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, otherRow.id))
      .limit(1);

    expect(revokedRow.revokedAt).not.toBeNull();
    expect(untouchedRow.revokedAt).toBeNull();

    const otherRefreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${otherToken}`);
    expect(otherRefreshRes.status).toBe(200);
    expect(otherRefreshRes.body.data.accessToken).toEqual(expect.any(String));
  });

  it("revokes active child rows on stale-tab logout and stays idempotent on repeat calls", async () => {
    const familyId = crypto.randomUUID();
    const originalRevokedAt = new Date(Date.now() - 1000);
    const { row: activeChild } = await seedRefreshRow({
      userId,
      familyId,
    });
    const { token: staleToken, row: staleParent } = await seedRefreshRow({
      userId,
      familyId,
      replacedBy: activeChild.id,
      revokedAt: originalRevokedAt,
    });

    const firstLogout = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `refreshToken=${staleToken}`);
    expect(firstLogout.status).toBe(200);
    assertClearedRefreshCookie(firstLogout.headers["set-cookie"]);

    const [parentAfter] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, staleParent.id))
      .limit(1);
    const [childAfter] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, activeChild.id))
      .limit(1);

    expect(parentAfter.revokedAt?.getTime()).toBe(originalRevokedAt.getTime());
    expect(childAfter.revokedAt).not.toBeNull();

    const repeatLogout = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `refreshToken=${staleToken}`);
    expect(repeatLogout.status).toBe(200);
    assertClearedRefreshCookie(repeatLogout.headers["set-cookie"]);
  });

  it("revokes and clears cookie on an expired known refresh token with 200", async () => {
    const familyId = crypto.randomUUID();
    const { token, row } = await seedRefreshRow({
      userId,
      familyId,
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `refreshToken=${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { message: "Logged out successfully" },
    });
    assertClearedRefreshCookie(res.headers["set-cookie"]);

    const [updatedRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, row.id))
      .limit(1);
    expect(updatedRow.revokedAt).not.toBeNull();
  });

  it("does not clear the refresh cookie on unexpected 5xx database failures", async () => {
    vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("simulated db failure");
    });

    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", "refreshToken=valid-looking-cookie");

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});
