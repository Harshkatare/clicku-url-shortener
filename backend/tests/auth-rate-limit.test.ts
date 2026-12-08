import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { env } from "../src/config/env.js";
import { authRateLimit } from "../src/lib/rate-limit/auth-rate-limit.js";

const originalNodeEnv = env.NODE_ENV;

const testApp = express();
testApp.post("/test-auth", authRateLimit, (_req, res) => {
  res.status(200).json({ success: true });
});

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
});

describe("authRateLimit", () => {
  it("skips rate limiting when NODE_ENV is test", async () => {
    expect(env.NODE_ENV).toBe("test");

    for (let i = 0; i < 12; i++) {
      const res = await request(testApp).post("/test-auth");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
      expect(res.headers["ratelimit-limit"]).toBeUndefined();
    }
  });

  it("enforces max 10 requests when NODE_ENV is production", async () => {
    env.NODE_ENV = "production";

    for (let i = 0; i < 10; i++) {
      const res = await request(testApp).post("/test-auth");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
      expect(res.headers["ratelimit-limit"]).toBe("10");
      expect(res.headers["ratelimit-remaining"]).toBeDefined();
    }

    const blocked = await request(testApp).post("/test-auth");
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({
      success: false,
      message: "Too many auth requests. Please try again later.",
    });
  });
});
