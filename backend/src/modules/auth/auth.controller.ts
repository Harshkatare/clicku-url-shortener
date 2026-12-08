import { Request, Response } from "express";

import { signupSchema, loginSchema } from "./auth.schema.js";

import * as authService from "./auth.service.js";
import {
  REFRESH_COOKIE_NAME,
  clearRefreshCookie,
  setRefreshCookie,
} from "./auth.cookies.js";
import { UnauthorizedError } from "../../lib/errors/index.js";
import { parseTelemetry } from "../../lib/telemetry/parse-telemetry.js";

export async function signup(
  req: Request,
  res: Response
) {
  const validatedData = signupSchema.parse(
    req.body
  );

  const telemetry = parseTelemetry(req);

  const result = await authService.signup(
    validatedData,
    telemetry
  );

  setRefreshCookie(res, result.refreshToken);

  res.status(201).json({
    success: true,
    data: {
      token: result.token,
      accessToken: result.accessToken,
    },
  });
}


export async function login(
  req: Request,
  res: Response
) {
  const validatedData = loginSchema.parse(
    req.body
  );

  const telemetry = parseTelemetry(req);

  const result = await authService.login(
    validatedData,
    telemetry
  );

  setRefreshCookie(res, result.refreshToken);

  res.status(200).json({
    success: true,
    data: {
      token: result.token,
      accessToken: result.accessToken,
    },
  });
}

export async function me(
  req: Request,
  res: Response
) {
  const user =
    await authService.getCurrentUser(
      req.user!.id
    );

  res.status(200).json({
    success: true,
    data: user,
  });
}

function extractRefreshCookieToken(req: Request): string {
  const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];

  if (typeof rawRefreshToken !== "string" || rawRefreshToken.length === 0) {
    throw new UnauthorizedError("Refresh token missing");
  }

  return rawRefreshToken;
}

async function runWithRefreshCookie<T>(
  req: Request,
  res: Response,
  fn: (rawRefreshToken: string) => Promise<T>
): Promise<T> {
  const rawRefreshToken = extractRefreshCookieToken(req);

  try {
    return await fn(rawRefreshToken);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      clearRefreshCookie(res);
    }
    throw error;
  }
}

export async function refresh(
  req: Request,
  res: Response
) {
  const telemetry = parseTelemetry(req);

  const result = await runWithRefreshCookie(req, res, (rawRefreshToken) =>
    authService.refresh(rawRefreshToken, telemetry)
  );

  if (result.refreshToken) {
    setRefreshCookie(res, result.refreshToken);
  }

  res.status(200).json({
    success: true,
    data: {
      accessToken: result.accessToken,
    },
  });
}

export async function logout(
  req: Request,
  res: Response
) {
  const result = await runWithRefreshCookie(req, res, (rawRefreshToken) =>
    authService.logout(rawRefreshToken)
  );

  clearRefreshCookie(res);

  res.status(200).json({
    success: true,
    data: result,
  });
}
