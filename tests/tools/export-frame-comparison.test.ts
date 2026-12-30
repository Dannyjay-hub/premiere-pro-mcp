import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { getExportTools } from "../../src/tools/export.js";
import { compareExportWithMaster, summarizePsnr, type FrameComparisonRunner } from "../../src/tools/export-frame-comparison.js";

const root = mkdtempSync(join(tmpdir(), "integrity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const master = join(root, "master 'quoted'.mkv"), delivery = join(root, "delivery.mkv");
writeFileSync(master, "master"); writeFileSync(delivery, "delivery");
const metadata = (overrides = {}) => JSON.stringify({ format: { duration: "0.4" }, streams: [{ width: 64, height: 64, avg_frame_rate: "25/1", ...overrides }], frames: Array.from({ length: 10 }, (_, i) => ({ best_effort_timestamp_time: String(i / 25) })) });
const runner = (): FrameComparisonRunner => vi.fn(async (program, command) => ({ stdout: program === "ffprobe" ? metadata() : command.includes("-version") ? "ffmpeg" : Array.from({ length: 10 }, (_, i) => `n:${i + 1} mse_avg:1 psnr_y:${i === 3 ? 27 : 49} psnr_u:50`).join("\n") }));

describe("export frame comparison", () => {
  it("reports the injected frame, zero-based timestamp and bounded summary", async () => {
    const result = await compareExportWithMaster(delivery, master, runner());
    expect(result).toMatchObject({ passed: false, comparisonPerformed: true, medianYPsnrDb: 49, minimumYPsnrDb: 27, outlierCount: 1, outliers: [{ frameNumber: 3, timestampSeconds: 0.12, yPsnrDb: 27 }] });
  });
  it("handles exact matches without serializing infinity", () => {
    const result = summarizePsnr("n:1 psnr_y:inf\nn:2 psnr_y:inf", 2, 25, 8, 50);
    expect(result).toMatchObject({ medianYPsnrDb: null, medianIsInfinite: true, outlierCount: 0, infiniteMedianBaselineDb: 100 });
  });
  it("bounds outliers while retaining their count", () => {
    const text = [20, 20, 20, 50, 50, 50, 50].map((n, i) => `n:${i + 1} psnr_y:${n}`).join("\n");
    expect(summarizePsnr(text, 7, 25, 8, 1)).toMatchObject({ outlierCount: 3, outliersTruncated: true, outliers: [{ frameNumber: 0, timestampSeconds: 0, yPsnrDb: 20 }] });
  });
  it.each(["n:1 psnr_y:NaN\nn:2 psnr_y:40", "n:2 psnr_y:40\nn:3 psnr_y:40", "n:1 psnr_y:40"])("refuses incomplete or malformed metrics %s", text => {
    expect(() => summarizePsnr(text, 2, 25, 8, 50)).toThrow();
  });
  it("refuses dimension mismatch without running comparison", async () => {
    const run = vi.fn<FrameComparisonRunner>(async (program, command) => ({ stdout: program === "ffprobe" ? command.includes(realpathSync(master)) ? metadata({ width: 128 }) : metadata() : "version" }));
    expect(await compareExportWithMaster(delivery, master, run)).toMatchObject({ passed: false, comparisonPerformed: false, mismatches: ["dimensions"] });
    expect(run).toHaveBeenCalledTimes(3);
  });
  it("refuses variable timing instead of resampling it", async () => {
    const data = JSON.parse(metadata()); data.frames[3].best_effort_timestamp_time = "0.13";
    await expect(compareExportWithMaster(delivery, master, async () => ({ stdout: JSON.stringify(data) }))).rejects.toThrow("Variable");
  });
  it("passes quoted paths as one argument without a shell", async () => {
    const run = vi.fn(runner()); await compareExportWithMaster(delivery, master, run);
    expect(run.mock.calls.at(-1)?.[1]).toContain(realpathSync(master));
    expect(run.mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 300000, maxBuffer: 16777216 });
  });
  it("refuses the same file, a relative path and an empty file before a subprocess", async () => {
    const run = vi.fn(runner()), empty = join(root, "empty.mkv"); writeFileSync(empty, "");
    await expect(compareExportWithMaster(master, master, run)).rejects.toThrow("distinct");
    await expect(compareExportWithMaster("delivery.mkv", master, run)).rejects.toThrow("absolute");
    await expect(compareExportWithMaster(empty, master, run)).rejects.toThrow("nonempty");
    expect(run).not.toHaveBeenCalled();
  });
  it("ignores a dip that is still too good to see", () => {
    const text = [52, 52, 44, 52].map((n, i) => `n:${i + 1} psnr_y:${n}`).join("\n");
    expect(summarizePsnr(text, 4, 25)).toMatchObject({ outlierCount: 0, outlierThresholdDb: 40 });
  });
  it("reports missing ffmpeg clearly", async () => {
    await expect(compareExportWithMaster(delivery, master, async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); })).rejects.toThrow("installed on PATH");
  });
  it("detects input changes during decoding", async () => {
    const run = runner();
    await expect(compareExportWithMaster(delivery, master, async (program, command, options) => {
      const result = await run(program, command, options);
      if (command.includes("-filter_complex")) writeFileSync(delivery, "changed input");
      return result;
    })).rejects.toThrow("changed during");
  });
});

let haveDecoders = true;
try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); execFileSync("ffprobe", ["-version"], { stdio: "ignore" }); } catch { haveDecoders = false; }
it.skipIf(!haveDecoders)("detects a duplicated frame in real locally encoded clips", async () => {
  const reference = join(root, "reference.mkv"), clean = join(root, "clean.mkv"), corrupt = join(root, "corrupt.mkv");
  const ffmpeg = (command: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...command], { timeout: 30000 });
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=1", "-c:v", "ffv1", reference]);
  ffmpeg(["-i", reference, "-c:v", "libx264", "-crf", "12", clean]);
  ffmpeg(["-i", reference, "-vf", "shuffleframes=0 1 2 2 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24", "-c:v", "libx264", "-crf", "12", corrupt]);
  expect(await compareExportWithMaster(clean, reference)).toMatchObject({ passed: true, comparisonPerformed: true });
  const verify = getExportTools({}).verify_delivery_file.handler;
  expect(await verify({ output_path: clean, reference_master_path: reference })).toMatchObject({ success: true, data: { valid: true, frameComparison: { passed: true } } });
  expect(await verify({ output_path: corrupt, reference_master_path: reference })).toMatchObject({ success: true, data: { valid: false, frameComparison: { passed: false, outliers: expect.arrayContaining([expect.objectContaining({ frameNumber: 3 })]) } } });
}, 60000);

it("asks for a lost export to be reconciled before it is compared", async () => {
  expect(await getExportTools({}).verify_delivery_file.handler({ output_path: delivery, reference_master_path: master, export_recovery_id: "x" })).toMatchObject({ success: false, error: expect.stringContaining("separate call") });
});
