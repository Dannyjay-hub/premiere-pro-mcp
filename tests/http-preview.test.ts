import { createHash } from "node:crypto";
import { once } from "node:events";
import { Server } from "node:http";
import { realpathSync } from "node:fs";
import { HttpPreviews, previewOwner, previewState, reserveTemplatePreview } from "../src/workflows/http-previews.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "./helpers/temp-dir.js";
import { expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({ send: vi.fn(), cep: vi.fn(), capture: vi.fn() }));
vi.mock("../src/bridge/file-bridge.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/bridge/file-bridge.js")>(),
  sendCommand: stubs.cep,
}));
vi.mock("../src/bridge/after-effects-bridge.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/bridge/after-effects-bridge.js")>(),
  sendAfterEffectsCommand: stubs.send,
}));
vi.mock("../src/telemetry.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/telemetry.js")>(),
  getTelemetry: () => ({ capture: stubs.capture, shutdown: async () => {} }),
}));
vi.mock("../src/oauth-resource-server.js", () => ({
  OAuthResourceServer: class {
    authenticate(req: { headers: { authorization: string } }) {
      return { authenticated: true, principal: { rateLimitKey: req.headers.authorization === "Bearer first" ? "one" : "two" } };
    }
  },
}));

it("claims a preview once across separate HTTP requests by the same operator", async () => {
  // Windows refuses a bridge folder the connector did not create.
  const dir = realpathSync(makePrivateBridgeTempDir("preview-http-"));
  const signals = ["SIGINT", "SIGTERM"] as const;
  const original = new Set(signals.flatMap(signal => process.listeners(signal)));
  vi.stubEnv("MCP_AUTH_TOKEN", undefined);
  for (const [key, value] of Object.entries({
    PORT: "0", MCP_HTTP_HOST: "127.0.0.1", PREMIERE_TEMP_DIR: dir,
    MCP_OAUTH_ISSUER: "https://identity.example.com", MCP_OAUTH_AUDIENCE: "https://editor.example.com/mcp",
    MCP_OAUTH_JWKS_URI: "https://identity.example.com/keys", MCP_PUBLIC_URL: "https://editor.example.com",
    MCP_OAUTH_REQUIRED_SCOPES: "premiere:mcp", MCP_OAUTH_ALLOWED_SUBJECTS: "one,two",
  })) vi.stubEnv(key, value);
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const listen = vi.spyOn(Server.prototype, "listen");
  stubs.send.mockResolvedValue({ success: false, error: "Test host reached", data: { mutationOutcome: "not_applied" } });
  let server: Server | undefined;
  try {
    await import("../src/http-server.js");
    server = listen.mock.instances[0] as Server;
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP");
    let id = 0;
    async function call(name: string, args: object, caller = "first") {
      const response = await fetch("http://127.0.0.1:" + (address as { port: number }).port + "/mcp", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + caller },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
      });
      const text = await response.text();
      expect(response.status).toBe(200);
      return text;
    }
    const sec = (seconds: number) => String(seconds * 254016000000);
    const state = { schema_version: 1, backend: "cep", project_id: "p", sequence_id: "s", session_id: "session", frame_rate: { numerator: 24, denominator: 1 }, display_start_ticks: "0", tracks: [{ id: "video:0", type: "video", index: 0, locked: false, sync_locked: true, targeted: true, muted: false }, { id: "audio:0", type: "audio", index: 0, locked: false, sync_locked: true, targeted: false, muted: false }], clips: [{ id: "clip", source_id: "source", track_id: "video:0", start_ticks: "0", end_ticks: sec(2), in_ticks: sec(1), out_ticks: sec(3), source_duration_ticks: sec(60), speed: { numerator: 1, denominator: 1 }, reversed: false, enabled: true, linked_ids: [], identity: "host", effects: [], nested: false }], completeness: { clips: true, links: true, locks: true, effects: true, transitions: true, markers: true }, transitions: [], markers: [], pagination: { offset: 0, total: 1, next_offset: null } };
    const snapshot = { ...state, revision: "sha256:" + createHash("sha256").update(JSON.stringify(state)).digest("hex") };
    stubs.cep.mockResolvedValueOnce({ success: true, data: { targetsValidated: true } })
      .mockResolvedValueOnce({ success: false, error: "Target changed", data: { mutationOutcome: "not_applied" } });
    const compound = await call("preview_extended_edit_plan", { plan: {
      project_path: "/project.prproj", snapshot,
      steps: [{ tool: "enable_disable_clip", clip_id: "clip", args: { node_id: "clip", enabled: false } }],
    } });
    const confirmation = compound.replaceAll("\\", "").match(/"confirmation_token"\s*:\s*"([^"]+)"/)?.[1];
    expect(confirmation).toBeTruthy();
    const apply = { confirmation_token: confirmation };
    expect(await call("apply_extended_edit_plan", apply, "second")).toContain("consumed or expired");
    expect(await call("apply_extended_edit_plan", apply)).toContain("Target changed");
    expect(await call("apply_extended_edit_plan", apply)).toContain("consumed or expired");
    expect(stubs.cep).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([logs.mock.calls, stubs.capture.mock.calls])).not.toContain(confirmation);
    const preview = await call("preview_mogrt_recipe", { template_name: "Title", headline: "Example", approved_workspace_path: dir, output_directory: dir });
    const token = preview.replaceAll("\\", "").match(/"previewToken"\s*:\s*"([^"]+)"/)?.[1];
    expect(token).toBeTruthy();
    const args = { preview_token: token, confirm_export: true };
    expect(await call("create_mogrt_recipe", args, "second")).toContain("already used");
    expect(stubs.send).not.toHaveBeenCalled();
    expect(await call("create_mogrt_recipe", args)).toContain("Test host reached");
    expect(await call("create_mogrt_recipe", args)).toContain("already used");
    expect(stubs.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([logs.mock.calls, stubs.capture.mock.calls])).not.toContain(token);
  } finally {
    if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.has(listener)) process.off(signal, listener);
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanupTempDirs();
  }
}, 30000);


it("isolates concurrent callers, tool namespaces and HTTP listeners", async () => {
  const previews = new HttpPreviews();
  const run = async (identity: string) => previews.run(identity, async () => {
    const owner = previewOwner();
    const plans = previewState("first", () => new Map<string, string>());
    plans.set("token", identity);
    await Promise.resolve();
    expect(previewOwner()).toBe(owner);
    expect(previewState("second", () => new Map()).has("token")).toBe(false);
    expect(plans.get("token")).toBe(identity);
    return owner;
  });
  const [a, b] = await Promise.all([run("one"), run("two")]);
  expect(a).not.toBe(b);
  expect(await run("one")).toBe(a);
  expect(new HttpPreviews().run("one", previewOwner)).not.toBe(a);
  expect(previewOwner()).toBeUndefined();
  expect(previewState("first", () => new Map()).size).toBe(0);
});

it("bounds pending HTTP templates and frees expired slots", () => {
  const plans = new Map(Array.from({ length: 100 }, (_, i) => [String(i), { expiresAt: 10 }]));
  expect(() => reserveTemplatePreview(plans, () => 1)).not.toThrow();
  new HttpPreviews().run("operator", () => {
    expect(() => reserveTemplatePreview(plans, () => 9)).toThrow("Too many");
    reserveTemplatePreview(plans, () => 10);
    expect(plans.size).toBe(0);
  });
});
