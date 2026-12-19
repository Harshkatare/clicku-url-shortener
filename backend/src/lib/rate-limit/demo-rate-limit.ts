import rateLimit from "express-rate-limit";
import { clientIpKeyGenerator } from "../client-ip.js";

export const demoRateLimit = rateLimit({
  windowMs:
    process.env.NODE_ENV === "development"
      ? 60 * 1000
      : 24 * 60 * 60 * 1000,
  limit: process.env.NODE_ENV === "development" ? 100 : 3,
  keyGenerator: clientIpKeyGenerator,
  message: {
    success: false,
    message:
      "Demo link limit reached (3 per day). Please sign up for a free account to create unlimited links!",
  },
  standardHeaders: true,
  legacyHeaders: false,
});
