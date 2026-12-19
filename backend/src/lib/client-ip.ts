import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";
import { ipKeyGenerator } from "express-rate-limit";

import { env } from "../config/env.js";

export const PROXY_SECRET_HEADER = "x-shortlynk-proxy-secret";
const DIRECT_RENDER_TRUST_PROXY_HOPS = 3;
const VERCEL_TRUST_PROXY_HOPS = 4;
const NON_PROD_TRUST_PROXY_HOPS = 1;

export function getTrustProxyHops(nodeEnv: string): number {
  return nodeEnv === "production"
    ? DIRECT_RENDER_TRUST_PROXY_HOPS
    : NON_PROD_TRUST_PROXY_HOPS;
}

export function normalizeIp(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const candidate = value.trim().replace(/^::ffff:/i, "");
  return isIP(candidate) ? candidate : null;
}

export function countRawHeader(req: Request, targetName: string): number {
  if (!Array.isArray(req.rawHeaders)) {
    return 0;
  }

  const loweredTarget = targetName.toLowerCase();
  let count = 0;
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    if (typeof name === "string" && name.toLowerCase() === loweredTarget) {
      count += 1;
    }
  }
  return count;
}

export function getUniqueRawHeader(req: Request, targetName: string): string | null {
  if (!Array.isArray(req.rawHeaders)) {
    return null;
  }

  const loweredTarget = targetName.toLowerCase();
  let matchedValue: string | null = null;
  let count = 0;

  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1];
    if (typeof name === "string" && name.toLowerCase() === loweredTarget) {
      count += 1;
      matchedValue = typeof value === "string" ? value : null;
    }
  }

  if (count !== 1 || matchedValue === null || matchedValue.includes(",")) {
    return null;
  }

  return matchedValue;
}

export function hasValidProxySecret(req: Request): boolean {
  if (env.NODE_ENV !== "production" || !env.PROXY_TRUST_SECRET) {
    return false;
  }

  const provided = getUniqueRawHeader(req, PROXY_SECRET_HEADER);
  if (!provided) {
    return false;
  }

  const expectedBuf = Buffer.from(env.PROXY_TRUST_SECRET, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, providedBuf);
}

function extractHopFromRight(req: Request, hopsFromRight: number): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  const rawList =
    typeof forwarded === "string"
      ? [forwarded]
      : Array.isArray(forwarded)
        ? forwarded
        : [];

  const hops = rawList
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (hops.length < hopsFromRight) {
    return null;
  }

  return normalizeIp(hops[hops.length - hopsFromRight]);
}

export function resolveClientIp(req: Request): string | null {
  if (hasValidProxySecret(req)) {
    const vercelClientIp = extractHopFromRight(req, VERCEL_TRUST_PROXY_HOPS);
    if (vercelClientIp) {
      return vercelClientIp;
    }
  }

  return normalizeIp(req.ip);
}

export function clientIpMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  req.clientIp = resolveClientIp(req) ?? undefined;
  next();
}

export function clientIpKeyGenerator(req: Request): string {
  const ip = req.clientIp ?? resolveClientIp(req);
  return ip ? ipKeyGenerator(ip) : "unknown";
}
