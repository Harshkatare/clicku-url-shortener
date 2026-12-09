import crypto from "crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import app from "../src/app.js";
import { db, pool } from "../src/db/index.js";
import { urls } from "../src/db/schema/urls.js";
import { users } from "../src/db/schema/users.js";
import { hashPassword } from "../src/lib/hash-password.js";
import { generateAccessToken } from "../src/modules/auth/auth.tokens.js";

const VALID_PASSWORD = "NewSecurePassword123!";

async function createTestUser(options?: { password?: string | null; email?: string }) {
  const id = crypto.randomUUID();
  const email = options?.email ?? `nullpw_${crypto.randomUUID()}@example.com`;
  const passwordHash =
    options?.password != null ? await hashPassword(options.password) : null;

  await db.insert(users).values({
    id,
    name: "Null Password Test User",
    email,
    passwordHash,
  });

  const token = generateAccessToken(id);
  return { id, email, token };
}

async function cleanupUser(userId: string) {
  await db.delete(users).where(eq(users.id, userId));
}

describe("User Null-Password Guards (Set Password & Account Deletion)", () => {
  afterAll(async () => {
    await pool.end();
  });

  describe("POST /api/v1/users/me/change-password (passwordHash: null)", () => {
    it("rejects weak newPassword and mismatched confirmPassword with 400", async () => {
      const user = await createTestUser({ password: null });

      try {
        const weakRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            newPassword: "weakpassword123",
            confirmPassword: "weakpassword123",
          });

        expect(weakRes.status).toBe(400);
        expect(weakRes.body.success).toBe(false);

        const mismatchRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            newPassword: VALID_PASSWORD,
            confirmPassword: "DifferentPassword123!",
          });

        expect(mismatchRes.status).toBe(400);
        expect(mismatchRes.body.success).toBe(false);
        expect(mismatchRes.body.message).toBe("Passwords do not match");
      } finally {
        await cleanupUser(user.id);
      }
    });

    it("sets password without currentPassword (200), persists passwordHash, and allows login", async () => {
      const user = await createTestUser({ password: null });

      try {
        const setRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            newPassword: VALID_PASSWORD,
            confirmPassword: VALID_PASSWORD,
          });

        expect(setRes.status).toBe(200);
        expect(setRes.body).toEqual({
          success: true,
          data: { message: "Password set successfully" },
        });

        const dbUser = await db.query.users.findFirst({
          where: eq(users.id, user.id),
        });
        expect(dbUser?.passwordHash).toBeTruthy();

        const loginRes = await request(app).post("/api/v1/auth/login").send({
          email: user.email,
          password: VALID_PASSWORD,
        });

        expect(loginRes.status).toBe(200);
        expect(loginRes.body.success).toBe(true);
        expect(loginRes.body.data).toHaveProperty("accessToken");
      } finally {
        await cleanupUser(user.id);
      }
    });

    it("enforces currentPassword on subsequent change-password after password is set", async () => {
      const user = await createTestUser({ password: null });

      try {
        const setRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            newPassword: VALID_PASSWORD,
            confirmPassword: VALID_PASSWORD,
          });
        expect(setRes.status).toBe(200);

        const missingCurrentRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            newPassword: "AnotherPassword123!",
            confirmPassword: "AnotherPassword123!",
          });

        expect(missingCurrentRes.status).toBe(400);
        expect(missingCurrentRes.body.success).toBe(false);

        const wrongCurrentRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            currentPassword: "WrongCurrentPassword123!",
            newPassword: "AnotherPassword123!",
            confirmPassword: "AnotherPassword123!",
          });

        expect(wrongCurrentRes.status).toBe(401);
        expect(wrongCurrentRes.body).toEqual({
          success: false,
          message: "Incorrect current password",
        });
      } finally {
        await cleanupUser(user.id);
      }
    });
  });

  describe("POST /api/v1/users/me/change-password (non-null passwordHash regression)", () => {
    it("rejects missing currentPassword (400) and wrong currentPassword (401)", async () => {
      const user = await createTestUser({ password: VALID_PASSWORD });

      try {
        const missingRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            newPassword: "UpdatedPassword123!",
            confirmPassword: "UpdatedPassword123!",
          });

        expect(missingRes.status).toBe(400);
        expect(missingRes.body.success).toBe(false);

        const wrongRes = await request(app)
          .post("/api/v1/users/me/change-password")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            currentPassword: "WrongPassword123!",
            newPassword: "UpdatedPassword123!",
            confirmPassword: "UpdatedPassword123!",
          });

        expect(wrongRes.status).toBe(401);
        expect(wrongRes.body).toEqual({
          success: false,
          message: "Incorrect current password",
        });
      } finally {
        await cleanupUser(user.id);
      }
    });
  });

  describe("DELETE /api/v1/users/me (passwordHash: null)", () => {
    it("rejects missing/empty confirmEmail or password-only payload with 400", async () => {
      const user = await createTestUser({ password: null });

      try {
        const emptyBodyRes = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({});

        expect(emptyBodyRes.status).toBe(400);
        expect(emptyBodyRes.body.success).toBe(false);

        const blankEmailRes = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({ confirmEmail: "   " });

        expect(blankEmailRes.status).toBe(400);
        expect(blankEmailRes.body.success).toBe(false);

        const passwordOnlyRes = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({ password: VALID_PASSWORD });

        expect(passwordOnlyRes.status).toBe(400);
        expect(passwordOnlyRes.body.success).toBe(false);
      } finally {
        await cleanupUser(user.id);
      }
    });

    it("rejects wrong confirmEmail with 401 and preserves the user row in DB", async () => {
      const user = await createTestUser({ password: null });

      try {
        const res = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({ confirmEmail: `wrong_${user.email}` });

        expect(res.status).toBe(401);
        expect(res.body).toEqual({
          success: false,
          message: "Incorrect email confirmation",
        });

        const dbUser = await db.query.users.findFirst({
          where: eq(users.id, user.id),
        });
        expect(dbUser).toBeDefined();
        expect(dbUser?.id).toBe(user.id);
      } finally {
        await cleanupUser(user.id);
      }
    });

    it("accepts case/whitespace-insensitive confirmEmail (200) and cascades delete to URLs", async () => {
      const user = await createTestUser({ password: null });

      try {
        const createUrlRes = await request(app)
          .post("/api/v1/urls")
          .set("Authorization", `Bearer ${user.token}`)
          .send({ originalUrl: "https://example.com/null-pw-cascade-test" });
        expect(createUrlRes.status).toBe(201);

        const mixedCaseEmail = `  ${user.email
          .replace("nullpw_", "NullPw_")
          .replace("example.com", "Example.COM")}  `;

        const deleteRes = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({ confirmEmail: mixedCaseEmail });

        expect(deleteRes.status).toBe(200);
        expect(deleteRes.body).toEqual({
          success: true,
          data: { message: "Account deleted successfully" },
        });

        const dbUser = await db.query.users.findFirst({
          where: eq(users.id, user.id),
        });
        expect(dbUser).toBeUndefined();

        const userUrls = await db.query.urls.findMany({
          where: eq(urls.userId, user.id),
        });
        expect(userUrls).toHaveLength(0);
      } finally {
        await cleanupUser(user.id);
      }
    });
  });

  describe("DELETE /api/v1/users/me (non-null passwordHash regression)", () => {
    it("rejects confirmEmail-only payload without password with 400", async () => {
      const user = await createTestUser({ password: VALID_PASSWORD });

      try {
        const res = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({ confirmEmail: user.email });

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);

        const dbUser = await db.query.users.findFirst({
          where: eq(users.id, user.id),
        });
        expect(dbUser).toBeDefined();
      } finally {
        await cleanupUser(user.id);
      }
    });

    it("deletes account (200) when valid password is sent alongside non-email confirmEmail", async () => {
      const user = await createTestUser({ password: VALID_PASSWORD });

      try {
        const res = await request(app)
          .delete("/api/v1/users/me")
          .set("Authorization", `Bearer ${user.token}`)
          .send({
            password: VALID_PASSWORD,
            confirmEmail: "not-an-email",
          });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          success: true,
          data: { message: "Account deleted successfully" },
        });

        const dbUser = await db.query.users.findFirst({
          where: eq(users.id, user.id),
        });
        expect(dbUser).toBeUndefined();
      } finally {
        await cleanupUser(user.id);
      }
    });
  });
});
