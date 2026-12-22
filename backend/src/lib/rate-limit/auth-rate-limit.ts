import rateLimit from "express-rate-limit";

import { env } from "../../config/env.js";
import { clientIpKeyGenerator } from "../client-ip.js";

export const signupRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skip: () => env.NODE_ENV === "test",
  keyGenerator: clientIpKeyGenerator,
  message: {
    success: false,
    message: "Too many signup attempts. Please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

export const loginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skip: () => env.NODE_ENV === "test",
  keyGenerator: clientIpKeyGenerator,
  message: {
    success: false,
    message: "Too many login attempts. Please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

export const refreshRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  skip: () => env.NODE_ENV === "test",
  keyGenerator: clientIpKeyGenerator,
  message: {
    success: false,
    message: "Too many token refresh requests. Please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});