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

export async function refresh(
  req: Request,
  res: Response
) {
  const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];

  if (typeof rawRefreshToken !== "string" || rawRefreshToken.length === 0) {
    throw new UnauthorizedError("Refresh token missing");
  }

  const telemetry = parseTelemetry(req);

  try {
    const result = await authService.refresh(rawRefreshToken, telemetry);

    if (result.refreshToken) {
      setRefreshCookie(res, result.refreshToken);
    }

    res.status(200).json({
      success: true,
      data: {
        accessToken: result.accessToken,
      },
    });
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      clearRefreshCookie(res);
    }
    throw error;
  }
}
