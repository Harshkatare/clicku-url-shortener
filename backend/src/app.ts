import crypto from "crypto";
import express, { type Request } from "express";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";

import authRoutes from "./modules/auth/auth.routes.js";
import urlRoutes from "./modules/url/url.routes.js";
import statsRoutes from "./modules/stats/stats.routes.js";
import userRoutes from "./modules/user/user.routes.js";
import analyticsRoutes from "./modules/analytics/analytics.routes.js";
import adminRoutes from "./modules/admin/admin.routes.js";
import redirectRoutes from "./routes/redirect.routes.js";

import { errorMiddleware } from "./middleware/error.middleware.js";
import { apiRateLimit } from "./lib/rate-limit/api-rate-limit.js"

import pinoHttp from "pino-http";
import { logger } from "./lib/logger.js";
import { requestIdMiddleware } from "./middleware/request-id.middleware.js";
import { env } from "./config/env.js";


const app = express();

app.set("trust proxy", env.NODE_ENV === "production" ? 2 : 1);

app.use(helmet());

const allowedOrigins = [
  env.CLIENT_URL,
  "https://www.shortlynk.in",
  "https://shortlynk.in",
].filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  })
);

app.use(express.json({ limit: "10kb" }));
app.use(cookieParser());

app.use(requestIdMiddleware);

app.use(
  pinoHttp({
    logger,
    redact: ['req.headers["x-diag-token"]'],

    customProps(req) {
      return {
        requestId: req.requestId,
      };
    },
  })
);

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "server is running",
  });
});

app.get("/api/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "server is running",
  });
});

app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "server is running",
  });
});

function readHeader(value: string | string[] | undefined): string | null {
  if (typeof value === "string") {
    return value.length > 0 ? value : null;
  }
  if (Array.isArray(value) && value.length > 0) {
    const joined = value.join(", ");
    return joined.length > 0 ? joined : null;
  }
  return null;
}

function getUniqueDiagTokenHeader(req: Request): string | undefined {
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    let found: string | undefined;

    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === "x-diag-token") {
        if (found !== undefined) {
          return undefined;
        }
        found = req.rawHeaders[i + 1] ?? "";
      }
    }

    return found;
  }

  const supplied = req.headers["x-diag-token"];
  return typeof supplied === "string" ? supplied : undefined;
}

function hasValidDiagToken(req: Request, expected: string | undefined): boolean {
  const supplied = getUniqueDiagTokenHeader(req);
  if (!expected || typeof supplied !== "string") {
    return false;
  }

  const expectedBuf = Buffer.from(expected, "utf8");
  const suppliedBuf = Buffer.from(supplied, "utf8");

  if (suppliedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(suppliedBuf, expectedBuf);
}

app.get("/api/v1/health/ip", (req, res) => {
  if (!hasValidDiagToken(req, env.DIAG_TOKEN)) {
    return res.status(404).json({
      success: false,
      message: "Route not found",
    });
  }

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({
    ip: req.ip ?? null,
    ips: req.ips ?? [],
    forwardedFor: readHeader(req.headers["x-forwarded-for"]),
    remoteAddress: req.socket?.remoteAddress ?? null,
    edgeHeaders: {
      xRealIp: readHeader(req.headers["x-real-ip"]),
      xVercelForwardedFor: readHeader(req.headers["x-vercel-forwarded-for"]),
      cfConnectingIp: readHeader(req.headers["cf-connecting-ip"]),
      trueClientIp: readHeader(req.headers["true-client-ip"]),
    },
  });
});

app.use("/api", apiRateLimit);

app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/urls", urlRoutes);
app.use("/api/v1/stats", statsRoutes);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/analytics", analyticsRoutes);
app.use("/api/v1/admin", adminRoutes);

app.get("/favicon.ico", (_req, res) => {
  res.status(204).end();
});

app.use("/", redirectRoutes);

app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

app.use(errorMiddleware);

export default app;
