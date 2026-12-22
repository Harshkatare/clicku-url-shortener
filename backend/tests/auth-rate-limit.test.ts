import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { env } from "../src/config/env.js";
import { clientIpMiddleware } from "../src/lib/client-ip.js";
import { apiRateLimit } from "../src/lib/rate-limit/api-rate-limit.js";
import {
  loginRateLimit,
  refreshRateLimit,
  signupRateLimit,
} from "../src/lib/rate-limit/auth-rate-limit.js";

const originalNodeEnv = env.NODE_ENV;

type LimiterEntry = {
  name: string;
  path: string;
  handler: typeof signupRateLimit;
  limit: number;
  message: string;
  ip: string;
};

const AUTH_LIMITERS: LimiterEntry[] = [
  {
    name: "signupRateLimit",
    path: "/signup",
    handler: signupRateLimit,
    limit: 5,
    message: "Too many signup attempts. Please try again later.",
    ip: "198.51.100.101",
  },
  {
    name: "loginRateLimit",
    path: "/login",
    handler: loginRateLimit,
    limit: 10,
    message: "Too many login attempts. Please try again later.",
    ip: "198.51.100.102",
  },
  {
    name: "refreshRateLimit",
    path: "/refresh",
    handler: refreshRateLimit,
    limit: 30,
    message: "Too many token refresh requests. Please try again later.",
    ip: "198.51.100.103",
  },
];

const keysToReset: Array<{ handler: typeof signupRateLimit; key: string }> = [];

function makeTestApp() {
  const testApp = express();
  testApp.set("trust proxy", 1);
  testApp.use(clientIpMiddleware);
  for (const entry of AUTH_LIMITERS) {
    testApp.post(entry.path, entry.handler, (_req, res) => {
      res.status(200).json({ success: true });
    });
  }
  return testApp;
}

function makeStackedApiApp() {
  const testApp = express();
  testApp.set("trust proxy", 1);
  testApp.use(clientIpMiddleware);
  testApp.use("/api", apiRateLimit);
  testApp.post("/api/v1/auth/refresh", refreshRateLimit, (_req, res) => {
    res.status(200).json({ success: true });
  });
  testApp.get("/api/v1/other", (_req, res) => {
    res.status(200).json({ success: true });
  });
  return testApp;
}

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
  while (keysToReset.length > 0) {
    const item = keysToReset.pop()!;
    item.handler.resetKey(item.key);
  }
});

describe("auth rate limiters", () => {
  const testApp = makeTestApp();

  it("skips rate limiting for signup, login, and refresh when NODE_ENV is test", async () => {
    expect(env.NODE_ENV).toBe("test");

    for (const entry of AUTH_LIMITERS) {
      for (let i = 0; i < entry.limit + 2; i++) {
        const res = await request(testApp)
          .post(entry.path)
          .set("X-Forwarded-For", entry.ip);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true });
        expect(res.headers["ratelimit-limit"]).toBeUndefined();
      }
    }
  });

  it("enforces dedicated caps, headers, and messages when NODE_ENV is production", async () => {
    env.NODE_ENV = "production";

    for (const entry of AUTH_LIMITERS) {
      keysToReset.push({ handler: entry.handler, key: entry.ip });

      for (let i = 0; i < entry.limit; i++) {
        const res = await request(testApp)
          .post(entry.path)
          .set("X-Forwarded-For", entry.ip);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true });
        expect(res.headers["ratelimit-limit"]).toBe(String(entry.limit));
        expect(res.headers["ratelimit-remaining"]).toBe(
          String(entry.limit - i - 1)
        );
        expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
      }

      const blocked = await request(testApp)
        .post(entry.path)
        .set("X-Forwarded-For", entry.ip);
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        success: false,
        message: entry.message,
      });
    }
  });

  it("isolates signup, login, and refresh buckets for the same client IP", async () => {
    env.NODE_ENV = "production";
    const ip = "198.51.100.110";
    for (const entry of AUTH_LIMITERS) {
      keysToReset.push({ handler: entry.handler, key: ip });
    }

    for (let i = 0; i < 5; i++) {
      const res = await request(testApp)
        .post("/signup")
        .set("X-Forwarded-For", ip);
      expect(res.status).toBe(200);
    }
    expect(
      (await request(testApp).post("/signup").set("X-Forwarded-For", ip)).status
    ).toBe(429);

    const loginFirst = await request(testApp)
      .post("/login")
      .set("X-Forwarded-For", ip);
    expect(loginFirst.status).toBe(200);
    expect(loginFirst.headers["ratelimit-limit"]).toBe("10");
    expect(loginFirst.headers["ratelimit-remaining"]).toBe("9");

    for (let i = 0; i < 9; i++) {
      const res = await request(testApp)
        .post("/login")
        .set("X-Forwarded-For", ip);
      expect(res.status).toBe(200);
    }
    expect(
      (await request(testApp).post("/login").set("X-Forwarded-For", ip)).status
    ).toBe(429);

    const refreshFirst = await request(testApp)
      .post("/refresh")
      .set("X-Forwarded-For", ip);
    expect(refreshFirst.status).toBe(200);
    expect(refreshFirst.headers["ratelimit-limit"]).toBe("30");
    expect(refreshFirst.headers["ratelimit-remaining"]).toBe("29");
  });

  it("stacks refreshRateLimit under global apiRateLimit and caps each independently", async () => {
    env.NODE_ENV = "production";
    const stackedApp = makeStackedApiApp();

    const ipRefreshFirst = "198.51.100.120";
    keysToReset.push(
      { handler: apiRateLimit, key: ipRefreshFirst },
      { handler: refreshRateLimit, key: ipRefreshFirst }
    );

    for (let i = 0; i < 30; i++) {
      const res = await request(stackedApp)
        .post("/api/v1/auth/refresh")
        .set("X-Forwarded-For", ipRefreshFirst);
      expect(res.status).toBe(200);
      expect(res.headers["ratelimit-limit"]).toBe("30");
      expect(res.headers["ratelimit-remaining"]).toBe(String(29 - i));
    }

    const refreshBlocked = await request(stackedApp)
      .post("/api/v1/auth/refresh")
      .set("X-Forwarded-For", ipRefreshFirst);
    expect(refreshBlocked.status).toBe(429);
    expect(refreshBlocked.body).toEqual({
      success: false,
      message: "Too many token refresh requests. Please try again later.",
    });

    const siblingAfter = await request(stackedApp)
      .get("/api/v1/other")
      .set("X-Forwarded-For", ipRefreshFirst);
    expect(siblingAfter.status).toBe(200);
    expect(siblingAfter.headers["ratelimit-limit"]).toBe("100");
    expect(siblingAfter.headers["ratelimit-remaining"]).toBe("68");

    const ipApiFirst = "198.51.100.121";
    keysToReset.push(
      { handler: apiRateLimit, key: ipApiFirst },
      { handler: refreshRateLimit, key: ipApiFirst }
    );

    for (let i = 0; i < 100; i++) {
      const res = await request(stackedApp)
        .get("/api/v1/other")
        .set("X-Forwarded-For", ipApiFirst);
      expect(res.status).toBe(200);
    }

    const apiBlocked = await request(stackedApp)
      .post("/api/v1/auth/refresh")
      .set("X-Forwarded-For", ipApiFirst);
    expect(apiBlocked.status).toBe(429);
    expect(apiBlocked.body).toEqual({
      success: false,
      message: "Too many requests. Please try again later.",
    });
  });
});
