import crypto from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const verifyPasswordHook = vi.hoisted(() => ({
  calls: 0,
  fn: null as
    | ((
        password: string,
        storedHash: string,
        actual: (password: string, storedHash: string) => Promise<boolean>
      ) => Promise<boolean>)
    | null,
}));

vi.mock("../src/lib/verify-password.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/verify-password.js")>();
  return {
    verifyPassword: async (password: string, storedHash: string) => {
      verifyPasswordHook.calls += 1;
      if (verifyPasswordHook.fn) {
        return verifyPasswordHook.fn(password, storedHash, actual.verifyPassword);
      }
      return actual.verifyPassword(password, storedHash);
    },
  };
});

import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { db, pool } from "../src/db/index.js";
import { refreshTokens } from "../src/db/schema/refresh-tokens.js";
import { users } from "../src/db/schema/users.js";
import { hashPassword } from "../src/lib/hash-password.js";
import { apiRateLimit } from "../src/lib/rate-limit/api-rate-limit.js";
import { loginRateLimit } from "../src/lib/rate-limit/auth-rate-limit.js";

const originalNodeEnv = env.NODE_ENV;
const createdUserIds: string[] = [];
const rateLimitKeysToReset: string[] = [];
const VALID_PASSWORD = "securePassword123";
const WRONG_PASSWORD = "wrongPassword999";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function seedUser(overrides?: {
  isActive?: boolean;
  passwordHash?: string | null;
  failedLoginAttempts?: number;
  lockedUntil?: Date | null;
}) {
  const id = crypto.randomUUID();
  const email = `lockout_${id}@example.com`;
  const passwordHash =
    overrides?.passwordHash === undefined
      ? await hashPassword(VALID_PASSWORD)
      : overrides.passwordHash;

  const [row] = await db
    .insert(users)
    .values({
      id,
      name: "Lockout Test User",
      email,
      passwordHash,
      isActive: overrides?.isActive ?? true,
      failedLoginAttempts: overrides?.failedLoginAttempts ?? 0,
      lockedUntil: overrides?.lockedUntil ?? null,
    })
    .returning();

  createdUserIds.push(id);
  return row;
}

async function getUserLockState(userId: string) {
  const [row] = await db
    .select({
      failedLoginAttempts: users.failedLoginAttempts,
      lockedUntil: users.lockedUntil,
      updatedAt: users.updatedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row;
}

async function countRefreshTokens(userId: string): Promise<number> {
  const rows = await db
    .select({ id: refreshTokens.id })
    .from(refreshTokens)
    .where(eq(refreshTokens.userId, userId));
  return rows.length;
}

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
  verifyPasswordHook.calls = 0;
  verifyPasswordHook.fn = null;
  while (rateLimitKeysToReset.length > 0) {
    const key = rateLimitKeysToReset.pop()!;
    loginRateLimit.resetKey(key);
    apiRateLimit.resetKey(key);
  }
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));

      const remainingUsers = await db
        .select({ id: users.id })
        .from(users)
        .where(inArray(users.id, createdUserIds));
      const remainingTokens = await db
        .select({ id: refreshTokens.id })
        .from(refreshTokens)
        .where(inArray(refreshTokens.userId, createdUserIds));

      expect(remainingUsers).toHaveLength(0);
      expect(remainingTokens).toHaveLength(0);
    }
  } finally {
    await pool.end();
  }
});

describe("B1.9 account lockout on POST /api/v1/auth/login", () => {
  it("increments failures 1..4, locks on 5th for 15m, skips verifyPassword while locked, and keeps updated_at unchanged", async () => {
    const user = await seedUser();
    const initialUpdatedAt = user.updatedAt.getTime();

    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: user.email, password: WRONG_PASSWORD });

      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        success: false,
        message: "Invalid credentials",
      });
      expect(res.headers["set-cookie"]).toBeUndefined();

      const state = await getUserLockState(user.id);
      expect(state.failedLoginAttempts).toBe(attempt);
      expect(state.lockedUntil).toBeNull();
      expect(state.updatedAt.getTime()).toBe(initialUpdatedAt);
    }

    const beforeLock = Date.now();
    const fifthRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: user.email, password: WRONG_PASSWORD });
    const afterLock = Date.now();

    expect(fifthRes.status).toBe(401);
    expect(fifthRes.body).toEqual({
      success: false,
      message: "Invalid credentials",
    });
    expect(fifthRes.headers["set-cookie"]).toBeUndefined();
    expect(await countRefreshTokens(user.id)).toBe(0);

    const lockedState = await getUserLockState(user.id);
    expect(lockedState.failedLoginAttempts).toBe(5);
    expect(lockedState.lockedUntil).not.toBeNull();
    expect(lockedState.updatedAt.getTime()).toBe(initialUpdatedAt);
    const lockedUntilMs = lockedState.lockedUntil!.getTime();
    expect(lockedUntilMs).toBeGreaterThanOrEqual(
      beforeLock + 15 * 60 * 1000 - 5000
    );
    expect(lockedUntilMs).toBeLessThanOrEqual(
      afterLock + 15 * 60 * 1000 + 5000
    );

    verifyPasswordHook.calls = 0;

    const blockedValidRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: user.email, password: VALID_PASSWORD });
    expect(blockedValidRes.status).toBe(401);
    expect(blockedValidRes.body).toEqual({
      success: false,
      message: "Invalid credentials",
    });
    expect(blockedValidRes.headers["set-cookie"]).toBeUndefined();
    expect(verifyPasswordHook.calls).toBe(0);
    expect(await countRefreshTokens(user.id)).toBe(0);

    const stateAfterBlocked = await getUserLockState(user.id);
    expect(stateAfterBlocked.failedLoginAttempts).toBe(5);
    expect(stateAfterBlocked.lockedUntil!.getTime()).toBe(lockedUntilMs);
    expect(stateAfterBlocked.updatedAt.getTime()).toBe(initialUpdatedAt);
  });

  it("resets failedLoginAttempts and lockedUntil on valid login after partial failures", async () => {
    const user = await seedUser();
    const initialUpdatedAt = user.updatedAt.getTime();

    for (let i = 0; i < 3; i++) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: user.email, password: WRONG_PASSWORD });
      expect(res.status).toBe(401);
    }
    expect((await getUserLockState(user.id)).failedLoginAttempts).toBe(3);

    const successRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: user.email, password: VALID_PASSWORD });
    expect(successRes.status).toBe(200);
    expect(successRes.headers["set-cookie"]).toBeDefined();
    expect(await countRefreshTokens(user.id)).toBe(1);

    const resetState = await getUserLockState(user.id);
    expect(resetState.failedLoginAttempts).toBe(0);
    expect(resetState.lockedUntil).toBeNull();
    expect(resetState.updatedAt.getTime()).toBe(initialUpdatedAt);

    const nextFail = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: user.email, password: WRONG_PASSWORD });
    expect(nextFail.status).toBe(401);
    const afterNextFail = await getUserLockState(user.id);
    expect(afterNextFail.failedLoginAttempts).toBe(1);
    expect(afterNextFail.lockedUntil).toBeNull();
  });

  it("starts a fresh attempt window after lock expiry on wrong password and succeeds on valid password", async () => {
    const userWrongAfterExpiry = await seedUser({ failedLoginAttempts: 5 });
    await db
      .update(users)
      .set({ lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(users.id, userWrongAfterExpiry.id));

    const wrongRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: userWrongAfterExpiry.email, password: WRONG_PASSWORD });
    expect(wrongRes.status).toBe(401);

    const afterWrongState = await getUserLockState(userWrongAfterExpiry.id);
    expect(afterWrongState.failedLoginAttempts).toBe(1);
    expect(afterWrongState.lockedUntil).toBeNull();

    const userValidAfterExpiry = await seedUser({ failedLoginAttempts: 5 });
    await db
      .update(users)
      .set({ lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(users.id, userValidAfterExpiry.id));

    const validRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: userValidAfterExpiry.email, password: VALID_PASSWORD });
    expect(validRes.status).toBe(200);
    expect(validRes.headers["set-cookie"]).toBeDefined();
    expect(await countRefreshTokens(userValidAfterExpiry.id)).toBe(1);

    const afterValidState = await getUserLockState(userValidAfterExpiry.id);
    expect(afterValidState.failedLoginAttempts).toBe(0);
    expect(afterValidState.lockedUntil).toBeNull();
  });

  it("does not mutate lockout state or call verifyPassword for null-password, inactive, or unknown users", async () => {
    const nullPwUser = await seedUser({ passwordHash: null });
    const inactiveUser = await seedUser({ isActive: false });
    verifyPasswordHook.calls = 0;

    for (let i = 0; i < 5; i++) {
      const nullRes = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: nullPwUser.email, password: WRONG_PASSWORD });
      expect(nullRes.status).toBe(401);
      expect(nullRes.body).toEqual({
        success: false,
        message: "Invalid credentials",
      });

      const inactiveRes = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: inactiveUser.email, password: WRONG_PASSWORD });
      expect(inactiveRes.status).toBe(401);
      expect(inactiveRes.body).toEqual({
        success: false,
        message: "Invalid credentials",
      });
    }

    const unknownRes = await request(app)
      .post("/api/v1/auth/login")
      .send({
        email: `unknown_${crypto.randomUUID()}@example.com`,
        password: WRONG_PASSWORD,
      });
    expect(unknownRes.status).toBe(401);
    expect(unknownRes.body).toEqual({
      success: false,
      message: "Invalid credentials",
    });

    expect(verifyPasswordHook.calls).toBe(0);

    const nullState = await getUserLockState(nullPwUser.id);
    expect(nullState.failedLoginAttempts).toBe(0);
    expect(nullState.lockedUntil).toBeNull();

    const inactiveState = await getUserLockState(inactiveUser.id);
    expect(inactiveState.failedLoginAttempts).toBe(0);
    expect(inactiveState.lockedUntil).toBeNull();
  });

  it("caps 7 concurrent wrong passwords at exactly 5 and sets lockedUntil", async () => {
    const user = await seedUser();

    const responses = await Promise.all(
      Array.from({ length: 7 }, () =>
        request(app)
          .post("/api/v1/auth/login")
          .send({ email: user.email, password: WRONG_PASSWORD })
      )
    );

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers["set-cookie"]).toBeUndefined();
    }

    const state = await getUserLockState(user.id);
    expect(state.failedLoginAttempts).toBe(5);
    expect(state.lockedUntil).not.toBeNull();
    expect(await countRefreshTokens(user.id)).toBe(0);
  });

  it("counts 2 concurrent wrong passwords after lock expiry cleanly to 2 without re-locking", async () => {
    const user = await seedUser({ failedLoginAttempts: 5 });
    await db
      .update(users)
      .set({ lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(users.id, user.id));

    const [r1, r2] = await Promise.all([
      request(app)
        .post("/api/v1/auth/login")
        .send({ email: user.email, password: WRONG_PASSWORD }),
      request(app)
        .post("/api/v1/auth/login")
        .send({ email: user.email, password: WRONG_PASSWORD }),
    ]);

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);

    const state = await getUserLockState(user.id);
    expect(state.failedLoginAttempts).toBe(2);
    expect(state.lockedUntil).toBeNull();
  });

  it("rejects an in-flight valid login if a racing 5th wrong password locks the account first", async () => {
    const user = await seedUser({ failedLoginAttempts: 4 });
    const validEntered = createDeferred<void>();
    const releaseValid = createDeferred<boolean>();

    verifyPasswordHook.fn = async (password, storedHash, actual) => {
      if (password === VALID_PASSWORD) {
        validEntered.resolve();
        return releaseValid.promise;
      }
      return actual(password, storedHash);
    };

    const validPromise = request(app)
      .post("/api/v1/auth/login")
      .send({ email: user.email, password: VALID_PASSWORD })
      .then((res) => res);

    await validEntered.promise;

    const wrongRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: user.email, password: WRONG_PASSWORD });
    expect(wrongRes.status).toBe(401);

    const lockedState = await getUserLockState(user.id);
    expect(lockedState.failedLoginAttempts).toBe(5);
    expect(lockedState.lockedUntil).not.toBeNull();

    releaseValid.resolve(true);
    const validRes = await validPromise;

    expect(validRes.status).toBe(401);
    expect(validRes.body).toEqual({
      success: false,
      message: "Invalid credentials",
    });
    expect(validRes.headers["set-cookie"]).toBeUndefined();
    expect(await countRefreshTokens(user.id)).toBe(0);

    const finalState = await getUserLockState(user.id);
    expect(finalState.failedLoginAttempts).toBe(5);
    expect(finalState.lockedUntil!.getTime()).toBe(
      lockedState.lockedUntil!.getTime()
    );
  });

  it("interacts with loginRateLimit (10 / 15m) without extending lockedUntil", async () => {
    env.NODE_ENV = "production";
    const ip = "198.51.100.130";
    rateLimitKeysToReset.push(ip);
    const user = await seedUser();
    let lockedUntilAfterFive: number | null = null;

    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", ip)
        .send({ email: user.email, password: WRONG_PASSWORD });

      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        success: false,
        message: "Invalid credentials",
      });
      expect(res.headers["ratelimit-limit"]).toBe("10");
      expect(res.headers["ratelimit-remaining"]).toBe(String(9 - i));

      if (i === 4) {
        const state = await getUserLockState(user.id);
        expect(state.failedLoginAttempts).toBe(5);
        expect(state.lockedUntil).not.toBeNull();
        lockedUntilAfterFive = state.lockedUntil!.getTime();
      }
    }

    const stateAfterTen = await getUserLockState(user.id);
    expect(stateAfterTen.failedLoginAttempts).toBe(5);
    expect(stateAfterTen.lockedUntil!.getTime()).toBe(lockedUntilAfterFive);

    const blockedByLimiter = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", ip)
      .send({ email: user.email, password: WRONG_PASSWORD });
    expect(blockedByLimiter.status).toBe(429);
    expect(blockedByLimiter.body).toEqual({
      success: false,
      message: "Too many login attempts. Please try again later.",
    });
  });
});
