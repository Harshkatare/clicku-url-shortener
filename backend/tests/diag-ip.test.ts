import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const chunks = vi.hoisted<string[]>(() => []);

vi.mock("../src/lib/logger.js", async () => {
  const { Writable } = await import("node:stream");
  const { default: pino } = await import("pino");
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return { logger: pino(stream) };
});

import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { PROXY_SECRET_HEADER } from "../src/lib/client-ip.js";

const DIAG_ROUTES = ["/api/v1/health/ip", "/__sec1d_ip_probe"] as const;
const DUMMY_DIAG_TOKEN =
  "1111111122222222333333334444444455555555666666667777777788888888";
const DUMMY_PROXY_SECRET =
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const ALLOWED_SPOOF_IP = "203.0.113.99";
const EXPECTED_KEYS = [
  "path",
  "nodeEnv",
  "trustProxyHops",
  "proxySecretConfigured",
  "proxySecretHeaderCount",
  "proxyAuth",
  "xffHopCount",
  "clientIpPresent",
  "clientIpFamily",
  "reqIpFamily",
  "clientIpTag",
  "reqIpTag",
  "matchesSpoof",
  "xffContainsSpoof",
].sort();

const originalNodeEnv = env.NODE_ENV;
const originalProxySecret = env.PROXY_TRUST_SECRET;
const originalDiagToken = env.DIAG_TOKEN;

function hmacTag(token: string, ip: string): string {
  return createHmac("sha256", token).update(`sec1d:${ip}`).digest("hex");
}

function assertFailClosed404(res: {
  status: number;
  body: unknown;
  headers: Record<string, unknown>;
}): void {
  expect(res.status).toBe(404);
  expect(res.body).toEqual({ success: false, message: "Route not found" });
  expect(res.headers["www-authenticate"]).toBeUndefined();
  expect(res.headers["ratelimit-limit"]).toBeUndefined();
  expect(res.headers["ratelimit-remaining"]).toBeUndefined();
}

async function sendRawDuplicateHeaderRequest(
  path: string,
  headers: Array<[string, string]>
): Promise<{ status: number; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        setHost: true,
      });
      for (const [k, v] of headers) {
        req.appendHeader(k, v);
      }
      req.on("response", (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk) => {
          parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<string, unknown>,
            headers: res.headers,
          });
        });
      });
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

beforeEach(() => {
  chunks.length = 0;
});

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
  env.PROXY_TRUST_SECRET = originalProxySecret;
  env.DIAG_TOKEN = originalDiagToken;
});

describe("SEC-1d-add diagnostic IP routes", () => {
  for (const routePath of DIAG_ROUTES) {
    describe(routePath, () => {
      it("fails closed with 404 when DIAG_TOKEN is unconfigured", async () => {
        env.DIAG_TOKEN = undefined;

        const res = await request(app)
          .get(routePath)
          .set("X-Diag-Token", DUMMY_DIAG_TOKEN);

        assertFailClosed404(res);
      });

      it("fails closed with 404 on missing, wrong, comma-split, and duplicate X-Diag-Token", async () => {
        env.DIAG_TOKEN = DUMMY_DIAG_TOKEN;

        const missing = await request(app).get(routePath);
        assertFailClosed404(missing);

        const wrong = await request(app)
          .get(routePath)
          .set("X-Diag-Token", "0".repeat(64));
        assertFailClosed404(wrong);

        const commaSplit = await request(app)
          .get(routePath)
          .set("X-Diag-Token", `${DUMMY_DIAG_TOKEN},${DUMMY_DIAG_TOKEN}`);
        assertFailClosed404(commaSplit);

        const dup = await sendRawDuplicateHeaderRequest(routePath, [
          ["X-Diag-Token", DUMMY_DIAG_TOKEN],
          ["X-Diag-Token", DUMMY_DIAG_TOKEN],
        ]);
        assertFailClosed404(dup);
      });

      it("returns sanitized HMAC payload with no-store, no raw IPs, and no secret echoes", async () => {
        env.DIAG_TOKEN = DUMMY_DIAG_TOKEN;
        env.PROXY_TRUST_SECRET = DUMMY_PROXY_SECRET;

        const res = await request(app)
          .get(routePath)
          .set("X-Diag-Token", DUMMY_DIAG_TOKEN);

        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["ratelimit-limit"]).toBeUndefined();
        expect(Object.keys(res.body).sort()).toEqual(EXPECTED_KEYS);
        expect(res.body.matchesCaller).toBeUndefined();
        expect(res.body.reqIpMatchesCaller).toBeUndefined();
        expect(res.body.familyMatch).toBeUndefined();
        expect(res.body.path).toBe(routePath);
        expect(res.body.proxyAuth).toBe(false);
        expect(res.body.proxySecretHeaderCount).toBe(0);
        expect(res.body.matchesSpoof).toBeNull();
        expect(res.body.xffContainsSpoof).toBeNull();

        const serializedBody = JSON.stringify(res.body);
        const serializedHeaders = JSON.stringify(res.headers);
        for (const forbidden of [
          DUMMY_DIAG_TOKEN,
          DUMMY_PROXY_SECRET,
          "127.0.0.1",
          "::1",
          ALLOWED_SPOOF_IP,
        ]) {
          expect(serializedBody).not.toContain(forbidden);
          expect(serializedHeaders).not.toContain(forbidden);
        }
      });

      it("enforces strict spoof query contract under Express 5 simple parser", async () => {
        env.DIAG_TOKEN = DUMMY_DIAG_TOKEN;

        const unauthInvalid = await request(app).get(`${routePath}?spoof=198.51.100.1`);
        assertFailClosed404(unauthInvalid);

        const unauthBracket = await request(app).get(`${routePath}?spoof[x]=1`);
        assertFailClosed404(unauthBracket);

        const badQueries = [
          `${routePath}?spoof=198.51.100.1`,
          `${routePath}?spoof=`,
          `${routePath}?spoof=${ALLOWED_SPOOF_IP}&spoof=${ALLOWED_SPOOF_IP}`,
          `${routePath}?spoof[x]=1`,
          `${routePath}?spoof[]=${ALLOWED_SPOOF_IP}`,
          `${routePath}?spoof=${ALLOWED_SPOOF_IP}&spoof[x]=1`,
        ];

        for (const badQuery of badQueries) {
          const res = await request(app)
            .get(badQuery)
            .set("X-Diag-Token", DUMMY_DIAG_TOKEN);
          expect(res.status).toBe(400);
          expect(res.headers["cache-control"]).toBe("no-store");
          expect(res.headers["ratelimit-limit"]).toBeUndefined();
          expect(res.body).toEqual({
            success: false,
            message: "Invalid spoof parameter",
          });
          expect(JSON.stringify(res.body)).not.toContain("198.51.100.1");
          expect(JSON.stringify(res.body)).not.toContain(ALLOWED_SPOOF_IP);
        }

        const validSpoof = await request(app)
          .get(`${routePath}?spoof=${ALLOWED_SPOOF_IP}`)
          .set("X-Diag-Token", DUMMY_DIAG_TOKEN);
        expect(validSpoof.status).toBe(200);
        expect(validSpoof.headers["cache-control"]).toBe("no-store");
        expect(validSpoof.body.matchesSpoof).toBe(false);
        expect(validSpoof.body.xffContainsSpoof).toBe(false);
      });

      it("verifies authenticated 4-hop extraction and rejects duplicate proxy secret headers", async () => {
        env.NODE_ENV = "production";
        env.DIAG_TOKEN = DUMMY_DIAG_TOKEN;
        env.PROXY_TRUST_SECRET = DUMMY_PROXY_SECRET;

        const callerIp = "198.51.100.77";
        const xff = `${ALLOWED_SPOOF_IP}, ${callerIp}, 198.51.100.2, 198.51.100.3, 198.51.100.4`;

        // Note: app.get("trust proxy") reflects boot-time NODE_ENV (1 in test),
        // while hasValidProxySecret evaluates env dynamically per request.
        const authRes = await request(app)
          .get(`${routePath}?spoof=${ALLOWED_SPOOF_IP}`)
          .set("X-Diag-Token", DUMMY_DIAG_TOKEN)
          .set(PROXY_SECRET_HEADER, DUMMY_PROXY_SECRET)
          .set("X-Forwarded-For", xff);

        expect(authRes.status).toBe(200);
        expect(authRes.body.proxySecretHeaderCount).toBe(1);
        expect(authRes.body.proxyAuth).toBe(true);
        expect(authRes.body.xffHopCount).toBe(5);
        expect(authRes.body.clientIpFamily).toBe(4);
        expect(authRes.body.clientIpTag).toBe(hmacTag(DUMMY_DIAG_TOKEN, callerIp));
        expect(authRes.body.matchesSpoof).toBe(false);
        expect(authRes.body.xffContainsSpoof).toBe(true);
        expect(JSON.stringify(authRes.body)).not.toContain(callerIp);
        expect(JSON.stringify(authRes.body)).not.toContain(ALLOWED_SPOOF_IP);

        const dupSecret = await sendRawDuplicateHeaderRequest(routePath, [
          ["X-Diag-Token", DUMMY_DIAG_TOKEN],
          [PROXY_SECRET_HEADER, DUMMY_PROXY_SECRET],
          [PROXY_SECRET_HEADER, DUMMY_PROXY_SECRET],
          ["X-Forwarded-For", xff],
        ]);
        expect(dupSecret.status).toBe(200);
        expect(dupSecret.body.proxySecretHeaderCount).toBe(2);
        expect(dupSecret.body.proxyAuth).toBe(false);
      });

      it("redacts both x-diag-token and x-shortlynk-proxy-secret in pinoHttp logs", async () => {
        env.NODE_ENV = "production";
        env.DIAG_TOKEN = DUMMY_DIAG_TOKEN;
        env.PROXY_TRUST_SECRET = DUMMY_PROXY_SECRET;

        const res = await request(app)
          .get(routePath)
          .set("X-Diag-Token", DUMMY_DIAG_TOKEN)
          .set(PROXY_SECRET_HEADER, DUMMY_PROXY_SECRET);

        expect(res.status).toBe(200);
        expect(JSON.stringify(res.headers)).not.toContain(DUMMY_DIAG_TOKEN);
        expect(JSON.stringify(res.headers)).not.toContain(DUMMY_PROXY_SECRET);
        expect(JSON.stringify(res.body)).not.toContain(DUMMY_DIAG_TOKEN);
        expect(JSON.stringify(res.body)).not.toContain(DUMMY_PROXY_SECRET);

        const combined = chunks.join("");
        expect(combined).not.toContain(DUMMY_DIAG_TOKEN);
        expect(combined).not.toContain(DUMMY_PROXY_SECRET);

        const parsedLogs = combined
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { req?: { headers?: Record<string, unknown> } });

        const reqLog = parsedLogs.find((entry) => entry.req?.headers);
        expect(reqLog?.req?.headers?.["x-diag-token"]).toBe("[Redacted]");
        expect(reqLog?.req?.headers?.["x-shortlynk-proxy-secret"]).toBe("[Redacted]");
      });
    });
  }
});
