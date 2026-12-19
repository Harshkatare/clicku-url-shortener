import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "../src/app.js";
import { db } from "../src/db/index.js";
import { clickEvents } from "../src/db/schema/click-events.js";
import { refreshTokens } from "../src/db/schema/refresh-tokens.js";
import { users } from "../src/db/schema/users.js";
import { hashRefreshToken } from "../src/modules/auth/auth.tokens.js";
import { flushPendingClicks } from "../src/lib/telemetry/track-click.js";

const email = `sec1b_integ_${Date.now()}@example.com`;
const password = "password123";
let userId = "";
let accessToken = "";
let shortCode = "";
let urlId = "";

function sha256Daily(ip: string): string {
  const salt = new Date().toISOString().slice(0, 10);
  return createHash("sha256")
    .update(ip + salt)
    .digest("hex");
}

function extractRefreshToken(setCookie: string | string[] | undefined): string {
  const cookies = Array.isArray(setCookie)
    ? setCookie
    : typeof setCookie === "string"
      ? [setCookie]
      : [];
  const match = cookies
    .find((entry) => entry.startsWith("refreshToken="))
    ?.split(";")[0]
    ?.slice("refreshToken=".length);
  if (!match) {
    throw new Error("Expected refreshToken cookie in Set-Cookie header");
  }
  return match;
}

beforeAll(async () => {
  const signupRes = await request(app)
    .post("/api/v1/auth/signup")
    .set("X-Forwarded-For", "203.0.113.99, 8.8.8.8")
    .send({ name: "SEC1b User", email, password });
  expect(signupRes.status).toBe(201);
  accessToken = signupRes.body.data.accessToken;

  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  expect(user).toBeDefined();
  userId = user!.id;

  const urlRes = await request(app)
    .post("/api/v1/urls")
    .set("Authorization", `Bearer ${accessToken}`)
    .send({ originalUrl: "https://example.com/sec1b-redirect" });
  expect(urlRes.status).toBe(201);
  shortCode = urlRes.body.data.shortCode;
  urlId = urlRes.body.data.id;
});

afterAll(async () => {
  if (userId) {
    await db.delete(users).where(eq(users.id, userId));
  }
});

describe("SEC-1b auth, analytics, and redirect telemetry integration", () => {
  it("persists resolved-IP ipHash (not spoofed XFF[0]) on signup, login, refresh, and redirect", async () => {
    const [signupTokenRow] = await db
      .select({ ipHash: refreshTokens.ipHash })
      .from(refreshTokens)
      .where(eq(refreshTokens.userId, userId))
      .limit(1);
    expect(signupTokenRow?.ipHash).toBe(sha256Daily("8.8.8.8"));
    expect(signupTokenRow?.ipHash).not.toBe(sha256Daily("203.0.113.99"));

    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", "203.0.113.99, 9.9.9.9")
      .send({ email, password });
    expect(loginRes.status).toBe(200);
    const loginCookie = extractRefreshToken(loginRes.headers["set-cookie"]);
    const [loginTokenRow] = await db
      .select({ ipHash: refreshTokens.ipHash })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(loginCookie)))
      .limit(1);
    expect(loginTokenRow?.ipHash).toBe(sha256Daily("9.9.9.9"));
    expect(loginTokenRow?.ipHash).not.toBe(sha256Daily("203.0.113.99"));

    const refreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${loginCookie}`)
      .set("X-Forwarded-For", "203.0.113.99, 1.0.0.1");
    expect(refreshRes.status).toBe(200);
    const rotatedCookie = extractRefreshToken(refreshRes.headers["set-cookie"]);
    const [refreshTokenRow] = await db
      .select({ ipHash: refreshTokens.ipHash })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(rotatedCookie)))
      .limit(1);
    expect(refreshTokenRow?.ipHash).toBe(sha256Daily("1.0.0.1"));
    expect(refreshTokenRow?.ipHash).not.toBe(sha256Daily("203.0.113.99"));

    const redirectRes = await request(app)
      .get(`/${shortCode}`)
      .set("X-Forwarded-For", "203.0.113.99, 1.1.1.1");
    expect(redirectRes.status).toBe(302);
    await flushPendingClicks();

    const [clickRow] = await db
      .select({ ipHash: clickEvents.ipHash })
      .from(clickEvents)
      .where(eq(clickEvents.urlId, urlId))
      .limit(1);
    expect(clickRow?.ipHash).toBe(sha256Daily("1.1.1.1"));
    expect(clickRow?.ipHash).not.toBe(sha256Daily("203.0.113.99"));

    // Reachability check only; analytics overview aggregates click_events (no ipHash field)
    const analyticsRes = await request(app)
      .get("/api/v1/analytics/overview")
      .set("Authorization", `Bearer ${accessToken}`);
    expect(analyticsRes.status).toBe(200);
  });
});
