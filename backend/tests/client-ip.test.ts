import { createHash } from "node:crypto";
import http from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import express, { type Request } from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import app from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  PROXY_SECRET_HEADER,
  clientIpKeyGenerator,
  clientIpMiddleware,
  getTrustProxyHops,
  normalizeIp,
} from "../src/lib/client-ip.js";
import {
  adminStatsRateLimit,
  analyticsOverviewRateLimit,
  analyticsUrlRateLimit,
} from "../src/lib/rate-limit/analytics-rate-limit.js";
import { apiRateLimit } from "../src/lib/rate-limit/api-rate-limit.js";
import {
  loginRateLimit,
  refreshRateLimit,
  signupRateLimit,
} from "../src/lib/rate-limit/auth-rate-limit.js";
import { demoRateLimit } from "../src/lib/rate-limit/demo-rate-limit.js";
import { redirectRateLimit } from "../src/lib/rate-limit/redirect-rate-limit.js";
import {
  changePasswordRateLimit,
  deleteAccountRateLimit,
} from "../src/lib/rate-limit/user-rate-limit.js";
import { parseTelemetry } from "../src/lib/telemetry/parse-telemetry.js";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const originalNodeEnv = env.NODE_ENV;
const originalProxySecret = env.PROXY_TRUST_SECRET;

function sha256Daily(ip: string): string {
  const salt = new Date().toISOString().slice(0, 10);
  return createHash("sha256")
    .update(ip + salt)
    .digest("hex");
}

function makeProdApp() {
  const testApp = express();
  testApp.set("trust proxy", getTrustProxyHops("production"));
  testApp.use(clientIpMiddleware);
  testApp.get("/inspect", (req, res) => {
    res.status(200).json({
      clientIp: req.clientIp ?? null,
      reqIp: req.ip ?? null,
      key: clientIpKeyGenerator(req),
    });
  });
  return testApp;
}

function sendRawRequest(
  targetApp: express.Express,
  path: string,
  rawHeaders: Array<[string, string]>
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(targetApp);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const headerLines = rawHeaders
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join("");
      const netReq = createConnection({ host: "127.0.0.1", port }, () => {
        netReq.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${headerLines}\r\n`
        );
      });
      const chunks: Buffer[] = [];
      netReq.on("data", (chunk) => chunks.push(chunk));
      netReq.on("end", () => {
        server.close();
        const raw = Buffer.concat(chunks).toString("utf8");
        const [head = "", bodyText = "{}"] = raw.split("\r\n\r\n");
        const statusLine = head.split("\r\n")[0] ?? "";
        const status = Number(statusLine.split(" ")[1] ?? "0");
        resolve({ status, body: JSON.parse(bodyText) as Record<string, unknown> });
      });
      netReq.on("error", (err) => {
        server.close();
        reject(err);
      });
    });
  });
}

const LIMITERS = [
  { name: "apiRateLimit", handler: apiRateLimit, limit: 100, skippedInTest: false },
  { name: "signupRateLimit", handler: signupRateLimit, limit: 5, skippedInTest: true },
  { name: "loginRateLimit", handler: loginRateLimit, limit: 10, skippedInTest: true },
  { name: "refreshRateLimit", handler: refreshRateLimit, limit: 30, skippedInTest: true },
  { name: "changePasswordRateLimit", handler: changePasswordRateLimit, limit: 5, skippedInTest: true },
  { name: "deleteAccountRateLimit", handler: deleteAccountRateLimit, limit: 3, skippedInTest: true },
  { name: "analyticsUrlRateLimit", handler: analyticsUrlRateLimit, limit: 30, skippedInTest: true },
  { name: "analyticsOverviewRateLimit", handler: analyticsOverviewRateLimit, limit: 20, skippedInTest: true },
  { name: "adminStatsRateLimit", handler: adminStatsRateLimit, limit: 10, skippedInTest: true },
  { name: "demoRateLimit", handler: demoRateLimit, limit: 3, skippedInTest: false },
  { name: "redirectRateLimit", handler: redirectRateLimit, limit: 500, skippedInTest: true },
] as const;

const keysToReset: Array<{ handler: (typeof LIMITERS)[number]["handler"]; key: string }> = [];

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
  env.PROXY_TRUST_SECRET = originalProxySecret;
  while (keysToReset.length > 0) {
    const item = keysToReset.pop()!;
    item.handler.resetKey(item.key);
  }
});

describe("client-ip resolution", () => {
  it("computes trust proxy hop defaults and keeps test app at 1 hop", () => {
    expect(getTrustProxyHops("production")).toBe(3);
    expect(getTrustProxyHops("development")).toBe(1);
    expect(getTrustProxyHops("test")).toBe(1);
    expect(app.get("trust proxy")).toBe(1);
  });

  it("resolves direct Render 3-hop XFF and blocks P2/P3 spoofing without secret", async () => {
    env.NODE_ENV = "production";
    env.PROXY_TRUST_SECRET = TEST_SECRET;
    const testApp = makeProdApp();

    const clean = await request(testApp)
      .get("/inspect")
      .set("X-Forwarded-For", "198.51.100.10, 198.51.100.2, 198.51.100.3");
    expect(clean.status).toBe(200);
    expect(clean.body.clientIp).toBe("198.51.100.10");

    const spoofed = await request(testApp)
      .get("/inspect")
      .set("X-Forwarded-For", "203.0.113.99, 198.51.100.10, 198.51.100.2, 198.51.100.3")
      .set("X-Vercel-Forwarded-For", "203.0.113.99")
      .set("X-Real-IP", "203.0.113.99")
      .set("CF-Connecting-IP", "203.0.113.99")
      .set("True-Client-IP", "203.0.113.99");
    expect(spoofed.status).toBe(200);
    expect(spoofed.body.clientIp).toBe("198.51.100.10");
  });

  it("fails closed on unset secret, non-prod mode, wrong/length/UTF-8, duplicate, and comma-split headers", async () => {
    const testApp = makeProdApp();
    const xff = "203.0.113.99, 198.51.100.10, 198.51.100.2, 198.51.100.3";

    env.NODE_ENV = "production";
    env.PROXY_TRUST_SECRET = undefined;
    const unset = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", xff],
      [PROXY_SECRET_HEADER, TEST_SECRET],
    ]);
    expect(unset.body.clientIp).toBe("198.51.100.10");

    env.NODE_ENV = "test";
    env.PROXY_TRUST_SECRET = TEST_SECRET;
    const nonProd = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", xff],
      [PROXY_SECRET_HEADER, TEST_SECRET],
    ]);
    expect(nonProd.body.clientIp).toBe("198.51.100.10");

    env.NODE_ENV = "production";
    const badSecrets = [
      "f".repeat(TEST_SECRET.length),
      TEST_SECRET.slice(0, 16),
      `${TEST_SECRET}extra`,
      "é".repeat(32),
    ];
    for (const bad of badSecrets) {
      const res = await sendRawRequest(testApp, "/inspect", [
        ["X-Forwarded-For", xff],
        [PROXY_SECRET_HEADER, bad],
      ]);
      expect(res.body.clientIp).toBe("198.51.100.10");
    }

    const dupValidAndInvalid = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", xff],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
      ["x-shortlynk-proxy-secret", "invalid"],
    ]);
    expect(dupValidAndInvalid.body.clientIp).toBe("198.51.100.10");

    const dupTwoValid = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", xff],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
      ["x-shortlynk-proxy-secret", TEST_SECRET],
    ]);
    expect(dupTwoValid.body.clientIp).toBe("198.51.100.10");

    const commaSplit = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", xff],
      ["X-Shortlynk-Proxy-Secret", `${TEST_SECRET.slice(0, 32)},${TEST_SECRET.slice(32)}`],
    ]);
    expect(commaSplit.body.clientIp).toBe("198.51.100.10");
  });

  it("uses 4th-from-right XFF with valid secret and handles extended/short/malformed chains", async () => {
    env.NODE_ENV = "production";
    env.PROXY_TRUST_SECRET = TEST_SECRET;
    const testApp = makeProdApp();

    const fourHop = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "198.51.100.20, 198.51.100.5, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    expect(fourHop.body.clientIp).toBe("198.51.100.20");

    const fiveHop = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "203.0.113.99, 198.51.100.20, 198.51.100.5, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    expect(fiveHop.body.clientIp).toBe("198.51.100.20");

    const threeHop = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "198.51.100.20, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    expect(threeHop.body.clientIp).toBe("198.51.100.20");

    const malformedFourth = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "not-an-ip, 198.51.100.5, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    expect(malformedFourth.body.clientIp).toBe("198.51.100.5");
  });

  it("normalizes IPv4-mapped IPv6 and buckets IPv6 by /56 subnet", async () => {
    expect(normalizeIp("::ffff:198.51.100.10")).toBe("198.51.100.10");
    expect(normalizeIp("not-an-ip")).toBeNull();

    env.NODE_ENV = "production";
    env.PROXY_TRUST_SECRET = TEST_SECRET;
    const testApp = makeProdApp();

    const v6a = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "2001:db8:abcd:0012::1, 198.51.100.5, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    const v6b = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "2001:db8:abcd:0012::2, 198.51.100.5, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    const v6Other = await sendRawRequest(testApp, "/inspect", [
      ["X-Forwarded-For", "2001:db8:abcd:0100::1, 198.51.100.5, 198.51.100.2, 198.51.100.3"],
      ["X-Shortlynk-Proxy-Secret", TEST_SECRET],
    ]);
    expect(v6a.body.clientIp).toBe("2001:db8:abcd:0012::1");
    expect(v6a.body.key).toBe("2001:db8:abcd::/56");
    expect(v6b.body.key).toBe("2001:db8:abcd::/56");
    expect(v6Other.body.key).toBe("2001:db8:abcd:100::/56");
  });

  it("aligns parseTelemetry ipHash with resolved IP and ignores raw XFF", () => {
    const viaMiddleware = {
      headers: { "x-forwarded-for": "203.0.113.99" },
      clientIp: "8.8.8.8",
      ip: "1.1.1.1",
    } as unknown as Request;
    const t1 = parseTelemetry(viaMiddleware);
    expect(t1.ipHash).toBe(sha256Daily("8.8.8.8"));
    expect(t1.ipHash).not.toBe(sha256Daily("203.0.113.99"));
    expect(t1.country).toBe("US");

    const directUnit = {
      headers: { "x-forwarded-for": "203.0.113.99" },
      ip: "::ffff:8.8.8.8",
    } as unknown as Request;
    expect(parseTelemetry(directUnit).ipHash).toBe(sha256Daily("8.8.8.8"));
  });

  it("keys all 11 rate limiters by clientIp, preserves test skips, and works standalone", async () => {
    for (const { name, handler, limit, skippedInTest } of LIMITERS) {
      const testApp = express();
      testApp.set("trust proxy", getTrustProxyHops("production"));
      testApp.use(clientIpMiddleware);
      testApp.get("/probe", handler, (_req, res) => {
        res.status(200).json({ ok: true, name });
      });

      if (skippedInTest) {
        env.NODE_ENV = "test";
        const skipped = await request(testApp).get("/probe");
        expect(skipped.status).toBe(200);
        expect(skipped.headers["ratelimit-limit"]).toBeUndefined();
      }

      env.NODE_ENV = "production";
      env.PROXY_TRUST_SECRET = TEST_SECRET;
      keysToReset.push({ handler, key: "198.51.100.210" }, { handler, key: "198.51.100.211" });

      const r1 = await request(testApp)
        .get("/probe")
        .set("X-Forwarded-For", "198.51.100.210, 198.51.100.2, 198.51.100.3");
      const r2 = await request(testApp)
        .get("/probe")
        .set("X-Forwarded-For", "203.0.113.99, 198.51.100.210, 198.51.100.2, 198.51.100.3")
        .set("X-Vercel-Forwarded-For", "203.0.113.99")
        .set(PROXY_SECRET_HEADER, "invalid");
      const r3 = await request(testApp)
        .get("/probe")
        .set("X-Forwarded-For", "198.51.100.211, 198.51.100.2, 198.51.100.3");

      expect(r1.headers["ratelimit-limit"]).toBe(String(limit));
      expect(r1.headers["ratelimit-remaining"]).toBe(String(limit - 1));
      expect(r2.headers["ratelimit-remaining"]).toBe(String(limit - 2));
      expect(r3.headers["ratelimit-remaining"]).toBe(String(limit - 1));
    }

    const bareApp = express();
    bareApp.get("/bare", apiRateLimit, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    keysToReset.push({ handler: apiRateLimit, key: "127.0.0.1" });
    const bareRes = await request(bareApp).get("/bare");
    expect(bareRes.status).toBe(200);
    expect(bareRes.headers["ratelimit-limit"]).toBe("100");
  });

  it("preserves redirectRateLimit HTML and JSON 429 response contracts", async () => {
    env.NODE_ENV = "production";
    const ip = "198.51.100.240";
    keysToReset.push({ handler: redirectRateLimit, key: ip });
    const testApp = express();
    testApp.set("trust proxy", getTrustProxyHops("production"));
    testApp.use(clientIpMiddleware);
    testApp.get("/r", redirectRateLimit, (_req, res) => {
      res.status(200).send("ok");
    });

    for (let i = 0; i < 500; i++) {
      await request(testApp)
        .get("/r")
        .set("X-Forwarded-For", `${ip}, 198.51.100.2, 198.51.100.3`);
    }
    const json429 = await request(testApp)
      .get("/r")
      .set("X-Forwarded-For", `${ip}, 198.51.100.2, 198.51.100.3`);
    expect(json429.status).toBe(429);
    expect(json429.body).toEqual({
      success: false,
      message: "Too many redirect requests. Please try again later.",
    });
    const html429 = await request(testApp)
      .get("/r")
      .set("Accept", "text/html")
      .set("X-Forwarded-For", `${ip}, 198.51.100.2, 198.51.100.3`);
    expect(html429.status).toBe(429);
    expect(html429.type).toBe("text/plain");
  });

  it("keeps /health unthrottled and orders clientIpMiddleware before apiRateLimit on real app", async () => {
    const health = await request(app).get("/api/v1/health");
    expect(health.status).toBe(200);
    expect(health.headers["ratelimit-limit"]).toBeUndefined();

    const ip = "198.51.100.200";
    keysToReset.push({ handler: apiRateLimit, key: ip });

    const a = await request(app)
      .get("/api/v1/__sec1b_order_a")
      .set("X-Forwarded-For", ip);
    const b = await request(app)
      .get("/api/v1/__sec1b_order_b")
      .set("X-Forwarded-For", `203.0.113.99, ${ip}`);
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(a.headers["ratelimit-limit"]).toBe("100");
    expect(a.headers["ratelimit-remaining"]).toBe("99");
    expect(b.headers["ratelimit-remaining"]).toBe("98");
  });
});
