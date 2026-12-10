import crypto from "crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { db, pool } from "../src/db/index.js";
import { refreshTokens } from "../src/db/schema/refresh-tokens.js";
import { users } from "../src/db/schema/users.js";
import { hashPassword } from "../src/lib/hash-password.js";
import { REFRESH_COOKIE_MAX_AGE_MS } from "../src/modules/auth/auth.cookies.js";
import {
  generateAccessToken,
  generateRefreshToken,
} from "../src/modules/auth/auth.tokens.js";

const INITIAL_PASSWORD = "InitialPassword123!";
const NEW_PASSWORD = "UpdatedPassword123!";

async function createTestUser(options?: { password?: string | null }) {
  const id = crypto.randomUUID();
  const email = `b18_${crypto.randomUUID()}@example.com`;
  const passwordHash =
    options && "password" in options
      ? options.password !== null && options.password !== undefined
        ? await hashPassword(options.password)
        : null
      : await hashPassword(INITIAL_PASSWORD);

  await db.insert(users).values({
    id,
    name: "B1.8 Test User",
    email,
    passwordHash,
  });

  return { id, email };
}

async function seedRefreshSession(overrides: {
  userId: string;
  familyId?: string;
  revokedAt?: Date | null;
}) {
  const familyId = overrides.familyId ?? crypto.randomUUID();
  const { token, tokenHash } = generateRefreshToken();
  const [row] = await db
    .insert(refreshTokens)
    .values({
      id: crypto.randomUUID(),
      userId: overrides.userId,
      tokenHash,
      familyId,
      revokedAt: overrides.revokedAt ?? null,
      expiresAt: new Date(Date.now() + REFRESH_COOKIE_MAX_AGE_MS),
      lastUsedAt: null,
    })
    .returning();

  return { familyId, token, row };
}

async function cleanupUsers(...userIds: string[]) {
  for (const id of userIds) {
    await db.delete(users).where(eq(users.id, id));
  }
}

describe("POST /api/v1/users/me/change-password session revocation (B1.8)", () => {
  afterAll(async () => {
    await pool.end();
  });

  it("revokes other families, preserves caller family, sets floored sessionsInvalidatedAt, and keeps Ruling 4A refresh alive", async () => {
    const user = await createTestUser();
    const controlUser = await createTestUser();

    try {
      const callerSession = await seedRefreshSession({ userId: user.id });
      const otherSession = await seedRefreshSession({ userId: user.id });
      const priorRevokedAt = new Date("2026-01-01T00:00:00.000Z");
      const alreadyRevoked = await seedRefreshSession({
        userId: user.id,
        familyId: otherSession.familyId,
        revokedAt: priorRevokedAt,
      });
      const controlSession = await seedRefreshSession({ userId: controlUser.id });

      const callerToken = generateAccessToken(user.id, callerSession.familyId);
      const olderIat = Math.floor(Date.now() / 1000) - 5;
      const staleJwt = jwt.sign(
        { userId: user.id, sid: callerSession.familyId, iat: olderIat },
        env.JWT_SECRET,
        { expiresIn: "15m" }
      );

      const res = await request(app)
        .post("/api/v1/users/me/change-password")
        .set("Authorization", `Bearer ${callerToken}`)
        .send({
          currentPassword: INITIAL_PASSWORD,
          newPassword: NEW_PASSWORD,
          confirmPassword: NEW_PASSWORD,
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: { message: "Password updated successfully" },
      });

      const updatedUser = await db.query.users.findFirst({
        where: eq(users.id, user.id),
      });
      expect(updatedUser?.sessionsInvalidatedAt).not.toBeNull();
      expect(updatedUser!.sessionsInvalidatedAt!.getTime() % 1000).toBe(0);

      const [callerRow] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, callerSession.row.id))
        .limit(1);
      expect(callerRow.revokedAt).toBeNull();

      const [otherRow] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, otherSession.row.id))
        .limit(1);
      expect(otherRow.revokedAt).not.toBeNull();

      const [alreadyRevokedRow] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, alreadyRevoked.row.id))
        .limit(1);
      expect(alreadyRevokedRow.revokedAt?.toISOString()).toBe(
        priorRevokedAt.toISOString()
      );

      const [controlRow] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, controlSession.row.id))
        .limit(1);
      expect(controlRow.revokedAt).toBeNull();

      const staleMeRes = await request(app)
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${staleJwt}`);
      expect(staleMeRes.status).toBe(401);
      expect(staleMeRes.body.message).toBe("Session has been revoked");

      const refreshRes = await request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${callerSession.token}`);
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.body.data).toHaveProperty("accessToken");

      const freshMeRes = await request(app)
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${refreshRes.body.data.accessToken}`);
      expect(freshMeRes.status).toBe(200);

      const otherRefreshRes = await request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${otherSession.token}`);
      expect(otherRefreshRes.status).toBe(401);
    } finally {
      await cleanupUsers(user.id, controlUser.id);
    }
  });

  it("revokes all unrevoked families and sets sessionsInvalidatedAt for legacy !sid callers", async () => {
    const user = await createTestUser();

    try {
      const sessionA = await seedRefreshSession({ userId: user.id });
      const sessionB = await seedRefreshSession({ userId: user.id });
      const legacyToken = generateAccessToken(user.id);

      const res = await request(app)
        .post("/api/v1/users/me/change-password")
        .set("Authorization", `Bearer ${legacyToken}`)
        .send({
          currentPassword: INITIAL_PASSWORD,
          newPassword: NEW_PASSWORD,
          confirmPassword: NEW_PASSWORD,
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: { message: "Password updated successfully" },
      });

      const updatedUser = await db.query.users.findFirst({
        where: eq(users.id, user.id),
      });
      expect(updatedUser?.sessionsInvalidatedAt).not.toBeNull();

      const userTokens = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.userId, user.id));
      expect(userTokens).toHaveLength(2);
      expect(userTokens.every((row) => row.revokedAt !== null)).toBe(true);
      expect(
        userTokens.map((row) => row.id).sort()
      ).toEqual([sessionA.row.id, sessionB.row.id].sort());
    } finally {
      await cleanupUsers(user.id);
    }
  });

  it("treats non-UUID sid as absent (revokes all without 500)", async () => {
    const user = await createTestUser();

    try {
      await seedRefreshSession({ userId: user.id });
      await seedRefreshSession({ userId: user.id });
      const malformedSidToken = jwt.sign(
        { userId: user.id, sid: "not-a-valid-uuid" },
        env.JWT_SECRET,
        { expiresIn: "15m" }
      );

      const res = await request(app)
        .post("/api/v1/users/me/change-password")
        .set("Authorization", `Bearer ${malformedSidToken}`)
        .send({
          currentPassword: INITIAL_PASSWORD,
          newPassword: NEW_PASSWORD,
          confirmPassword: NEW_PASSWORD,
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: { message: "Password updated successfully" },
      });

      const updatedUser = await db.query.users.findFirst({
        where: eq(users.id, user.id),
      });
      expect(updatedUser?.sessionsInvalidatedAt).not.toBeNull();

      const userTokens = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.userId, user.id));
      expect(userTokens).toHaveLength(2);
      expect(userTokens.every((row) => row.revokedAt !== null)).toBe(true);
    } finally {
      await cleanupUsers(user.id);
    }
  });

  it("leaves sessionsInvalidatedAt null and refresh tokens active on null-password set-password and on failed password change", async () => {
    const nullPwUser = await createTestUser({ password: null });
    const pwUser = await createTestUser();

    try {
      const nullPwSession = await seedRefreshSession({ userId: nullPwUser.id });
      const nullPwToken = generateAccessToken(nullPwUser.id, nullPwSession.familyId);

      const setRes = await request(app)
        .post("/api/v1/users/me/change-password")
        .set("Authorization", `Bearer ${nullPwToken}`)
        .send({
          newPassword: NEW_PASSWORD,
          confirmPassword: NEW_PASSWORD,
        });

      expect(setRes.status).toBe(200);
      expect(setRes.body).toEqual({
        success: true,
        data: { message: "Password set successfully" },
      });

      const updatedNullPwUser = await db.query.users.findFirst({
        where: eq(users.id, nullPwUser.id),
      });
      expect(updatedNullPwUser?.sessionsInvalidatedAt).toBeNull();

      const [nullPwRow] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, nullPwSession.row.id))
        .limit(1);
      expect(nullPwRow.revokedAt).toBeNull();

      const pwSession = await seedRefreshSession({ userId: pwUser.id });
      const pwToken = generateAccessToken(pwUser.id, pwSession.familyId);

      const badRes = await request(app)
        .post("/api/v1/users/me/change-password")
        .set("Authorization", `Bearer ${pwToken}`)
        .send({
          currentPassword: "WrongPassword123!",
          newPassword: NEW_PASSWORD,
          confirmPassword: NEW_PASSWORD,
        });

      expect(badRes.status).toBe(401);

      const unchangedPwUser = await db.query.users.findFirst({
        where: eq(users.id, pwUser.id),
      });
      expect(unchangedPwUser?.sessionsInvalidatedAt).toBeNull();

      const [pwRow] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, pwSession.row.id))
        .limit(1);
      expect(pwRow.revokedAt).toBeNull();
    } finally {
      await cleanupUsers(nullPwUser.id, pwUser.id);
    }
  });
});
