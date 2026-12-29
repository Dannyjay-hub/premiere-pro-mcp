import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Adobe's Match Source and Adobe Stock H.264 presets store the encoder choice in two
 * parameters; its YouTube, Vimeo and similar presets store none. The shipped presets leave
 * UserSelected at -1, which lets Premiere pick hardware encoding whatever the other
 * one says. Live on 26.5.2 (Apple M5), only 1 in both switched to software encoding: the
 * system hardware encoder went idle and the stream structure changed. HEVC presets hold the
 * same parameters but could not be exported there, so they are refused rather than guessed at.
 */
const H264_FILE_TYPE = "1211250228";
const PERFORMANCE = "ADBEMPEGVideoEncodingPerformanceParam";
const USER_SELECTED = `${PERFORMANCE}UserSelected`;
const SOFTWARE = "1";

function parameterBlock(xml: string, identifier: string): { start: number; end: number } | null {
  const at = xml.indexOf(`<ParamIdentifier>${identifier}</ParamIdentifier>`);
  if (at < 0) return null;
  const start = xml.lastIndexOf("<ExporterParam ", at);
  const end = xml.indexOf("</ExporterParam>", at);
  return start < 0 || end < 0 ? null : { start, end };
}

function withValue(xml: string, identifier: string, value: string): string | null {
  const block = parameterBlock(xml, identifier);
  if (!block) return null;
  const text = xml.slice(block.start, block.end);
  if (/<ParamIsDisabled>\s*true\s*<\/ParamIsDisabled>/.test(text)) return null;
  const next = text.replace(/<ParamValue>[^<]*<\/ParamValue>/, `<ParamValue>${value}</ParamValue>`);
  if (!next.includes(`<ParamValue>${value}</ParamValue>`)) return null;
  return xml.slice(0, block.start) + next + xml.slice(block.end);
}

/** The preset text with software encoding selected, or null when the preset has no encoder choice. */
export function softwareEncodingPresetText(xml: string): string | null {
  if (!new RegExp(`<ExporterFileType>\\s*${H264_FILE_TYPE}\\s*</ExporterFileType>`).test(xml)) return null;
  const performance = withValue(xml, PERFORMANCE, SOFTWARE);
  return performance === null ? null : withValue(performance, USER_SELECTED, SOFTWARE);
}

/** Write a private software-encoding copy of a preset. The original is never changed. */
export function writeSoftwareEncodingPreset(xml: string, sourcePath: string): { path: string; remove: () => void } {
  const text = softwareEncodingPresetText(xml);
  if (text === null) {
    throw new Error(`video_encoder "software" needs an H.264 preset that stores an encoder choice; ${basename(sourcePath)} does not. Use a Match Source High or Medium bitrate preset or one saved from Premiere, or omit video_encoder. Nothing was exported.`);
  }
  const directory = mkdtempSync(join(tmpdir(), "premiere-mcp-preset-"));
  const remove = () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* the OS clears its temp folder */ } };
  const path = join(directory, basename(sourcePath));
  try { writeFileSync(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" }); } catch (error) { remove(); throw error; }
  return { path, remove };
}
