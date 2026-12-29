import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { expect, it, vi } from "vitest";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { getEditorRequestTools } from "../../src/tools/editor-requests.js";
import { getMarkerTools } from "../../src/tools/markers.js";
import { getUtilityTools } from "../../src/tools/utility.js";
import { getProjectTools } from "../../src/tools/project.js";
import { getExportTools } from "../../src/tools/export.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { getTimelineTools } from "../../src/tools/timeline.js";

type Reply = { success: boolean; error?: string; data?: Record<string, unknown> };

vi.mock("../../src/bridge/file-bridge.js", async original => ({
  ...await original<typeof import("../../src/bridge/file-bridge.js")>(), sendCommand: vi.fn(),
}));
const tools = { ...getTrackTargetingTools({}), ...getEditorRequestTools({}), ...getMarkerTools({}),
  ...getUtilityTools({}), ...getProjectTools({}) };

async function run(name: keyof typeof tools, args: Record<string, unknown>, scale = false) {
  const writes = vi.fn(() => true);
  const empty = { numTracks: 0 };
  const markers = { createMarker: writes, deleteMarker: writes, getFirstMarker: () => ({ start: { ticks: "0" } }), getNextMarker: () => null };
  const activeSequence = { name: "Cut", timebase: "10160640000", markers, videoTracks: empty, audioTracks: empty };
  const app = { project: { activeSequence }, setScratchDiskPath: writes };
  function Folder(path: string) { return Object.assign(Object.create(Folder.prototype), { exists: path === "/present" }); }
  const properties = scale ? { numItems: 2, 1: { displayName: "Uniform Scale", getValue: () => true }, 0: { displayName: "Scale", setValue: writes, getValue: () => 20 } } : { numItems: 0 };
  const clip = { components: { numItems: 1, 0: { displayName: "Motion", properties } } };
  vi.mocked(sendCommand).mockImplementationOnce(async script => {
    parse(script, { ecmaVersion: 3 });
    const setup = "__getCurrentActiveSequence = function () { return app.project.activeSequence; }; __findClip = function () { return { clip: clip }; }; __findProjectItem = function () { return item; };";
    return JSON.parse(String(runInNewContext(getHelpersSource() + "\n" + setup + "\n" + script,
      { $: "time_seconds" in args && args.time_seconds === 1e300 ? { global: {} } : undefined, app, Folder, ScratchDiskType: {}, clip, item: { getMarkers: () => markers } })));
  });
  const result = await runWithUndoTracking(true, () => tools[name].handler(args as never));
  expect(result.success).toBe(false);
  return { writes, receipt: mutationReceipt(false, result.data, { dispatched: true }, name), error: result.error };
}

const cases = [
  ["batch_enable_disable", { enabled: false, target: "selected" }, "No clips matched"],
  ["batch_enable_disable", { enabled: false, target: "track", track_index: 99 }, "Track index"],
  ["export_sequence_edl", { track_index: 99 }, "does not exist"],
  ["set_scratch_disk_path", { scratch_disk_type: "capturedVideo", path: '/missing/"quoted"' }, "folder does not exist"],
  ["set_project_scratch_disk", { captured_audio: "/missing" }, "folder does not exist"],
  ["add_marker_to_project_item", { item_id: "source", time_seconds: 1e300 }, "finite tick"],
  ["add_marker_to_project_item", { item_id: "source", time_seconds: 1 }, "marker undo barrier"],
  ["update_marker", { time_seconds: 0, name: "New" }, "marker undo barrier"],
  ["set_clip_scale", { node_id: "clip", scale: 80 }, "no Scale"],
] as const;

it.each(cases)("reports a clean preflight failure for %s (%j)", async (name, args, message) => {
  const { writes, receipt, error } = await run(name, args);
  expect(error).toContain(message);
  expect(writes).not.toHaveBeenCalled();
  expect(receipt.outcome).toBe("not_applied");
});

it("keeps uncertainty after a scale setter or a previous scratch path", async () => {
  for (const result of [
    await run("set_clip_scale", { node_id: "clip", scale: 80 }, true),
    await run("set_project_scratch_disk", { captured_video: "/present", captured_audio: "/missing" }),
  ]) {
    expect(result.writes).toHaveBeenCalledOnce();
    expect(result.receipt.outcome).toBe("unknown");
  }
});

it.each(["export_frame", "capture_frame"] as const)("%s without an open sequence is not applied", async (name) => {
  vi.mocked(sendCommand).mockImplementationOnce(async script => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`,
    { app: { enableQE() {}, project: { activeSequence: null } }, qe: { project: {} } }))));
  const result = await runWithUndoTracking(true, () => getExportTools({})[name].handler({ output_path: "/out/frame.png" } as never)) as Reply;
  expect(result).toMatchObject({ success: false, error: expect.stringContaining("No active sequence") });
  expect(mutationReceipt(false, result.data, { dispatched: true }, name).outcome).toBe("not_applied");
});

it.each([
  ["slip_edit", { projectId: "p", sequenceId: "s", mediaPath: "" }, "Physical media duration"],
  ["slip_edit", { mediaPath: "/media/a.mov" }, "identities could not be read"],
  ["trim_clip", { projectId: "p", sequenceId: "s", mediaPath: "" }, "Physical media duration"],
  ["trim_clip", { mediaPath: "/media/a.mov" }, "identities could not be read"],
] as const)("%s that stops after reading the clip is not applied: %j", async (name, evidence, message) => {
  vi.mocked(sendCommand).mockReset();
  vi.mocked(sendCommand).mockResolvedValue({ success: true, data: evidence });
  const handler = name === "slip_edit"
    ? () => getAdvancedTools({}).slip_edit.handler({ node_id: "clip", offset_seconds: 1 } as never)
    : () => getTimelineTools({}).trim_clip.handler({ node_id: "clip", new_out_seconds: 5 } as never);
  const result = await runWithUndoTracking(true, handler) as Reply;
  expect(result).toMatchObject({ success: false, error: expect.stringContaining(message) });
  expect(sendCommand).toHaveBeenCalledTimes(1);
  expect(mutationReceipt(false, result.data, { dispatched: true }, name).outcome).toBe("not_applied");
});
