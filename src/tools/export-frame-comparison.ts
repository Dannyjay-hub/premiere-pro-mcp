import { execFile } from "node:child_process";
import { statSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const INPUT = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mxf,avi,mpegts,mpegvideo"];
/** Frames at or above this luma PSNR look the same as the master, however good the rest is. */
export const VISIBLE_DIFFERENCE_DB = 40;
/** How far below the median a frame must fall to stand out. */
const DROP_FROM_MEDIAN_DB = 8;
const OUTLIER_LIMIT = 50;
export type FrameComparisonRunner = (program: string, args: string[], options: { timeout: number; maxBuffer: number; windowsHide: true }) => Promise<{ stdout: string }>;
const runDefault: FrameComparisonRunner = async (program, args, options) => execute(program, args, options);

function inputPath(value: string) {
  if (typeof value !== "string" || value.length > 4096 || !isAbsolute(value) || value.includes("\0")) throw new Error("Input paths must be absolute local file paths of at most 4096 characters");
  const path = realpathSync(value), stat = statSync(path);
  if (!stat.isFile() || stat.size < 1 || stat.size > 16 * 1024 ** 3) throw new Error("Inputs must be nonempty regular files of at most 16 GiB");
  return { path, stat };
}

function rate(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,9}\/\d{1,9}$/.test(value)) throw new Error("Missing or invalid rational frame rate");
  const [n, d] = value.split("/").map(Number), fps = n / d;
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) throw new Error("Frame rate must be 1 through 120 fps");
  return fps;
}

async function probe(path: string, run: FrameComparisonRunner) {
  const result = await run("ffprobe", ["-v", "error", ...INPUT, "-select_streams", "v:0", "-show_frames", "-show_entries", "format=duration:stream=width,height,avg_frame_rate:frame=best_effort_timestamp_time", "-of", "json", path], { timeout: 120_000, maxBuffer: 8 * 1024 ** 2, windowsHide: true });
  const data = JSON.parse(result.stdout), stream = data.streams?.[0];
  const fps = rate(stream?.avg_frame_rate), frames = data.frames;
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 36_000) throw new Error("Each input must decode to 2 through 36000 video frames");
  const duration = Number(data.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 600) throw new Error("Input duration must be at most 600 seconds");
  if (![stream.width, stream.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 8192)) throw new Error("Invalid video dimensions");
  const start = Number(frames[0].best_effort_timestamp_time);
  if (!Number.isFinite(start)) throw new Error("Missing frame timestamp");
  for (let i = 0; i < frames.length; i++) {
    const time = Number(frames[i].best_effort_timestamp_time);
    if (!Number.isFinite(time) || Math.abs(time - start - i / fps) > 0.001 / fps + 0.000002) throw new Error("Variable or unreadable frame timing: constant-frame-rate inputs are required");
  }
  return { width: stream.width as number, height: stream.height as number, fps, frameRate: stream.avg_frame_rate as string, frames: frames.length, durationSeconds: duration };
}

export function summarizePsnr(text: string, frameCount: number, fps: number, drop = DROP_FROM_MEDIAN_DB, limit = OUTLIER_LIMIT) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length !== frameCount) throw new Error("PSNR output did not cover every aligned frame");
  const values = lines.map((line, i) => {
    const match = /^n:(\d+)\s.*?\bpsnr_y:(inf|\d+(?:\.\d+)?)(?:\s|$)/.exec(line);
    if (!match || Number(match[1]) !== i + 1) throw new Error("Malformed or incomplete per-frame PSNR output");
    return match[2] === "inf" ? Infinity : Number(match[2]);
  });
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const baseline = Number.isFinite(median) ? median : 100;
  // A clean encode of flat title cards can dip 8 dB and still be invisible (44 dB, live).
  const threshold = Math.min(baseline - drop, VISIBLE_DIFFERENCE_DB);
  const all = values.flatMap((value, frame) => value < threshold ? [{ frameNumber: frame, timestampSeconds: frame / fps, yPsnrDb: value }] : []);
  return { medianYPsnrDb: Number.isFinite(median) ? median : null, medianIsInfinite: !Number.isFinite(median), minimumYPsnrDb: Number.isFinite(sorted[0]) ? sorted[0] : null, minimumIsInfinite: !Number.isFinite(sorted[0]), outlierThresholdDb: threshold, infiniteMedianBaselineDb: Number.isFinite(median) ? null : 100, outlierCount: all.length, outliers: all.slice(0, limit), outliersTruncated: all.length > limit, frameNumbering: "zero_based" };
}

/** Compare every decoded frame of an export with a master of the same sequence range. */
export async function compareExportWithMaster(deliveryPath: string, masterPath: string, run: FrameComparisonRunner = runDefault) {
  const delivery = inputPath(deliveryPath), master = inputPath(masterPath);
  if (delivery.path === master.path || (delivery.stat.dev === master.stat.dev && delivery.stat.ino === master.stat.ino)) throw new Error("Delivery and master must be distinct files");
  let deliveryInfo, masterInfo;
  try {
    await run("ffmpeg", ["-version"], { timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true });
    deliveryInfo = await probe(delivery.path, run); masterInfo = await probe(master.path, run);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("ffmpeg and ffprobe must be installed on PATH to compare an export with a master");
    throw error;
  }
  const mismatches: string[] = [];
  if (deliveryInfo.frames !== masterInfo.frames) mismatches.push("frame_count");
  if (Math.abs(deliveryInfo.fps - masterInfo.fps) > 1e-9) mismatches.push("frame_rate");
  if (deliveryInfo.width !== masterInfo.width || deliveryInfo.height !== masterInfo.height) mismatches.push("dimensions");
  if (Math.abs(deliveryInfo.durationSeconds - masterInfo.durationSeconds) > 0.5 / masterInfo.fps) mismatches.push("duration");
  const common = { delivery: deliveryInfo, master: masterInfo, mismatches, fileSizeBytes: { delivery: delivery.stat.size, master: master.stat.size }, fileSizeDifferenceBytes: delivery.stat.size - master.stat.size, verificationBoundary: "decoded_luma_frame_comparison_only", hostVerified: false, audioCompared: false };
  if (mismatches.length) return { ...common, passed: false, comparisonPerformed: false };
  const result = await run("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", ...INPUT, "-i", delivery.path, ...INPUT, "-i", master.path, "-filter_complex_threads", "1", "-filter_complex", "[0:v:0]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p[d];[1:v:0]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p[m];[d][m]psnr=stats_file=-:shortest=1:repeatlast=0", "-an", "-fps_mode", "passthrough", "-f", "null", "-"], { timeout: 300_000, maxBuffer: 16 * 1024 ** 2, windowsHide: true });
  const summary = summarizePsnr(result.stdout, masterInfo.frames, masterInfo.fps);
  for (const file of [delivery, master]) {
    const after = statSync(file.path);
    if (after.size !== file.stat.size || after.mtimeMs !== file.stat.mtimeMs || after.ino !== file.stat.ino || after.ctimeMs !== file.stat.ctimeMs) throw new Error("Input changed during comparison");
  }
  return { ...common, ...summary, passed: summary.outlierCount === 0, comparisonPerformed: true, pixelComparison: "8_bit_yuv420p_luma; not HDR, chroma, audio, render lineage or creative approval", alignment: "first decoded frame; equal CFR, frame count and dimensions required; no automatic offset or rate conversion" };
}
