import http from "http";
import net from "net";
import request from "supertest";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";

function sendRawHttpRequest(
  path: string,
  headerLines: Array<[string, string]>
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    let settled = false;

    const finish = (err: Error | null, result?: { status: number; body: unknown }) => {
      if (settled) {
        return;
      }
      settled = true;
      server.close(() => {
        if (err) {
          reject(err);
        } else {
          resolve(result!);
        }
      });
    };

    server.on("error", (err) => finish(err));

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        finish(new Error("Expected ephemeral TCP port"));
        return;
      }

      const socket = net.createConnection({
        host: "127.0.0.1",
        port: address.port,
      });

      const chunks: Buffer[] = [];

      socket.on("error", (err) => finish(err));

      socket.on("connect", () => {
        const serializedHeaders = headerLines
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("");
        const payload =
          `GET ${path} HTTP/1.0\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Connection: close\r\n` +
          serializedHeaders +
          `\r\n`;
        socket.write(payload);
      });

      socket.on("data", (chunk: Buffer) => chunks.push(chunk));

      socket.on("end", () => {
        const rawResponse = Buffer.concat(chunks).toString("utf8");
        const separatorIndex = rawResponse.indexOf("\r\n\r\n");
        if (separatorIndex === -1) {
          finish(new Error(`Malformed HTTP response: ${rawResponse}`));
          return;
        }

        const headerSection = rawResponse.slice(0, separatorIndex);
        const bodySection = rawResponse.slice(separatorIndex + 4);
        const statusLine = headerSection.split("\r\n")[0] ?? "";
        const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
        if (!statusMatch) {
          finish(new Error(`Missing HTTP status line: ${statusLine}`));
          return;
        }

        const status = Number(statusMatch[1]);
        try {
          const body: unknown = JSON.parse(bodySection);
          finish(null, { status, body });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          finish(
            new Error(
              `Failed to parse JSON response (status ${status}): ${bodySection} (${reason})`
            )
          );
        }
      });
    });
  });
}

describe("Proxy Chain Diagnostic API (GET /api/v1/health/ip)", () => {
  const originalDiagToken = env.DIAG_TOKEN;
  const validToken = "test-token-at-least-16-chars";

  beforeEach(() => {
    env.DIAG_TOKEN = validToken;
  });

  afterEach(() => {
    env.DIAG_TOKEN = originalDiagToken;
  });

  it("returns 404 when DIAG_TOKEN is unset even with a matching header", async () => {
    env.DIAG_TOKEN = undefined;

    const response = await request(app)
      .get("/api/v1/health/ip")
      .set("X-Diag-Token", validToken);

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      success: false,
      message: "Route not found",
    });
    expect(response.headers["www-authenticate"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBeUndefined();
  });

  it("returns 404 without WWW-Authenticate or no-store when X-Diag-Token is missing", async () => {
    const response = await request(app).get("/api/v1/health/ip");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      success: false,
      message: "Route not found",
    });
    expect(response.headers["www-authenticate"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBeUndefined();
  });

  it("returns 404 when X-Diag-Token is wrong with same byte length", async () => {
    const wrongSameLength = "test-token-at-least-16-charz";
    expect(Buffer.byteLength(wrongSameLength, "utf8")).toBe(
      Buffer.byteLength(validToken, "utf8")
    );

    const response = await request(app)
      .get("/api/v1/health/ip")
      .set("X-Diag-Token", wrongSameLength);

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      success: false,
      message: "Route not found",
    });
    expect(response.headers["www-authenticate"]).toBeUndefined();
  });

  it("returns 404 without 500 RangeError when X-Diag-Token has different byte length", async () => {
    const shortRes = await request(app)
      .get("/api/v1/health/ip")
      .set("X-Diag-Token", "short-token");

    expect(shortRes.status).toBe(404);
    expect(shortRes.body).toEqual({
      success: false,
      message: "Route not found",
    });

    const longRes = await request(app)
      .get("/api/v1/health/ip")
      .set("X-Diag-Token", `${validToken}-extra`);

    expect(longRes.status).toBe(404);
    expect(longRes.body).toEqual({
      success: false,
      message: "Route not found",
    });
  });

  it("returns 404 when duplicate X-Diag-Token headers are sent on the wire", async () => {
    const identicalDup = await sendRawHttpRequest("/api/v1/health/ip", [
      ["x-diag-token", validToken],
      ["x-diag-token", validToken],
    ]);
    expect(identicalDup.status).toBe(404);
    expect(identicalDup.body).toEqual({
      success: false,
      message: "Route not found",
    });

    const mixedCaseDup = await sendRawHttpRequest("/api/v1/health/ip", [
      ["X-Diag-Token", validToken],
      ["x-diag-token", validToken],
    ]);
    expect(mixedCaseDup.status).toBe(404);
    expect(mixedCaseDup.body).toEqual({
      success: false,
      message: "Route not found",
    });

    const mismatchedDup = await sendRawHttpRequest("/api/v1/health/ip", [
      ["X-Diag-Token", validToken],
      ["x-diag-token", "wrong-token-value"],
    ]);
    expect(mismatchedDup.status).toBe(404);
    expect(mismatchedDup.body).toEqual({
      success: false,
      message: "Route not found",
    });

    const splitPartA = "diag-token-part-1";
    const splitPartB = "diag-token-part-2";
    const commaJoinedToken = `${splitPartA}, ${splitPartB}`;
    env.DIAG_TOKEN = commaJoinedToken;

    const singleCommaHeader = await sendRawHttpRequest("/api/v1/health/ip", [
      ["X-Diag-Token", commaJoinedToken],
    ]);
    expect(singleCommaHeader.status).toBe(200);

    const commaSplitDup = await sendRawHttpRequest("/api/v1/health/ip", [
      ["X-Diag-Token", splitPartA],
      ["x-diag-token", splitPartB],
    ]);
    expect(commaSplitDup.status).toBe(404);
    expect(commaSplitDup.body).toEqual({
      success: false,
      message: "Route not found",
    });
  });

  it("returns 200, no-store, expected payload shape, and no token leak when valid X-Diag-Token is supplied", async () => {
    const response = await request(app)
      .get("/api/v1/health/ip")
      .set("X-DIAG-TOKEN", validToken)
      .set("X-Forwarded-For", "198.51.100.10, 203.0.113.20")
      .set("X-Real-IP", "198.51.100.10")
      .set("X-Vercel-Forwarded-For", "198.51.100.10")
      .set("CF-Connecting-IP", "203.0.113.20")
      .set("True-Client-IP", "203.0.113.20");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(typeof response.body.ip === "string" || response.body.ip === null).toBe(true);
    expect(Array.isArray(response.body.ips)).toBe(true);
    expect(response.body.forwardedFor).toBe("198.51.100.10, 203.0.113.20");
    expect(
      typeof response.body.remoteAddress === "string" ||
        response.body.remoteAddress === null
    ).toBe(true);
    expect(response.body.edgeHeaders).toEqual({
      xRealIp: "198.51.100.10",
      xVercelForwardedFor: "198.51.100.10",
      cfConnectingIp: "203.0.113.20",
      trueClientIp: "203.0.113.20",
    });

    expect(JSON.stringify(response.body)).not.toContain(validToken);
    expect(JSON.stringify(response.headers)).not.toContain(validToken);
  });

  it("returns null for absent forwarded and edge headers on 200", async () => {
    const response = await request(app)
      .get("/api/v1/health/ip")
      .set("X-Diag-Token", validToken);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.forwardedFor).toBeNull();
    expect(response.body.edgeHeaders).toEqual({
      xRealIp: null,
      xVercelForwardedFor: null,
      cfConnectingIp: null,
      trueClientIp: null,
    });
    expect(JSON.stringify(response.body)).not.toContain(validToken);
  });

  it("leaves trust proxy unchanged at 1 in test env and preserves 1-hop extraction", async () => {
    expect(app.get("trust proxy")).toBe(env.NODE_ENV === "production" ? 2 : 1);

    const response = await request(app)
      .get("/api/v1/health/ip")
      .set("X-Diag-Token", validToken)
      .set("X-Forwarded-For", "198.51.100.10, 203.0.113.20");

    expect(response.status).toBe(200);
    expect(response.body.ip).toBe("203.0.113.20");
    expect(response.body.ips).toEqual(["203.0.113.20"]);
  });
});
