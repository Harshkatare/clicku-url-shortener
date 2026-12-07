import crypto from "crypto";

import { db } from "../../db/index.js";
import { users } from "../../db/schema/users.js";
import { refreshTokens } from "../../db/schema/refresh-tokens.js";

import { eq } from "drizzle-orm";

import { hashPassword } from "../../lib/hash-password.js";
import { verifyPassword } from "../../lib/verify-password.js";

import { generateToken } from "../../lib/generate-token.js";
import {
  generateAccessToken,
  generateRefreshToken,
} from "./auth.tokens.js";
import { REFRESH_COOKIE_MAX_AGE_MS } from "./auth.cookies.js";
import type { TelemetryPayload } from "../../lib/telemetry/parse-telemetry.js";
import {
  ConflictError,
  UnauthorizedError,
  NotFoundError,
} from "../../lib/errors";

import type { SignupInput, LoginInput } from "./auth.schema.js";

function truncate(
  value: string | null | undefined,
  maxLength: number
): string | null {
  return !value ? null : value.slice(0, maxLength);
}

function prepareSession(userId: string, telemetry: TelemetryPayload) {
  const familyId = crypto.randomUUID();
  const { token: refreshToken, tokenHash } = generateRefreshToken();
  const token = generateToken(userId);
  const accessToken = generateAccessToken(userId, familyId);
  const expiresAt = new Date(Date.now() + REFRESH_COOKIE_MAX_AGE_MS);
  const location = truncate(
    [telemetry.city, telemetry.country].filter(Boolean).join(", ") || null,
    100
  );

  return {
    token,
    accessToken,
    refreshToken,
    refreshRow: {
      userId,
      tokenHash,
      familyId,
      deviceType: truncate(telemetry.deviceType, 20),
      browser: truncate(telemetry.browser, 50),
      os: truncate(telemetry.os, 50),
      ipHash: truncate(telemetry.ipHash, 64),
      location,
      expiresAt,
      lastUsedAt: null,
    },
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

export async function login(
  data: LoginInput,
  telemetry: TelemetryPayload
) {
  const existingUser =
    await db.query.users.findFirst({
      where: eq(users.email, data.email),
    });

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

  const isPasswordValid =
    await verifyPassword(
      data.password,
      existingUser.passwordHash
    );

  if (!isPasswordValid) {
    throw new UnauthorizedError(
      "Invalid credentials"
    );
  }

  const session = prepareSession(existingUser.id, telemetry);

  await db.insert(refreshTokens).values(session.refreshRow);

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