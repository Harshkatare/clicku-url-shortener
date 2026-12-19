import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import express, { type RequestHandler } from "express";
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
import {
  PROXY_SECRET_HEADER,
  clientIpMiddleware,
  countRawHeader,
  getTrustProxyHops,
  getUniqueRawHeader,
  hasValidProxySecret,
  normalizeIp,
} from "./lib/client-ip.js";
import { requestIdMiddleware } from "./middleware/request-id.middleware.js";
import { env } from "./config/env.js";


const app = express();

app.set("trust proxy", getTrustProxyHops(env.NODE_ENV));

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
    redact: [
      'req.headers["x-shortlynk-proxy-secret"]',
      'req.headers["x-diag-token"]',
    ],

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

app.use(clientIpMiddleware);

function createDiagIpHandler(routePath: "/api/v1/health/ip" | "/__sec1d_ip_probe"): RequestHandler {
  return (req, res) => {
    const expectedToken = env.DIAG_TOKEN;
    if (!expectedToken || countRawHeader(req, "x-diag-token") !== 1) {
      res.status(404).json({ success: false, message: "Route not found" });
      return;
    }

    const providedToken = getUniqueRawHeader(req, "x-diag-token");
    if (!providedToken) {
      res.status(404).json({ success: false, message: "Route not found" });
      return;
    }

    const expectedBuf = Buffer.from(expectedToken, "utf8");
    const providedBuf = Buffer.from(providedToken, "utf8");
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      res.status(404).json({ success: false, message: "Route not found" });
      return;
    }

    const ALLOWED_SPOOF_IP = "203.0.113.99";
    const hasBracketedSpoofKey = Object.keys(req.query).some((key) => key.startsWith("spoof["));
    let spoofIp: string | null = null;
    if (
      hasBracketedSpoofKey ||
      (req.query.spoof !== undefined &&
        (typeof req.query.spoof !== "string" || req.query.spoof !== ALLOWED_SPOOF_IP))
    ) {
      res.setHeader("Cache-Control", "no-store");
      res.status(400).json({ success: false, message: "Invalid spoof parameter" });
      return;
    }
    if (req.query.spoof === ALLOWED_SPOOF_IP) {
      spoofIp = ALLOWED_SPOOF_IP;
    }

    const forwarded = req.headers["x-forwarded-for"];
    const rawList =
      typeof forwarded === "string"
        ? [forwarded]
        : Array.isArray(forwarded)
          ? forwarded
          : [];
    const xffHops = rawList
      .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    const resolvedIp = req.clientIp ?? null;
    const reqIpNormalized = normalizeIp(req.ip);
    const tag = (ip: string | null) =>
      ip ? createHmac("sha256", expectedToken).update(`sec1d:${ip}`).digest("hex") : null;

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      path: routePath,
      nodeEnv: env.NODE_ENV,
      trustProxyHops: app.get("trust proxy"),
      proxySecretConfigured: Boolean(env.PROXY_TRUST_SECRET),
      proxySecretHeaderCount: countRawHeader(req, PROXY_SECRET_HEADER),
      proxyAuth: hasValidProxySecret(req),
      xffHopCount: xffHops.length,
      clientIpPresent: Boolean(resolvedIp),
      clientIpFamily: resolvedIp ? isIP(resolvedIp) : 0,
      reqIpFamily: reqIpNormalized ? isIP(reqIpNormalized) : 0,
      clientIpTag: tag(resolvedIp),
      reqIpTag: tag(reqIpNormalized),
      matchesSpoof: spoofIp && resolvedIp ? resolvedIp === spoofIp : null,
      xffContainsSpoof: spoofIp ? xffHops.some((hop) => normalizeIp(hop) === spoofIp) : null,
    });
  };
}

app.get("/api/v1/health/ip", createDiagIpHandler("/api/v1/health/ip"));
app.get("/__sec1d_ip_probe", createDiagIpHandler("/__sec1d_ip_probe"));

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
