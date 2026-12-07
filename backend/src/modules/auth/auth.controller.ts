import { Request, Response } from "express";

import { signupSchema, loginSchema } from "./auth.schema.js";

import * as authService from "./auth.service.js";
import { setRefreshCookie } from "./auth.cookies.js";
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