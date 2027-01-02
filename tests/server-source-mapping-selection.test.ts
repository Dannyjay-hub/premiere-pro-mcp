import { afterEach, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
vi.mock("../src/bridge/file-bridge.js", async original => ({ ...await original<typeof import("../src/bridge/file-bridge.js")>(), sendCommand: vi.fn() }));
import { sendCommand } from "../src/bridge/file-bridge.js";
import { createServer } from "../src/server.js";
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
it.each(["full", "compact"] as const)("keeps selected source mapping available in %s schemas", async schemaProfile => {
  vi.stubEnv("PREMIERE_CONTEXT_BACKEND", "memory");
  vi.stubEnv("PREMIERE_MCP_CAPABILITIES", "filesystem");
  const server = createServer({}, { schemaProfile, toolList: "map_edit_ranges_to_source", telemetry: { enabled: false, capture() {}, async shutdown() {} } });
  const client = new Client({ name: "mapping-selection", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  try {
    const { tools } = await client.listTools();
    expect(tools.some(t => t.name === "map_edit_ranges_to_source")).toBe(true);
    expect(tools.some(t => t.name === "move_clip")).toBe(false);
    const result = await client.callTool({ name: "map_edit_ranges_to_source", arguments: { path: "/not-present/mapping-selection.xml", source_media: "/scratch/media.mov", ranges: [{start_seconds: 0, end_seconds: 1}] } });
    expect(result.structuredContent).toMatchObject({ ok: false });
    expect(sendCommand).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
});
