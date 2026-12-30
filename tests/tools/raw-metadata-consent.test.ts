import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { expect, it, vi } from "vitest";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getInspectionTools } from "../../src/tools/inspection.js";

const time = { ticks: "0", seconds: 0 };

it.each([
  ["get_project_item_info", { item_id: "item" }],
  ["get_full_clip_info", { node_id: "clip" }],
] as const)("%s never reads or returns a raw metadata packet", async (name, args) => {
  const packet = vi.fn(() => "<x:xmpmeta>private@example.test SERIAL-1</x:xmpmeta>");
  const item = { nodeId: "item", name: "Interview", type: 1, treePath: "\\Scratch\\Interview", getMediaPath: () => "/media/a.mov",
    isOffline: () => false, getProjectMetadata: packet, getXMPMetadata: packet, getInPoint: () => time, getOutPoint: () => time };
  const clip = { nodeId: "clip", name: "Interview", projectItem: item, start: time, end: time, duration: time, inPoint: time, outPoint: time, components: { numItems: 0 } };
  const video = { numTracks: 1, 0: { name: "V1", clips: { numItems: 1, 0: clip }, transitions: { numItems: 0 } } };
  const app = { project: { rootItem: { children: { numItems: 1, 0: item } }, activeSequence: { videoTracks: video, audioTracks: { numTracks: 0 } } } };
  vi.mocked(sendCommand).mockImplementation(async (script) => {
    parse(String(script), { ecmaVersion: 3, allowReserved: "never" });
    return JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app })));
  });
  const result = await getInspectionTools({} as never)[name].handler(args as never);
  expect(result, JSON.stringify(result)).toMatchObject({ success: true });
  expect(JSON.stringify(result)).toContain("Interview");
  expect(JSON.stringify(result)).not.toMatch(/SERIAL-1|xmpmeta/);
  expect(packet).not.toHaveBeenCalled();
});
