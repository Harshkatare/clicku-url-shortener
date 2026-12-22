import crypto from "crypto";
import jwt from "jsonwebtoken";
import type { JwtPayload } from "jsonwebtoken";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { db, pool } from "../src/db/index.js";
import { refreshTokens } from "../src/db/schema/refresh-tokens.js";
import { users } from "../src/db/schema/users.js";
import { UnauthorizedError } from "../src/lib/errors/index.js";
import {
  loginRateLimit,
  refreshRateLimit,
  signupRateLimit,
} from "../src/lib/rate-limit/auth-rate-limit.js";
import { REFRESH_COOKIE_MAX_AGE_MS } from "../src/modules/auth/auth.cookies.js";
import authRoutes from "../src/modules/auth/auth.routes.js";
import * as authService from "../src/modules/auth/auth.service.js";
import {
  generateRefreshToken,
  hashRefreshToken,
} from "../src/modules/auth/auth.tokens.js";

type VerifiedJwt = JwtPayload & {
  userId: string;
  sid?: string;
};

function verifyJwt(token: string): VerifiedJwt {
  return jwt.verify(token, env.JWT_SECRET) as VerifiedJwt;
}

function extractRefreshCookie(setCookieHeader: string | string[] | undefined): {
  rawCookie: string;
  token: string;
} {
  expect(setCookieHeader).toBeDefined();
  const cookies = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : [setCookieHeader!];
  const rawCookie = cookies.find((c) => c.startsWith("refreshToken="));
  expect(rawCookie).toBeDefined();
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
  id?: string;
  userId: string;
  familyId: string;
  replacedBy?: string | null;
  revokedAt?: Date | null;
  expiresAt?: Date;
  deviceType?: string | null;
  browser?: string | null;
  os?: string | null;
  ipHash?: string | null;
  location?: string | null;
}) {
  const { token, tokenHash } = generateRefreshToken();
  const id = overrides.id ?? crypto.randomUUID();
  const [row] = await db
    .insert(refreshTokens)
    .values({
      id,
      userId: overrides.userId,
      tokenHash,
      familyId: overrides.familyId,
      replacedBy: overrides.replacedBy ?? null,
      revokedAt: overrides.revokedAt ?? null,
      expiresAt:
        overrides.expiresAt ?? new Date(Date.now() + REFRESH_COOKIE_MAX_AGE_MS),
      deviceType: overrides.deviceType ?? "Desktop",
      browser: overrides.browser ?? "Chrome",
      os: overrides.os ?? "Windows",
      ipHash: overrides.ipHash ?? "a".repeat(64),
      location: overrides.location ?? "Mountain View, US",
      lastUsedAt: null,
    })
    .returning();

  return { token, tokenHash, row };
}

describe("POST /api/v1/auth/refresh", () => {
  const otherUserId = crypto.randomUUID();
  const email = `refresh_${Date.now()}@example.com`;
  const otherEmail = `refresh_other_${Date.now()}@example.com`;
  const password = "securePassword123";

  let familyId = "";
  let currentToken = "";
  let currentRowId = "";
  let previousToken = "";
  let previousRevokedAt: Date;

  beforeAll(async () => {
    await db.insert(users).values({
      id: otherUserId,
      name: "Other Refresh User",
      email: otherEmail,
    });

    const signupRes = await request(app)
      .post("/api/v1/auth/signup")
      .set("x-forwarded-for", "8.8.8.8")
      .set(
        "user-agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      )
      .send({
        name: "Refresh User",
        email,
        password,
      });

    expect(signupRes.status).toBe(201);
    const decoded = verifyJwt(signupRes.body.data.accessToken);
    const [created] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    expect(created).toBeDefined();
    expect(decoded.userId).toBe(created.id);

    familyId = decoded.sid!;
    const { token } = extractRefreshCookie(signupRes.headers["set-cookie"]);
    currentToken = token;

    const [row] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(currentToken)))
      .limit(1);
    expect(row).toBeDefined();
    currentRowId = row.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await db.delete(users).where(eq(users.email, email));
      await db.delete(users).where(eq(users.id, otherUserId));
    } finally {
      await pool.end();
    }
  });

  it("mounts distinct rate limiters on /signup, /login, and /refresh and leaves /logout on apiRateLimit only", () => {
    const stack = (
      authRoutes as unknown as {
        stack: Array<{
          route?: {
            path: string;
            methods: Record<string, boolean>;
            stack: Array<{ handle: unknown }>;
          };
        }>;
      }
    ).stack;

    const findPostHandles = (path: string) => {
      const layer = stack.find(
        (entry) => entry.route?.path === path && entry.route.methods.post
      );
      expect(layer).toBeDefined();
      return layer!.route!.stack.map((item) => item.handle);
    };

    const signupHandles = findPostHandles("/signup");
    const loginHandles = findPostHandles("/login");
    const refreshHandles = findPostHandles("/refresh");
    const logoutHandles = findPostHandles("/logout");

    expect(signupHandles).toContain(signupRateLimit);
    expect(signupHandles).not.toContain(loginRateLimit);
    expect(signupHandles).not.toContain(refreshRateLimit);

    expect(loginHandles).toContain(loginRateLimit);
    expect(loginHandles).not.toContain(signupRateLimit);
    expect(loginHandles).not.toContain(refreshRateLimit);

    expect(refreshHandles).toContain(refreshRateLimit);
    expect(refreshHandles).not.toContain(signupRateLimit);
    expect(refreshHandles).not.toContain(loginRateLimit);

    expect(logoutHandles).toHaveLength(1);
  });

  it("rejects missing or empty refresh cookie with 401 and zero Set-Cookie", async () => {
    const missingRes = await request(app).post("/api/v1/auth/refresh");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.success).toBe(false);
    expect(missingRes.headers["set-cookie"]).toBeUndefined();

    const emptyRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", "refreshToken=");
    expect(emptyRes.status).toBe(401);
    expect(emptyRes.body.success).toBe(false);
    expect(emptyRes.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects unknown refresh cookie with 401 and clears the cookie", async () => {
    const res = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", "refreshToken=non-existent-refresh-token");

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    assertClearedRefreshCookie(res.headers["set-cookie"]);
  });

  it("rotates refresh token within family_id, updates telemetry, and works on /me", async () => {
    const beforeRefresh = Date.now();
    const res = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${currentToken}`)
      .set("x-forwarded-for", "1.1.1.1")
      .set(
        "user-agent",
        "Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0"
      );
    const afterRefresh = Date.now();

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data)).toEqual(["accessToken"]);
    expect(typeof res.body.data.accessToken).toBe("string");

    const decoded = verifyJwt(res.body.data.accessToken);
    expect((decoded.exp as number) - (decoded.iat as number)).toBe(900);
    expect(decoded.sid).toBe(familyId);

    const meRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${res.body.data.accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.email).toBe(email);

    const { token: nextToken } = extractRefreshCookie(res.headers["set-cookie"]);
    expect(nextToken).not.toBe(currentToken);

    const [oldRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, currentRowId))
      .limit(1);
    const [newRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(nextToken)))
      .limit(1);

    expect(oldRow).toBeDefined();
    expect(newRow).toBeDefined();
    expect(oldRow.revokedAt).not.toBeNull();
    expect(oldRow.replacedBy).toBe(newRow.id);

    expect(newRow.familyId).toBe(familyId);
    expect(newRow.revokedAt).toBeNull();
    expect(newRow.replacedBy).toBeNull();
    expect(newRow.lastUsedAt).toBeNull();
    expect(newRow.browser).toBe("Firefox");
    expect(newRow.os).toBe("Linux");
    expect(newRow.ipHash).toMatch(/^[a-f0-9]{64}$/);
    expect(newRow.expiresAt.getTime()).toBeGreaterThanOrEqual(
      beforeRefresh + REFRESH_COOKIE_MAX_AGE_MS - 2000
    );
    expect(newRow.expiresAt.getTime()).toBeLessThanOrEqual(
      afterRefresh + REFRESH_COOKIE_MAX_AGE_MS + 2000
    );

    previousToken = currentToken;
    previousRevokedAt = oldRow.revokedAt!;
    currentToken = nextToken;
    currentRowId = newRow.id;
  });

  it("honors the 15s multi-tab grace window without resetting the cookie", async () => {
    const res = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${previousToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data)).toEqual(["accessToken"]);
    expect(res.headers["set-cookie"]).toBeUndefined();

    const decoded = verifyJwt(res.body.data.accessToken);
    expect(decoded.sid).toBe(familyId);

    const [prevRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(previousToken)))
      .limit(1);
    const [currRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, currentRowId))
      .limit(1);

    expect(prevRow.revokedAt?.getTime()).toBe(previousRevokedAt.getTime());
    expect(currRow.revokedAt).toBeNull();
  });

  it("falls back to parent row metadata when request telemetry fields resolve to null", async () => {
    const [parentRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, currentRowId))
      .limit(1);

    const result = await authService.refresh(currentToken, {
      isBot: false,
      deviceType: null,
      browser: null,
      os: null,
      country: null,
      city: null,
      ipHash: null,
      referrer: "Direct",
    });

    expect(result.refreshToken).toBeDefined();
    const [childRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(result.refreshToken!)))
      .limit(1);

    expect(childRow.deviceType).toBe(parentRow.deviceType);
    expect(childRow.browser).toBe(parentRow.browser);
    expect(childRow.os).toBe(parentRow.os);
    expect(childRow.ipHash).toBe(parentRow.ipHash);
    expect(childRow.location).toBe(parentRow.location);
    expect(childRow.lastUsedAt).toBeNull();

    currentToken = result.refreshToken!;
    currentRowId = childRow.id;
  });

  it("rejects grace hits when replacement fails any validation check", async () => {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    const recentRevokedAt = new Date(Date.now() - 1000);

    // a) Missing replacement id
    const famA = crypto.randomUUID();
    const { token: tokMissingRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famA,
      replacedBy: crypto.randomUUID(),
      revokedAt: recentRevokedAt,
    });
    const resA = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokMissingRepl}`);
    expect(resA.status).toBe(401);
    assertClearedRefreshCookie(resA.headers["set-cookie"]);

    // b1) Replacement belongs to a different family (same user)
    const famB1 = crypto.randomUUID();
    const famB2 = crypto.randomUUID();
    const { row: wrongFamRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famB2,
    });
    const { token: tokWrongFam } = await seedRefreshRow({
      userId: owner.id,
      familyId: famB1,
      replacedBy: wrongFamRepl.id,
      revokedAt: recentRevokedAt,
    });
    const resB1 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokWrongFam}`);
    expect(resB1.status).toBe(401);
    assertClearedRefreshCookie(resB1.headers["set-cookie"]);

    // b2) Replacement belongs to a different user (same family)
    const famB3 = crypto.randomUUID();
    const { row: wrongUserRepl } = await seedRefreshRow({
      userId: otherUserId,
      familyId: famB3,
    });
    const { token: tokWrongUser } = await seedRefreshRow({
      userId: owner.id,
      familyId: famB3,
      replacedBy: wrongUserRepl.id,
      revokedAt: recentRevokedAt,
    });
    const resB2 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokWrongUser}`);
    expect(resB2.status).toBe(401);
    assertClearedRefreshCookie(resB2.headers["set-cookie"]);

    // c) Replacement already revoked
    const famC = crypto.randomUUID();
    const { row: revokedRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famC,
      revokedAt: new Date(),
    });
    const { token: tokRevokedRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famC,
      replacedBy: revokedRepl.id,
      revokedAt: recentRevokedAt,
    });
    const resC = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokRevokedRepl}`);
    expect(resC.status).toBe(401);
    assertClearedRefreshCookie(resC.headers["set-cookie"]);

    // d) Replacement expired
    const famD = crypto.randomUUID();
    const { row: expiredRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famD,
      expiresAt: new Date(Date.now() - 1000),
    });
    const { token: tokExpiredRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famD,
      replacedBy: expiredRepl.id,
      revokedAt: recentRevokedAt,
    });
    const resD = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokExpiredRepl}`);
    expect(resD.status).toBe(401);
    assertClearedRefreshCookie(resD.headers["set-cookie"]);

    // e) User inactive
    const famE = crypto.randomUUID();
    const { row: activeRepl } = await seedRefreshRow({
      userId: owner.id,
      familyId: famE,
    });
    const { token: tokInactiveUser } = await seedRefreshRow({
      userId: owner.id,
      familyId: famE,
      replacedBy: activeRepl.id,
      revokedAt: recentRevokedAt,
    });
    await db
      .update(users)
      .set({ isActive: false })
      .where(eq(users.id, owner.id));
    try {
      const resE = await request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${tokInactiveUser}`);
      expect(resE.status).toBe(401);
      assertClearedRefreshCookie(resE.headers["set-cookie"]);
    } finally {
      await db
        .update(users)
        .set({ isActive: true })
        .where(eq(users.id, owner.id));
    }
  });

  it("handles concurrent rotation races atomically with one Set-Cookie and one grace hit", async () => {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    const raceFamilyId = crypto.randomUUID();
    const { token: raceToken, row: raceRow } = await seedRefreshRow({
      userId: owner.id,
      familyId: raceFamilyId,
    });

    const [res1, res2] = await Promise.all([
      request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${raceToken}`),
      request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${raceToken}`),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(verifyJwt(res1.body.data.accessToken).sid).toBe(raceFamilyId);
    expect(verifyJwt(res2.body.data.accessToken).sid).toBe(raceFamilyId);

    const setCookieCount = [res1, res2].filter(
      (r) => r.headers["set-cookie"] !== undefined
    ).length;
    expect(setCookieCount).toBe(1);

    const familyRows = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.familyId, raceFamilyId));
    expect(familyRows).toHaveLength(2);

    const parent = familyRows.find((r) => r.id === raceRow.id)!;
    const child = familyRows.find((r) => r.id !== raceRow.id)!;
    expect(parent.revokedAt).not.toBeNull();
    expect(parent.replacedBy).toBe(child.id);
    expect(child.revokedAt).toBeNull();
  });

  it("throws an invariant error (non-UnauthorizedError) if 0-row claim re-read is unrevoked and unexpired", async () => {
    const fakeRow = {
      id: crypto.randomUUID(),
      userId: otherUserId,
      tokenHash: "h".repeat(64),
      familyId: crypto.randomUUID(),
      replacedBy: null,
      deviceType: null,
      browser: null,
      os: null,
      ipHash: null,
      location: null,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      lastUsedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const fakeTx = {
      select: vi
        .fn()
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: async () => [fakeRow],
            }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: async () => [{ id: otherUserId, isActive: true }],
            }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: async () => [fakeRow],
            }),
          }),
        }),
      update: vi.fn().mockReturnValueOnce({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
    };

    vi.spyOn(db, "transaction").mockImplementationOnce((async (
      cb: (tx: typeof fakeTx) => Promise<unknown>
    ) => cb(fakeTx)) as unknown as typeof db.transaction);

    const promise = authService.refresh("some-token", {
      isBot: false,
      deviceType: null,
      browser: null,
      os: null,
      country: null,
      city: null,
      ipHash: null,
      referrer: "Direct",
    });

    await expect(promise).rejects.toThrow(/invariant/i);
    await expect(promise).rejects.not.toBeInstanceOf(UnauthorizedError);
  });

  it("revokes only unrevoked rows in the replayed family outside 15s grace or when replacedBy is null", async () => {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    const victimFamily = crypto.randomUUID();
    const untouchedFamily = crypto.randomUUID();
    const originalRevokedAt = new Date(Date.now() - 16_000);

    const { row: activeInVictim } = await seedRefreshRow({
      userId: owner.id,
      familyId: victimFamily,
    });
    const { token: staleReplayToken, row: oldInVictim } = await seedRefreshRow({
      userId: owner.id,
      familyId: victimFamily,
      replacedBy: activeInVictim.id,
      revokedAt: originalRevokedAt,
    });
    const { row: activeInOther } = await seedRefreshRow({
      userId: owner.id,
      familyId: untouchedFamily,
    });

    const replayRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${staleReplayToken}`);
    expect(replayRes.status).toBe(401);
    assertClearedRefreshCookie(replayRes.headers["set-cookie"]);

    const [updatedOld] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, oldInVictim.id))
      .limit(1);
    const [revokedActive] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, activeInVictim.id))
      .limit(1);
    const [stillActiveOther] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, activeInOther.id))
      .limit(1);

    expect(updatedOld.revokedAt?.getTime()).toBe(originalRevokedAt.getTime());
    expect(revokedActive.revokedAt).not.toBeNull();
    expect(stillActiveOther.revokedAt).toBeNull();

    // Revoked within 15s but replacedBy === null -> replay revocation
    const nullReplFamily = crypto.randomUUID();
    const { row: siblingRow } = await seedRefreshRow({
      userId: owner.id,
      familyId: nullReplFamily,
    });
    const { token: nullReplToken } = await seedRefreshRow({
      userId: owner.id,
      familyId: nullReplFamily,
      replacedBy: null,
      revokedAt: new Date(Date.now() - 1000),
    });

    const nullReplRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${nullReplToken}`);
    expect(nullReplRes.status).toBe(401);
    assertClearedRefreshCookie(nullReplRes.headers["set-cookie"]);

    const [revokedSibling] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, siblingRow.id))
      .limit(1);
    expect(revokedSibling.revokedAt).not.toBeNull();
  });

  it("rejects expired unrevoked tokens without revoking other rows in the family", async () => {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    const expFamily = crypto.randomUUID();
    const { row: activeSibling } = await seedRefreshRow({
      userId: owner.id,
      familyId: expFamily,
    });
    const { token: expiredToken } = await seedRefreshRow({
      userId: owner.id,
      familyId: expFamily,
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${expiredToken}`);
    expect(res.status).toBe(401);
    assertClearedRefreshCookie(res.headers["set-cookie"]);

    const [siblingAfter] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, activeSibling.id))
      .limit(1);
    expect(siblingAfter.revokedAt).toBeNull();
  });

  it("rejects inactive users and ignores sessionsInvalidatedAt on active refresh rows (Ruling 4A)", async () => {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    await db
      .update(users)
      .set({ isActive: false })
      .where(eq(users.id, owner.id));

    const inactiveRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${currentToken}`);
    expect(inactiveRes.status).toBe(401);
    expect(inactiveRes.body.message).toBe("Account is deactivated");
    assertClearedRefreshCookie(inactiveRes.headers["set-cookie"]);

    const [unchangedRow] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, currentRowId))
      .limit(1);
    expect(unchangedRow.revokedAt).toBeNull();

    // Reactivate and set sessionsInvalidatedAt strictly after token creation
    await db
      .update(users)
      .set({
        isActive: true,
        sessionsInvalidatedAt: new Date(Date.now() + 60_000),
      })
      .where(eq(users.id, owner.id));

    const activeRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${currentToken}`);
    expect(activeRes.status).toBe(200);
    expect(Object.keys(activeRes.body.data)).toEqual(["accessToken"]);
    const { token: rotatedToken } = extractRefreshCookie(
      activeRes.headers["set-cookie"]
    );
    expect(rotatedToken).not.toBe(currentToken);

    const [rotatedRow] = await db
      .select()
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.userId, owner.id),
          eq(refreshTokens.tokenHash, hashRefreshToken(rotatedToken))
        )
      )
      .limit(1);
    expect(rotatedRow).toBeDefined();
    currentToken = rotatedToken;
    currentRowId = rotatedRow.id;
  });

  it("does not clear the refresh cookie on unexpected 5xx database failures", async () => {
    vi.spyOn(db, "transaction").mockRejectedValueOnce(
      new Error("simulated db failure")
    );

    const res = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${currentToken}`);

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});
