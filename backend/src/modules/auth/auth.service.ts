import crypto from "crypto";

import { db } from "../../db/index.js";
import { users } from "../../db/schema/users.js";
import { refreshTokens } from "../../db/schema/refresh-tokens.js";

import { and, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import { hashPassword } from "../../lib/hash-password.js";
import { verifyPassword } from "../../lib/verify-password.js";

import { generateToken } from "../../lib/generate-token.js";
import {
  REFRESH_GRACE_WINDOW_MS,
  generateAccessToken,
  generateRefreshToken,
  hashRefreshToken,
} from "./auth.tokens.js";
import { REFRESH_COOKIE_MAX_AGE_MS } from "./auth.cookies.js";
import type { RefreshToken } from "../../db/schema/refresh-tokens.js";
import type { TelemetryPayload } from "../../lib/telemetry/parse-telemetry.js";
import {
  ConflictError,
  UnauthorizedError,
  NotFoundError,
} from "../../lib/errors";

import type { SignupInput, LoginInput } from "./auth.schema.js";

export interface RefreshResult {
  accessToken: string;
  refreshToken?: string;
}

type RefreshTxOutcome =
  | { ok: true; accessToken: string; refreshToken?: string }
  | { ok: false; message: string };

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbExecutor = typeof db | DbTransaction;

interface RefreshMetadataFallback {
  deviceType: string | null;
  browser: string | null;
  os: string | null;
  ipHash: string | null;
  location: string | null;
}

interface BuildRefreshRowInput {
  id?: string;
  userId: string;
  tokenHash: string;
  familyId: string;
  telemetry: TelemetryPayload;
  expiresAt: Date;
  fallback?: RefreshMetadataFallback;
}

function truncate(
  value: string | null | undefined,
  maxLength: number
): string | null {
  return !value ? null : value.slice(0, maxLength);
}

function formatLocation(telemetry: TelemetryPayload): string | null {
  return truncate(
    [telemetry.city, telemetry.country].filter(Boolean).join(", ") || null,
    100
  );
}

function buildRefreshRow(input: BuildRefreshRowInput) {
  const { id, userId, tokenHash, familyId, telemetry, expiresAt, fallback } =
    input;
  const location = formatLocation(telemetry);

  return {
    ...(id ? { id } : {}),
    userId,
    tokenHash,
    familyId,
    deviceType:
      truncate(telemetry.deviceType, 20) ?? fallback?.deviceType ?? null,
    browser: truncate(telemetry.browser, 50) ?? fallback?.browser ?? null,
    os: truncate(telemetry.os, 50) ?? fallback?.os ?? null,
    ipHash: truncate(telemetry.ipHash, 64) ?? fallback?.ipHash ?? null,
    location: location ?? fallback?.location ?? null,
    expiresAt,
    lastUsedAt: null,
  };
}

function prepareSession(userId: string, telemetry: TelemetryPayload) {
  const familyId = crypto.randomUUID();
  const { token: refreshToken, tokenHash } = generateRefreshToken();
  const token = generateToken(userId);
  const accessToken = generateAccessToken(userId, familyId);
  const expiresAt = new Date(Date.now() + REFRESH_COOKIE_MAX_AGE_MS);

  return {
    token,
    accessToken,
    refreshToken,
    refreshRow: buildRefreshRow({
      userId,
      tokenHash,
      familyId,
      telemetry,
      expiresAt,
    }),
  };
}

export async function signup(
  data: SignupInput,
  telemetry: TelemetryPayload
) {
  const existingUser = await db.query.users.findFirst({
    where: eq(users.email, data.email),
  });

  if (existingUser) {
    throw new ConflictError(
      "User already exists"
    );
  }

  const hashedPassword = await hashPassword(
    data.password
  );

  const userId = crypto.randomUUID();
  const session = prepareSession(userId, telemetry);

  await db.transaction(async (tx) => {
    await tx.insert(users).values({
      id: userId,
      name: data.name,
      email: data.email,
      passwordHash: hashedPassword,
    });

    await tx.insert(refreshTokens).values(session.refreshRow);
  });

  return {
    token: session.token,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
  };
}

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MINUTES = 15;

export async function login(
  data: LoginInput,
  telemetry: TelemetryPayload
) {
  const [existingUser] = await db
    .select({
      id: users.id,
      isActive: users.isActive,
      passwordHash: users.passwordHash,
      isLocked: sql<boolean>`coalesce(${users.lockedUntil} > now(), false)`,
    })
    .from(users)
    .where(eq(users.email, data.email))
    .limit(1);

  if (!existingUser) {
    throw new UnauthorizedError(
      "Invalid credentials"
    );
  }

  if (!existingUser.isActive) {
    throw new UnauthorizedError(
      "Invalid credentials"
    );
  }

  if (!existingUser.passwordHash) {
    throw new UnauthorizedError("Invalid credentials");
  }

  if (existingUser.isLocked) {
    throw new UnauthorizedError("Invalid credentials");
  }

  const isPasswordValid =
    await verifyPassword(
      data.password,
      existingUser.passwordHash
    );

  if (!isPasswordValid) {
    await db
      .update(users)
      .set({
        failedLoginAttempts: sql`CASE
          WHEN ${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} <= now() THEN 1
          ELSE ${users.failedLoginAttempts} + 1
        END`,
        lockedUntil: sql`CASE
          WHEN ${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} <= now() THEN NULL
          WHEN ${users.failedLoginAttempts} + 1 >= ${MAX_FAILED_LOGIN_ATTEMPTS}
            THEN now() + (${LOCKOUT_DURATION_MINUTES} * interval '1 minute')
          ELSE NULL
        END`,
      })
      .where(
        and(
          eq(users.id, existingUser.id),
          eq(users.isActive, true),
          isNotNull(users.passwordHash),
          or(isNull(users.lockedUntil), lte(users.lockedUntil, sql`now()`))
        )
      );

    throw new UnauthorizedError(
      "Invalid credentials"
    );
  }

  const session = prepareSession(existingUser.id, telemetry);

  const loginAccepted = await db.transaction(async (tx) => {
    const [updatedUser] = await tx
      .update(users)
      .set({
        failedLoginAttempts: 0,
        lockedUntil: null,
      })
      .where(
        and(
          eq(users.id, existingUser.id),
          eq(users.isActive, true),
          isNotNull(users.passwordHash),
          or(isNull(users.lockedUntil), lte(users.lockedUntil, sql`now()`))
        )
      )
      .returning({ id: users.id });

    if (!updatedUser) {
      return false;
    }

    await tx.insert(refreshTokens).values(session.refreshRow);
    return true;
  });

  if (!loginAccepted) {
    throw new UnauthorizedError("Invalid credentials");
  }

  return {
    token: session.token,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
  };
}

export async function getCurrentUser(
  userId: string
) {
  const user =
    await db.query.users.findFirst({
      where: eq(users.id, userId),
    });

  if (!user) {
    throw new NotFoundError(
      "User not found"
    );
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
  };
}

async function findActiveUser(tx: DbTransaction, userId: string) {
  const [user] = await tx
    .select({ id: users.id, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return user ?? null;
}

async function revokeFamily(
  executor: DbExecutor,
  familyId: string,
  now: Date
): Promise<void> {
  await executor
    .update(refreshTokens)
    .set({
      revokedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(refreshTokens.familyId, familyId),
        isNull(refreshTokens.revokedAt)
      )
    );
}

async function handleRevokedRefreshToken(
  tx: DbTransaction,
  row: RefreshToken & { revokedAt: Date },
  now: Date
): Promise<RefreshTxOutcome> {
  const elapsedMs = now.getTime() - row.revokedAt.getTime();

  if (elapsedMs <= REFRESH_GRACE_WINDOW_MS && row.replacedBy !== null) {
    const [replacement] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, row.replacedBy))
      .limit(1);

    if (
      !replacement ||
      replacement.userId !== row.userId ||
      replacement.familyId !== row.familyId ||
      replacement.revokedAt !== null ||
      replacement.expiresAt.getTime() <= now.getTime()
    ) {
      return { ok: false, message: "Invalid refresh token" };
    }

    const user = await findActiveUser(tx, replacement.userId);
    if (!user || !user.isActive) {
      return {
        ok: false,
        message: !user ? "Invalid refresh token" : "Account is deactivated",
      };
    }

    return {
      ok: true,
      accessToken: generateAccessToken(replacement.userId, replacement.familyId),
    };
  }

  await revokeFamily(tx, row.familyId, now);
  return {
    ok: false,
    message: "Session compromised. Please re-authenticate.",
  };
}

export async function refresh(
  rawRefreshToken: string,
  telemetry: TelemetryPayload
): Promise<RefreshResult> {
  const now = new Date();
  const tokenHash = hashRefreshToken(rawRefreshToken);
  const nextTokenId = crypto.randomUUID();
  const { token: nextRefreshToken, tokenHash: nextTokenHash } =
    generateRefreshToken();
  const nextExpiresAt = new Date(now.getTime() + REFRESH_COOKIE_MAX_AGE_MS);

  const outcome = await db.transaction(async (tx): Promise<RefreshTxOutcome> => {
    const [tokenRecord] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);

    if (!tokenRecord) {
      return { ok: false, message: "Invalid refresh token" };
    }

    if (tokenRecord.revokedAt !== null) {
      return handleRevokedRefreshToken(
        tx,
        { ...tokenRecord, revokedAt: tokenRecord.revokedAt },
        now
      );
    }

    if (tokenRecord.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, message: "Refresh token expired" };
    }

    const user = await findActiveUser(tx, tokenRecord.userId);
    if (!user || !user.isActive) {
      return {
        ok: false,
        message: !user ? "Invalid refresh token" : "Account is deactivated",
      };
    }

    const [claimed] = await tx
      .update(refreshTokens)
      .set({
        revokedAt: now,
        replacedBy: nextTokenId,
        updatedAt: now,
      })
      .where(
        and(
          eq(refreshTokens.id, tokenRecord.id),
          isNull(refreshTokens.revokedAt),
          gt(refreshTokens.expiresAt, now)
        )
      )
      .returning();

    if (!claimed) {
      const [latest] = await tx
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, tokenRecord.id))
        .limit(1);

      if (!latest) {
        return { ok: false, message: "Invalid refresh token" };
      }

      if (latest.revokedAt === null) {
        if (latest.expiresAt.getTime() <= now.getTime()) {
          return { ok: false, message: "Refresh token expired" };
        }
        throw new Error(
          "Refresh token rotation invariant violation: row remained unrevoked and unexpired after 0-row claim"
        );
      }

      return handleRevokedRefreshToken(
        tx,
        { ...latest, revokedAt: latest.revokedAt },
        now
      );
    }

    await tx.insert(refreshTokens).values(
      buildRefreshRow({
        id: nextTokenId,
        userId: user.id,
        tokenHash: nextTokenHash,
        familyId: claimed.familyId,
        telemetry,
        expiresAt: nextExpiresAt,
        fallback: claimed,
      })
    );

    return {
      ok: true,
      accessToken: generateAccessToken(user.id, claimed.familyId),
      refreshToken: nextRefreshToken,
    };
  });

  if (!outcome.ok) {
    throw new UnauthorizedError(outcome.message);
  }

  return {
    accessToken: outcome.accessToken,
    ...(outcome.refreshToken ? { refreshToken: outcome.refreshToken } : {}),
  };
}

export async function logout(
  rawRefreshToken: string
): Promise<{ message: string }> {
  const now = new Date();
  const tokenHash = hashRefreshToken(rawRefreshToken);

  const [tokenRecord] = await db
    .select({ familyId: refreshTokens.familyId })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, tokenHash))
    .limit(1);

  if (!tokenRecord) {
    throw new UnauthorizedError("Invalid refresh token");
  }

  await revokeFamily(db, tokenRecord.familyId, now);

  return { message: "Logged out successfully" };
}
