import { and, desc, eq, isNull, ne } from "drizzle-orm";

import { db } from "../../db/index.js";
import { users } from "../../db/schema/users.js";
import { urls } from "../../db/schema/urls.js";
import { refreshTokens } from "../../db/schema/refresh-tokens.js";
import { hashPassword } from "../../lib/hash-password.js";
import { verifyPassword } from "../../lib/verify-password.js";
import { ConflictError, NotFoundError, UnauthorizedError } from "../../lib/errors/index.js";

import {
  changePasswordSchema,
  setPasswordSchema,
  deleteAccountSchema,
  deleteAccountByEmailSchema,
} from "./user.schema.js";
import type {
  UpdateProfileInput,
  ChangePasswordRequestInput,
  DeleteAccountRequestInput,
} from "./user.schema.js";

export async function updateProfile(userId: string, data: UpdateProfileInput) {
  const existingUser = await db.query.users.findFirst({
    where: eq(users.id, userId),
  });

  if (!existingUser) {
    throw new NotFoundError("User not found");
  }

  const normalizedEmail = data.email.toLowerCase();

  if (normalizedEmail !== existingUser.email.toLowerCase()) {
    const emailConflict = await db.query.users.findFirst({
      where: and(
        eq(users.email, normalizedEmail),
        ne(users.id, userId)
      ),
    });

    if (emailConflict) {
      throw new ConflictError("Email already in use");
    }
  }

  const [updatedUser] = await db
    .update(users)
    .set({
      name: data.name,
      email: normalizedEmail,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning({
      id: users.id,
      name: users.name,
      email: users.email,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    });

  return updatedUser;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function changePassword(
  userId: string,
  data: ChangePasswordRequestInput,
  currentSid?: string
) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
  });

  if (!user) {
    throw new NotFoundError("User not found");
  }

  if (!user.passwordHash) {
    const parsed = setPasswordSchema.parse(data);
    const newHash = await hashPassword(parsed.newPassword);

    await db
      .update(users)
      .set({
        passwordHash: newHash,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    return { message: "Password set successfully" };
  }

  const parsed = changePasswordSchema.parse(data);
  const isPasswordValid = await verifyPassword(
    parsed.currentPassword,
    user.passwordHash
  );

  if (!isPasswordValid) {
    throw new UnauthorizedError("Incorrect current password");
  }

  const newHash = await hashPassword(parsed.newPassword);
  const now = new Date();
  // Floor cutoff to whole seconds so same-second post-change tokens are not rejected by protect's ms comparison.
  const cutoff = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const validSid =
    currentSid && UUID_REGEX.test(currentSid) ? currentSid : undefined;

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        passwordHash: newHash,
        sessionsInvalidatedAt: cutoff,
        updatedAt: now,
      })
      .where(eq(users.id, userId));

    await tx
      .update(refreshTokens)
      .set({
        revokedAt: now,
        updatedAt: now,
      })
      .where(
        validSid
          ? and(
              eq(refreshTokens.userId, userId),
              isNull(refreshTokens.revokedAt),
              ne(refreshTokens.familyId, validSid)
            )
          : and(
              eq(refreshTokens.userId, userId),
              isNull(refreshTokens.revokedAt)
            )
      );
  });

  return { message: "Password updated successfully" };
}

export async function deleteAccount(userId: string, data: DeleteAccountRequestInput) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
  });

  if (!user) {
    throw new NotFoundError("User not found");
  }

  if (user.passwordHash) {
    const parsed = deleteAccountSchema.parse(data);

    const isPasswordValid = await verifyPassword(
      parsed.password,
      user.passwordHash
    );

    if (!isPasswordValid) {
      throw new UnauthorizedError("Incorrect password");
    }
  } else {
    const parsed = deleteAccountByEmailSchema.parse(data);

    if (parsed.confirmEmail !== user.email.trim().toLowerCase()) {
      throw new UnauthorizedError("Incorrect email confirmation");
    }
  }

  await db.delete(users).where(eq(users.id, userId));

  return { message: "Account deleted successfully" };
}

export async function exportUserData(userId: string) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
  });

  if (!user) {
    throw new NotFoundError("User not found");
  }

  const userUrls = await db.query.urls.findMany({
    where: eq(urls.userId, userId),
    orderBy: desc(urls.createdAt),
  });

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      createdAt: user.createdAt,
    },
    urls: userUrls.map((u) => ({
      id: u.id,
      shortCode: u.shortCode,
      originalUrl: u.originalUrl,
      customAlias: u.customAlias,
      status: u.status,
      isPinned: u.isPinned,
      sortOrder: u.sortOrder,
      clicks: u.clicks,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    })),
    exportedAt: new Date().toISOString(),
  };
}
