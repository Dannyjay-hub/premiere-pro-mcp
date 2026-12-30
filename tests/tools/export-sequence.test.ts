vi.mock("../../src/tools/export-recovery.js", () => ({ recoverableExport: async (script: string, options: unknown) => (await import("../../src/bridge/file-bridge.js")).sendCommand(script, options as never) }));
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../helpers/temp-dir.js";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/tools/media-evidence.js", () => ({probeMediaDurationSeconds: vi.fn()}));
vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  sendRawCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { probeMediaDurationSeconds } from "../../src/tools/media-evidence.js";
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getExportTools } from "../../src/tools/export.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

afterAll(cleanupTempDirs);

const mockedSendCommand = vi.mocked(sendCommand);
const tools = getExportTools({ tempDir: "/tmp/export-seq", timeoutMs: 5000 } as BridgeOptions);
type Result = { success: boolean; error?: string; data?: Record<string, unknown> };
// Refusals before exportAsMediaDirect must say so; otherwise the dispatched
// command's receipt is unknown and every later edit is locked.
const notApplied = { mutationOutcome: "not_applied", timelineChanged: false };

beforeEach(() => vi.clearAllMocks());

/** QuickTime-folder preset: Premiere reports ".mov" and writes a MOV whatever the path says (live 25.2). */
function host(options: { writes?: boolean; marks?: [number, number]; workArea?: [number | string, number | string] | "disabled" | "missing"; enabledState?: unknown; missingEnabled?: boolean; enabledThrows?: boolean; sequenceEnd?: string; returns?: unknown; existing?: string[]; missingFolder?: boolean } = {}) {
  vi.mocked(probeMediaDurationSeconds).mockImplementation(async () => options.marks ? options.marks[1] - options.marks[0] : Array.isArray(options.workArea) ? Number(options.workArea[1])-Number(options.workArea[0]) : 121.6);
  const written: string[] = [];
  const modes: number[] = [];
  // Files on disk: path -> [size, mtime]. A pre-existing file starts at 2048 bytes.
  const disk = new Map<string, [number, number]>((options.existing ?? []).map((path) => [path, [2048, 1000]]));
  let clock = 2000;
  const seq: Record<string, unknown> = {
    timebase: String(254016000000 / 25),
    end: options.sequenceEnd ?? String(121.6 * 254016000000),
    getInPoint: () => options.marks?.[0] ?? 0,
    getOutPoint: () => options.marks?.[1] ?? 121.6,
    getExportFileExtension: () => ".mov",
    exportAsMediaDirect: (path: string, _preset: string, mode: number) => {
      modes.push(mode);
      if (options.writes !== false) { written.push(path); disk.set(path, [4096, clock++]); }
      return options.returns ?? "";
    },
  };
  if (options.workArea !== "missing") {
    const enabled = options.workArea !== "disabled";
    const bounds = Array.isArray(options.workArea) ? options.workArea : [0, 121.6];
    if (!options.missingEnabled) seq.isWorkAreaEnabled = () => { if (options.enabledThrows) throw new Error("unreadable"); return "enabledState" in options ? options.enabledState : enabled; };
    seq.getWorkAreaInPoint = () => bounds[0];
    seq.getWorkAreaOutPoint = () => bounds[1];
  }
  function File(this: { fsName: string; exists: boolean; length: number; modified: { getTime: () => number } | null; parent: { exists: boolean; fsName: string } | null }, path: string) {
    this.fsName = path;
    this.parent = options.missingFolder ? { exists: false, fsName: path.substring(0, path.lastIndexOf("/")) } : null;
    const entry = disk.get(path);
    this.exists = !!entry;
    this.length = entry ? entry[0] : 0;
    this.modified = entry ? { getTime: () => entry[1] } : null;
  }
  mockedSendCommand.mockImplementation(async (script: string) =>
    JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: seq }, encoder: { ENCODE_ENTIRE: 0, ENCODE_IN_TO_OUT: 1, ENCODE_WORKAREA: 2 } }, File }))));
  return Object.assign(written, { modes });
}

const preset = join(makeTempDir("epr-"), "H264 Match Source - High bitrate.epr");
writeFileSync(preset, "<PremiereData><ExporterFileType>1299148630</ExporterFileType></PremiereData>");

describe("export_sequence", () => {
  it("marks a missing default H.264 preset as not applied before rendering", async () => {
    const render = vi.fn();
    mockedSendCommand.mockImplementation(async (script: string) =>
      JSON.parse(String(runInNewContext(script, {
        app: { project: { activeSequence: { exportAsMediaDirect: render } } },
        __findH264Preset: () => null,
        __error: (error: string, data?: unknown) => JSON.stringify({ success: false, error, data }),
      }))));
    const result = await tools.export_sequence.handler({ output_path: "/out/final.mp4" });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("default H.264 preset"), data: notApplied });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "export_sequence").outcome).toBe("not_applied");
    expect(render).not.toHaveBeenCalled();
  });

  it.each(["C:/Exports/final", "C:/Exports/final.mp4"])("passes native paths to Windows direct export for %s", async (outputPath) => {
    vi.mocked(probeMediaDurationSeconds).mockResolvedValue(24);
    const nativePreset = "C:\\Presets\\H264.epr";
    const nativeOutput = "C:\\Exports\\final.mp4";
    const extension = vi.fn((path: string) => path === nativePreset ? "mp4" : undefined);
    let written = false;
    const render = vi.fn((output: string, preset: string) => {
      written = output === nativeOutput && preset === nativePreset;
      return written;
    });
    function File(this: { fsName: string; exists: boolean; length: number; modified: null }, path: string) {
      // Model ExtendScript accepting URI paths while native Premiere requires fsName.
      this.fsName = path === preset ? nativePreset : path.replace(/\//g, "\\");
      this.exists = written && this.fsName === nativeOutput;
      this.length = this.exists ? 4096 : 0;
      this.modified = null;
    }
    mockedSendCommand.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(
      `${getHelpersSource()}\n${script}`,
      { File, app: { project: { activeSequence: { timebase: String(254016000000 / 25), end: String(24 * 254016000000), getExportFileExtension: extension, exportAsMediaDirect: render } }, encoder: { ENCODE_ENTIRE: 0 } } },
    ))));

    await expect(tools.export_sequence.handler({ output_path: outputPath, preset_path: preset })).resolves.toMatchObject({
      success: true,
      data: { outputPath: nativeOutput, presetUsed: nativePreset, extension: "mp4", verified: true, sizeBytes: 4096 },
    });
    expect(extension).toHaveBeenCalledWith(nativePreset);
    expect(render).toHaveBeenCalledWith(nativeOutput, nativePreset, 0);
  });

  it("refuses a .mp4 path for a preset that writes .mov (live: mislabeled QuickTime file)", async () => {
    const written = host();
    const result = await tools.export_sequence.handler({ output_path: "/out/full.mp4", preset_path: preset }) as Result;
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("writes .mov files but output_path ends in .mp4"), data: notApplied });
    // Live 26.5.2: before this was tagged, the refusal locked recovery as unknown.
    expect(mutationReceipt(false, result.data, { dispatched: true }, "export_sequence").outcome).toBe("not_applied");
    expect([...written]).toEqual([]);
  });

  it("adds the preset's extension when the path has none and verifies the file", async () => {
    host();
    await expect(tools.export_sequence.handler({ output_path: "/out/full", preset_path: preset })).resolves.toMatchObject({
      success: true,
      data: { outputPath: "/out/full.mov", extension: "mov", verified: true, sizeBytes: 4096 },
    });
  });

  it("refuses a missing output folder as not applied before rendering", async () => {
    // Live 26.5.2: exportAsMediaDirect failed with "OutputFilePath is in a folder that doesn't exist!",
    // after dispatch, so the outcome was unknown and further edits were locked.
    const written = host({ missingFolder: true });
    await expect(tools.export_sequence.handler({ output_path: "/missing/full.mov", preset_path: preset })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("Output folder does not exist: /missing"),
      data: { mutationOutcome: "not_applied", timelineChanged: false },
    });
    expect(written).toHaveLength(0);
    expect(written.modes).toEqual([]);
  });

  it("fails when Premiere writes nothing", async () => {
    host({ writes: false });
    await expect(tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset })).resolves.toMatchObject({ success: false, error: expect.stringContaining("did not write") });
  });

  it.each([
    ["an error string", "Error: -1", undefined],
    ["false", false, undefined],
    ["an error string with an untouched existing file", "Error: -1", ["/out/full.mov"]],
  ])("reports a failed export as not applied when the host returns %s and writes nothing", async (_label, returns, existing) => {
    // Live 26.5.2: HEVC presets returned "Error: -1" without a file, and the
    // unknown outcome locked every later edit.
    host({ writes: false, returns, existing });
    const result = await tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset, overwrite: true }) as Result;
    expect(result).toMatchObject({ success: false, data: { ...notApplied, exported: false } });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "export_sequence").outcome).toBe("not_applied");
  });

  it.each([
    ["reports success but no file appears", { writes: false, returns: "No Error" }],
    ["reports an error after changing the output file", { returns: "Error: -1", existing: ["/out/full.mov"] }],
  ])("does not claim not_applied when the host %s", async (_label, options) => {
    host(options);
    const result = await tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset, overwrite: true }) as Result;
    expect(result.data?.mutationOutcome).not.toBe("not_applied");
  });

  it("renders the in/out range and reports its expected duration (live: 24.4-34.9 s welcome)", async () => {
    const written = host({ marks: [24.4, 34.9] });
    await expect(tools.export_sequence.handler({ output_path: "/out/welcome.mov", preset_path: preset, range: "in_to_out" })).resolves.toMatchObject({
      success: true,
      data: { range: "in_to_out", rangeStartSeconds: 24.4, expectedDurationSeconds: 10.5 },
    });
    expect(written.modes).toEqual([1]);
  });

  it("refuses in_to_out without marks instead of rendering the whole sequence", async () => {
    const written = host();
    await expect(tools.export_sequence.handler({ output_path: "/out/welcome.mov", preset_path: preset, range: "in_to_out" })).resolves.toMatchObject({ success: false, error: expect.stringContaining("needs sequence in/out points"), data: notApplied });
    expect(written.modes).toEqual([]);
  });

  it("renders a partial work area and reports its expected duration", async () => {
    const written = host({ workArea: [24.4, 34.9] });
    await expect(tools.export_sequence.handler({ output_path: "/out/welcome.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({
      success: true,
      data: { range: "work_area", rangeStartSeconds: 24.4, expectedDurationSeconds: 10.5, verified: true },
    });
    expect(written.modes).toEqual([2]);
  });

  it("refuses work_area when the bar is disabled instead of rendering the whole sequence", async () => {
    const written = host({ workArea: "disabled" });
    await expect(tools.export_sequence.handler({ output_path: "/out/welcome.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("needs the work area enabled"),
      data: notApplied,
    });
    expect(written.modes).toEqual([]);
  });

  it("refuses work_area when the bar spans the whole sequence", async () => {
    const written = host({ workArea: [0, 121.6] });
    await expect(tools.export_sequence.handler({ output_path: "/out/welcome.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("needs a work area around part of the sequence"),
      data: notApplied,
    });
    expect(written.modes).toEqual([]);
  });

  it("refuses work_area when the host cannot read the bar", async () => {
    const written = host({ workArea: "missing" });
    await expect(tools.export_sequence.handler({ output_path: "/out/welcome.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/needs (?:a work area|the work area enabled)|getWorkAreaInPoint/),
    });
    expect(written.modes).toEqual([]);
  });

  it.each([
    { missingEnabled: true }, { enabledState: 1 }, { enabledState: "true" }, { enabledState: null }, { enabledThrows: true },
  ])("refuses unverified enabled state %j with valid partial bounds", async (option) => {
    const written = host({ workArea: [20, 30], ...option });
    await expect(tools.export_sequence.handler({ output_path: "/out/partial.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({ success: false });
    expect(written.modes).toEqual([]);
  });

  it.each<[number, number]>([[-5, 200], [-1, 30], [20, 122], [30, 20], [20, Infinity], [NaN, 30]])("refuses out-of-bounds work area %s..%s", async (start, end) => {
    const written = host({ workArea: [start, end] });
    await expect(tools.export_sequence.handler({ output_path: "/out/partial.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({ success: false });
    expect(written.modes).toEqual([]);
  });

  it.each<[number | string, number | string]>([["20bad", 30], [20, "30bad"], ["", 30]])("refuses malformed work-area bounds %s..%s", async (start, end) => {
    const written = host({ workArea: [start, end] });
    await expect(tools.export_sequence.handler({ output_path: "/out/partial.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({ success: false });
    expect(written.modes).toEqual([]);
  });

  it.each(["NaN", "Infinity", "", "-1", "30888345600000garbage"])("refuses work area with invalid sequence end %s", async (sequenceEnd) => {
    const written = host({ workArea: [20, 30], sequenceEnd });
    await expect(tools.export_sequence.handler({ output_path: "/out/partial.mov", preset_path: preset, range: "work_area" })).resolves.toMatchObject({ success: false });
    expect(written.modes).toEqual([]);
  });

  it("fails when Premiere returns false, even if a file appears (#647)", async () => {
    host({ returns: false });
    await expect(tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Premiere rejected the sequence export") });
  });

  it("refuses an output_path that already exists, so a stale file cannot pass as the render", async () => {
    const written = host({ existing: ["/out/full.mov"] });
    await expect(tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset })).resolves.toMatchObject({ success: false, error: expect.stringContaining("already exists"), data: notApplied });
    expect(written.modes).toEqual([]);
  });

  it("with overwrite, fails when the existing file was not replaced", async () => {
    host({ existing: ["/out/full.mov"], writes: false });
    await expect(tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset, overwrite: true })).resolves.toMatchObject({ success: false, error: expect.stringContaining("was not replaced") });
  });

  it("with overwrite, verifies the replaced file", async () => {
    host({ existing: ["/out/full.mov"] });
    await expect(tools.export_sequence.handler({ output_path: "/out/full.mov", preset_path: preset, overwrite: true })).resolves.toMatchObject({ success: true, data: { replacedExistingFile: true, sizeBytes: 4096, verified: true } });
  });
});

describe("export_sequence video_encoder", () => {
  const PERFORMANCE = "ADBEMPEGVideoEncodingPerformanceParam";
  const block = (id: string, value: string) => `<ExporterParam ObjectID="1"><ParamValue>${value}</ParamValue><ParamIdentifier>${id}</ParamIdentifier></ExporterParam>`;
  const h264 = join(makeTempDir("epr-h264-"), "Match Source.epr");
  const original = `<PremiereData><ExporterFileType>1211250228</ExporterFileType>${block(PERFORMANCE, "1")}${block(`${PERFORMANCE}UserSelected`, "-1")}</PremiereData>`;
  writeFileSync(h264, original);
  const written = { outputPath: "/out/a.mp4", expectedDurationSeconds: 10, frameDurationSeconds: 0.04 };
  beforeEach(() => vi.mocked(probeMediaDurationSeconds).mockResolvedValue(10));
  const presetIn = (script: string) => /var presetPath = "([^"]*)"/.exec(script)?.[1]?.replace(/\\\\/g, "\\") ?? "";
  const reply = (result: unknown) => {
    const seen: { path: string; text: string }[] = [];
    mockedSendCommand.mockImplementation(async (script: string) => {
      const path = presetIn(script);
      if (!path) return { success: true, data: { presetPath: h264 } };
      seen.push({ path, text: readFileSync(path, "utf8") });
      return result as never;
    });
    return seen;
  };
  const run = (args: Record<string, unknown>) => tools.export_sequence.handler({ output_path: "/out/a.mp4", ...args } as never) as Promise<Result>;

  it("exports with a software copy, names the original preset and removes the copy", async () => {
    const seen = reply({ success: true, data: { ...written, presetUsed: "copy" } });
    const result = await run({ preset_path: h264, video_encoder: "software" });
    expect(result).toMatchObject({ success: true, data: { videoEncoder: "software", presetUsed: h264 } });
    expect(seen).toHaveLength(1);
    expect(seen[0].path).not.toBe(h264);
    expect(basename(seen[0].path)).toBe("Match Source.epr");
    expect(seen[0].text).toContain(block(`${PERFORMANCE}UserSelected`, "1"));
    expect(existsSync(dirname(seen[0].path))).toBe(false);
    expect(readFileSync(h264, "utf8")).toBe(original);
  });
  it("finds Premiere's default H.264 preset when none is given", async () => {
    const seen = reply({ success: true, data: written });
    expect(await run({ video_encoder: "software" })).toMatchObject({ success: true, data: { presetUsed: h264 } });
    expect(seen).toHaveLength(1);
  });
  it.each([[undefined], ["auto"]])("leaves the preset alone for %s", async (video_encoder) => {
    const seen = reply({ success: true, data: { ...written, presetUsed: h264 } });
    const result = await run({ preset_path: h264, video_encoder });
    expect(seen.map((entry) => entry.path)).toEqual([h264]);
    expect(result.data).not.toHaveProperty("videoEncoder");
  });
  it("keeps the copy when the outcome is unknown and removes it after a refusal", async () => {
    const lost = reply({ success: false, error: "timed out", data: { mutationOutcome: "unknown" } });
    expect((await run({ preset_path: h264, video_encoder: "software" })).success).toBe(false);
    expect(existsSync(lost[0].path)).toBe(true);
    const refused = reply({ success: false, error: "no", data: { mutationOutcome: "not_applied" } });
    await run({ preset_path: h264, video_encoder: "software" });
    expect(existsSync(refused[0].path)).toBe(false);
  });
  it.each([
    ["another format", { preset_path: preset, video_encoder: "software" }, "H.264 preset"],
    ["an unknown value", { preset_path: h264, video_encoder: "hardware" }, "auto or software"],
  ])("refuses %s before sending anything", async (_name, args, message) => {
    expect(await run(args)).toMatchObject({ success: false, error: expect.stringContaining(message), data: { mutationOutcome: "not_applied" } });
    expect(mockedSendCommand).not.toHaveBeenCalled();
  });
  it("reports a missing default preset and a failed lookup as not applied", async () => {
    mockedSendCommand.mockResolvedValueOnce({ success: true, data: { presetPath: "" } });
    expect(await run({ video_encoder: "software" })).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
    mockedSendCommand.mockResolvedValueOnce({ success: false, error: "offline" });
    expect(await run({ video_encoder: "software" })).toMatchObject({ success: false, error: "offline", data: { mutationOutcome: "not_applied" } });
  });
});
