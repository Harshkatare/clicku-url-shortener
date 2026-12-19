import rateLimit from "express-rate-limit";
import { clientIpKeyGenerator } from "../client-ip.js";

export const apiRateLimit =
  rateLimit({
    windowMs: 15 * 60 * 1000,

    max: 100,

    keyGenerator: clientIpKeyGenerator,

    message: {
      success: false,
      message:
        "Too many requests. Please try again later.",
    },

    standardHeaders: true,

    legacyHeaders: false,
  });