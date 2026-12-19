import rateLimit from "express-rate-limit";

import { env } from "../../config/env.js";
import { clientIpKeyGenerator } from "../client-ip.js";

export const authRateLimit =
  rateLimit({
    windowMs: 15 * 60 * 1000,

    max: 10,

    skip: () => env.NODE_ENV === "test",

    keyGenerator: clientIpKeyGenerator,

    message: {
      success: false,
      message:
        "Too many auth requests. Please try again later.",
    },

    standardHeaders: true,

    legacyHeaders: false,
  });