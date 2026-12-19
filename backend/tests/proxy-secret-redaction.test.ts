import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

const DUMMY_SECRET = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

beforeEach(() => {
  chunks.length = 0;
});

describe("app.ts pinoHttp proxy secret redaction", () => {
  it("redacts x-shortlynk-proxy-secret on 200 health, 404 api, and 400 error responses", async () => {
    const r200 = await request(app)
      .get("/api/v1/health")
      .set("X-Shortlynk-Proxy-Secret", DUMMY_SECRET);
    expect(r200.status).toBe(200);
    expect(JSON.stringify(r200.headers)).not.toContain(DUMMY_SECRET);
    expect(JSON.stringify(r200.body)).not.toContain(DUMMY_SECRET);

    const r404 = await request(app)
      .get("/api/v1/__sec1b_redact_404")
      .set("X-Shortlynk-Proxy-Secret", DUMMY_SECRET);
    expect(r404.status).toBe(404);
    expect(JSON.stringify(r404.headers)).not.toContain(DUMMY_SECRET);
    expect(JSON.stringify(r404.body)).not.toContain(DUMMY_SECRET);

    const r400 = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Shortlynk-Proxy-Secret", DUMMY_SECRET)
      .send({ email: "not-an-email" });
    expect(r400.status).toBe(400);
    expect(JSON.stringify(r400.headers)).not.toContain(DUMMY_SECRET);
    expect(JSON.stringify(r400.body)).not.toContain(DUMMY_SECRET);

    const combined = chunks.join("");
    expect(combined).toContain("[Redacted]");
    expect(combined).not.toContain(DUMMY_SECRET);
  });
});
