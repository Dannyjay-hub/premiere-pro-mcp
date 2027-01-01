import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../helpers/temp-dir.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
vi.mock("../../src/tools/export-recovery.js", () => ({ recoverableExport: async (script: string, options: unknown) => (await import("../../src/bridge/file-bridge.js")).sendCommand(script, options as never) }));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getExportTools } from "../../src/tools/export.js";
import { resetExportJobs } from "../../src/tools/export-job-store.js";
import { HEVC_SCRIPTING_NOTE, isHevcPresetText } from "../../src/tools/hevc-preset.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

afterAll(cleanupTempDirs);
const send = vi.mocked(sendCommand);
const tools = getExportTools({ tempDir: "/tmp/hevc", timeoutMs: 5000 });
const folder = makeTempDir("hevc-preset-");
const preset = (name: string, type: string) => {
  const path = join(folder, name);
  writeFileSync(path, `<PremiereData><ExporterFileType>${type}</ExporterFileType></PremiereData>`);
  return path;
};
const hevc = preset("HD 720p.epr", "1212503619");
const h264 = preset("H264.epr", "1211250228");
const rejected = { success: false, error: "Premiere did not write /out/a.mp4 (Error: -1).", data: { mutationOutcome: "not_applied", timelineChanged: false, exported: false } };
type Result = { success: boolean; error?: string; data?: Record<string, unknown> };

beforeEach(() => { vi.clearAllMocks(); resetExportJobs(); });

describe("HEVC presets", () => {
  it("recognises the format from the preset's file type, not its name", () => {
    expect(isHevcPresetText("<ExporterFileType> 1212503619 </ExporterFileType>")).toBe(true);
    expect(isHevcPresetText("<PresetName>HEVC 1212503619</PresetName><ExporterFileType>1211250228</ExporterFileType>")).toBe(false);
  });

  it("explains the live 26.5.2 rejection and still reports it as not applied", async () => {
    send.mockResolvedValue(rejected);
    const result = await tools.export_sequence.handler({ output_path: "/out/a.mp4", preset_path: hevc }) as Result;
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: false, error: `${rejected.error} ${HEVC_SCRIPTING_NOTE}`, data: { ...rejected.data, reason: "HEVC_NOT_SCRIPTABLE" } });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "export_sequence").outcome).toBe("not_applied");
  });

  it.each([
    ["an H.264 preset", h264, rejected],
    ["a failure before the export", hevc, { success: false, error: "Output folder does not exist", data: { mutationOutcome: "not_applied", timelineChanged: false } }],
    ["an unknown outcome", hevc, { success: false, error: "timed out", data: { mutationOutcome: "unknown", exported: false } }],
  ])("keeps the original error for %s", async (_label, preset_path, failure) => {
    send.mockResolvedValue(failure);
    expect(await tools.export_sequence.handler({ output_path: "/out/a.mp4", preset_path })).toEqual(failure);
  });

  const accepted = { accepted: true, outcome: "committed_unverified", jobId: "7", ameJobId: "ame-7", outputPath: join(folder, "a.mp4") };
  const handoffs: Array<[string, (preset_path: string) => Promise<unknown>]> = [
    ["add_to_render_queue", (preset_path) => tools.add_to_render_queue.handler({ output_path: join(folder, "a.mp4"), preset_path })],
    ["export_sequence_job_start", (preset_path) => tools.export_sequence_job_start.handler({ output_path: join(folder, "a.mp4"), preset_path })],
    ["encode_project_item", (preset_path) => tools.encode_project_item.handler({ item_id: "a", output_path: "/out/a.mp4", preset_path })],
    ["encode_file", (preset_path) => tools.encode_file.handler({ input_path: "/in/a.mov", output_path: "/out/a.mp4", preset_path })],
    ["manage_proxies create", (preset_path) => tools.manage_proxies.handler({ item_id: "a", action: "create", output_path: "/out/a.mp4", preset_path })],
  ];
  it.each(handoffs)("%s warns that Media Encoder will reject an accepted HEVC job", async (_name, run) => {
    send.mockResolvedValue({ success: true, data: accepted });
    expect(await run(hevc)).toMatchObject({ success: true, data: { warnings: [expect.stringContaining(HEVC_SCRIPTING_NOTE)] } });
    expect((await run(h264) as Result).data).not.toHaveProperty("warnings");
  });

  it.each(handoffs)("%s explains a refused queue request, and nothing else", async (_name, run) => {
    send.mockResolvedValue({ success: false, error: "Adobe Media Encoder did not queue the export." });
    expect((await run(hevc) as Result).error).toContain(HEVC_SCRIPTING_NOTE);
    send.mockResolvedValue({ success: false, error: "Item not found" });
    expect((await run(hevc) as Result).error).toBe("Item not found");
  });

  it("keeps warnings the host already returned", async () => {
    send.mockResolvedValue({ success: true, data: { ...accepted, warnings: ["first"] } });
    expect((await handoffs[0][1](hevc) as Result).data?.warnings).toEqual(["first", expect.stringContaining(HEVC_SCRIPTING_NOTE)]);
  });

  it("explains Media Encoder's \"Preset unsupported\" in the job status", async () => {
    send.mockResolvedValue({ success: true, data: { ...accepted, presetUsed: hevc } });
    const started = await tools.export_sequence_job_start.handler({ output_path: join(folder, "b.mp4"), preset_path: hevc }) as Result;
    send.mockResolvedValue({ success: true, data: { eventStore: "present", eventsBound: true, tracked: true, state: "error", error: "Preset unsupported", updatedAt: 1 } });
    const status = await tools.get_export_job_status.handler({ job_id: String(started.data?.jobId), stability_window_ms: 250 }) as Result;
    expect(status.data).toMatchObject({ status: "failed", reason: expect.stringMatching(/Preset unsupported.*HEVC/) });
  });

  it("warns when a preset is validated or listed", async () => {
    send.mockResolvedValue({ success: true, data: { outputExtension: "mp4" } });
    expect(await tools.validate_export_preset.handler({ preset_path: hevc })).toMatchObject({ success: true, data: { warnings: [HEVC_SCRIPTING_NOTE] } });
    expect((await tools.validate_export_preset.handler({ preset_path: h264 }) as Result).data).not.toHaveProperty("warnings");
    send.mockResolvedValue({ success: true, data: { presets: [{ name: "HD 720p", path: hevc, format: "4A454646_48455643" }, { name: "H264", path: h264, format: "4E49434B_48323634" }] } });
    const listed = await getTrackTargetingTools({ tempDir: "/tmp/hevc", timeoutMs: 5000 }).get_encoder_presets.handler({});
    const presets = (listed as unknown as { data: { presets: Array<Record<string, unknown>> } }).data.presets;
    expect(presets[0].warning).toBe(HEVC_SCRIPTING_NOTE);
    expect(presets[1]).not.toHaveProperty("warning");
  });
});
