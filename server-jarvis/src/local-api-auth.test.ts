import { describe, expect, test } from "bun:test";
import { protectLocalApi } from "./local-api-auth";

describe("protectLocalApi CORS preflight", () => {
  test("allows PUT from the existing WebView origins without widening headers or origins", async () => {
    const protectedRoute = protectLocalApi("server-token", async () => Response.json({ ok: true }));
    const request = (origin: string, method: string) => protectedRoute(new Request("http://127.0.0.1/harness/manifests/example", {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": "content-type, authorization",
      },
    }), "/harness/manifests/example");

    for (const origin of ["http://localhost:5173", "http://tauri.localhost"]) {
      const response = await request(origin, "PUT");
      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET, POST, PUT, OPTIONS");
      expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type, Authorization");
    }

    expect((await request("http://localhost:5174", "PUT")).status).toBe(403);
    const patchPreflight = await request("http://tauri.localhost", "PATCH");
    expect(patchPreflight.headers.get("Access-Control-Allow-Methods")).not.toContain("PATCH");
  });
});
