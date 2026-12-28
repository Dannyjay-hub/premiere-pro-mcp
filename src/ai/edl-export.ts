import { createHash } from "node:crypto";
import { secondsToTicks, ticks, ticksToFrame, type RationalRate } from "./exact-time.js";
import { parseCmx3600Edl, validateCmx3600Edl, type CmxFrameRate, type CmxValidation } from "../tools/interchange-analysis.js";

/**
 * CMX 3600 EDL writer (local-only).
 *
 * Premiere's scripting surfaces do not expose EDL export, yet colorists,
 * online editors, and conform tools still ask for one. This module builds a
 * CMX 3600 list from a sequence snapshot that the CEP bridge already reads
 * back (clip names, source in/out, record in/out, enabled state, speed). The
 * result is parsed and validated with the repository's own CMX 3600 reader
 * before it is returned, so a malformed list can never be reported as ready.
 *
 * Boundaries: one track per list (CMX 3600 is single-track), cuts only
 * (Premiere's DOM does not expose transition timing reliably through CEP),
 * retimed clips are flagged with an M2 motion-memory line, and source
 * timecode is counted at the media's own rate from its own start timecode when
 * the readback has them, otherwise at the sequence rate from the media start. Nothing here contacts Premiere or writes a file.
 */

export const CMX_TIMECODE_RATES: readonly CmxFrameRate[] = [24, 25, 29.97, 30, 50, 59.94, 60];
export const MAX_EDL_EVENTS = 2_000;
export const MAX_EDL_TITLE_LENGTH = 70;
export const MAX_REEL_LENGTH = 8;
export const REEL_MODES = ["clip_name", "tape_name", "numbered"] as const;
export type ReelMode = (typeof REEL_MODES)[number];
export const EDL_TRACK_TYPES = ["video", "audio"] as const;
export type EdlTrackType = (typeof EDL_TRACK_TYPES)[number];

const EPSILON = 1e-6;
const RATE_TOLERANCE = 0.02;
const MAX_SAFE_SECONDS = 1e12;

export type EdlSnapshotClip = {
  nodeId?: unknown;
  name?: unknown;
  startSeconds?: unknown;
  endSeconds?: unknown;
  inPointSeconds?: unknown;
  outPointSeconds?: unknown;
  /** Exact host ticks as decimal strings; used instead of the seconds when present. */
  startTicks?: unknown;
  endTicks?: unknown;
  inPointTicks?: unknown;
  outPointTicks?: unknown;
  mediaStartTicks?: unknown;
  /** Premiere's Media Start and Media Timebase columns, e.g. "01;00;00;00" and "29.97 fps". */
  mediaStartTimecode?: unknown;
  mediaTimebase?: unknown;
  enabled?: unknown;
  speed?: unknown;
  projectItemName?: unknown;
  mediaStartSeconds?: unknown;
  tapeName?: unknown;
};

export type EdlSnapshotTrack = { type?: unknown; index?: unknown; name?: unknown; clips?: unknown };

export type EdlSnapshot = {
  name?: unknown;
  id?: unknown;
  frameRate?: unknown;
  zeroPointSeconds?: unknown;
  zeroPointTicks?: unknown;
  dropFrame?: unknown;
  tracks?: unknown;
};

export type EdlExportOptions = {
  track_type?: unknown;
  track_index?: unknown;
  frame_rate?: unknown;
  drop_frame?: unknown;
  title?: unknown;
  reel_mode?: unknown;
  include_disabled?: unknown;
  record_start_seconds?: unknown;
  include_clip_name_comments?: unknown;
};

export type EdlEvent = {
  event_number: number;
  reel: string;
  clip_name: string;
  node_id: string | null;
  track: string;
  transition: "C";
  source_in: string;
  source_out: string;
  record_in: string;
  record_out: string;
  source_in_seconds: number;
  source_out_seconds: number;
  /** Frame rate the source timecode is counted at. */
  source_timecode_rate: number;
  record_in_seconds: number;
  record_out_seconds: number;
  speed_percent: number;
  motion_line: string | null;
  disabled: boolean;
};

export type EdlExport = {
  edl: string;
  title: string;
  sequence_name: string | null;
  sequence_id: string | null;
  track_type: EdlTrackType;
  track_index: number;
  actual_frame_rate: number;
  timecode_rate: CmxFrameRate;
  drop_frame: boolean;
  record_start_seconds: number;
  event_count: number;
  skipped_disabled: number;
  retimed_events: number;
  reels: Array<{ reel: string; clip_name: string; source: "clip_name" | "tape_name" | "numbered" }>;
  events: EdlEvent[];
  validation: CmxValidation;
  edl_sha256: string;
  plan_revision: string;
  warnings: string[];
  assumptions: string[];
};

/** A clip's own timecode: how its frames are counted and where they start. */
type SourceTimecode = { fps: number; nominal: number; count: RationalRate; dropFrame: boolean; startFrame: number };

type Clip = {
  nodeId: string | null;
  name: string;
  tapeName: string | null;
  start: number;
  end: number;
  inPoint: number;
  outPoint: number;
  mediaStart: number;
  startTicks: bigint | null;
  endTicks: bigint | null;
  inPointTicks: bigint | null;
  outPointTicks: bigint | null;
  mediaStartTicks: bigint | null;
  source: SourceTimecode | null;
  enabled: boolean;
  speed: number;
};

function fail(message: string): never {
  throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown, label: string, fallback?: number): number {
  if (value === undefined || value === null) {
    if (fallback === undefined) fail(`${label} is required`);
    return fallback;
  }
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) fail(`${label} must be a finite number`);
  return number;
}

function optionalBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(`${label} must be a boolean`);
  return value;
}

function optionalEnum<T extends string>(value: unknown, label: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) fail(`${label} must be one of: ${allowed.join(", ")}`);
  return value as T;
}

/** Chooses the CMX timecode rate for a measured sequence frame rate. */
export function resolveTimecodeRate(actualFps: number, override?: unknown): { rate: CmxFrameRate; note: string | null } {
  if (override !== undefined) {
    if (typeof override !== "number" || !CMX_TIMECODE_RATES.includes(override as CmxFrameRate)) fail(`frame_rate must be one of: ${CMX_TIMECODE_RATES.join(", ")}`);
    return { rate: override as CmxFrameRate, note: Math.abs(override - actualFps) > RATE_TOLERANCE ? `frame_rate ${override} overrides the sequence rate ${actualFps.toFixed(3)}` : null };
  }
  for (const rate of CMX_TIMECODE_RATES) if (Math.abs(rate - actualFps) <= RATE_TOLERANCE) return { rate, note: null };
  if (Math.abs(actualFps - 23.976) <= RATE_TOLERANCE) return { rate: 24, note: "23.976 fps sequence written with 24 fps timecode (CMX 3600 convention)" };
  if (Math.abs(actualFps - 47.952) <= RATE_TOLERANCE) return { rate: 50, note: "47.952 fps sequence written with 50 fps timecode; verify the conform target accepts it" };
  fail(`Sequence frame rate ${actualFps.toFixed(3)} has no CMX 3600 timecode rate; pass frame_rate to choose one of ${CMX_TIMECODE_RATES.join(", ")}`);
}

/** Formats a frame count as CMX timecode, drop-frame when requested (29.97/59.94 only). */
export function framesToTimecode(frameCount: number, rate: number, dropFrame: boolean): string {
  const nominal = Math.round(rate);
  const pad = (value: number) => String(value).padStart(2, "0");
  let frames = Math.max(0, Math.round(frameCount));
  if (dropFrame) {
    if (rate !== 29.97 && rate !== 59.94) fail("Drop-frame timecode is only defined at 29.97 or 59.94 fps");
    const dropped = rate === 29.97 ? 2 : 4;
    const framesPerTenMinutes = nominal * 600 - dropped * 9;
    const framesPerMinute = nominal * 60 - dropped;
    const tens = Math.floor(frames / framesPerTenMinutes);
    const remainder = frames % framesPerTenMinutes;
    frames += dropped * 9 * tens;
    if (remainder > dropped) frames += dropped * Math.floor((remainder - dropped) / framesPerMinute);
  }
  const ff = frames % nominal;
  const totalSeconds = Math.floor(frames / nominal);
  const hh = Math.floor(totalSeconds / 3600) % 24;
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}${dropFrame ? ";" : ":"}${pad(ff)}`;
}

const FRACTIONAL_COUNT_RATES: ReadonlyArray<{ fps: number; count: RationalRate }> = [
  { fps: 23.976, count: { numerator: 24000, denominator: 1001 } },
  { fps: 29.97, count: { numerator: 30000, denominator: 1001 } },
  { fps: 47.952, count: { numerator: 48000, denominator: 1001 } },
  { fps: 59.94, count: { numerator: 60000, denominator: 1001 } },
];

/**
 * The true rate to count frames at when the sequence runs at N/1001, or null to
 * count at the label rate. An explicit frame_rate that only labels the
 * sequence's own frames (24 on 23.976, 30 or 29.97 on 29.97) keeps the true
 * count; one that asks for a different rate converts at that rate.
 */
function resolveFractionalCountRate(actualFps: number, rate: CmxFrameRate, override?: unknown): RationalRate | null {
  const match = FRACTIONAL_COUNT_RATES.find((entry) => Math.abs(actualFps - entry.fps) < RATE_TOLERANCE);
  if (!match) return null;
  if (override !== undefined && Math.round(rate) !== Math.round(match.fps) && rate !== resolveTimecodeRate(actualFps).rate) return null;
  return match.count;
}

/** Exact ticks from the host, or null when the snapshot only carries seconds. */
function hostTicks(value: unknown): bigint | null {
  return typeof value === "string" && /^-?(0|[1-9][0-9]{0,20})$/.test(value) && value !== "-0" ? BigInt(value) : null;
}

function secondsToBigIntTicks(seconds: number): bigint {
  if (Math.abs(seconds) < 1e-12) return 0n;
  if (Math.abs(seconds) > MAX_SAFE_SECONDS) fail("Timestamp exceeds safe frame range");
  return ticks(secondsToTicks(seconds.toFixed(18), "nearest"));
}

function ticksToFrameIndex(tickValue: bigint, countRate: RationalRate): number {
  return Number(ticks(ticksToFrame(tickValue.toString(), countRate, "nearest"), "frame"));
}

/** Reads Premiere's Media Start and Media Timebase columns, or null when they do not give a whole timecode. */
function parseSourceTimecode(start: unknown, timebase: unknown): SourceTimecode | null {
  if (typeof start !== "string" || typeof timebase !== "string") return null;
  const base = timebase.match(/^\s*(\d{1,3}(?:\.\d{1,6})?)\s*fps\s*$/i);
  const label = start.trim().match(/^(\d{2})([:;])(\d{2})([:;])(\d{2})([:;])(\d{2,3})$/);
  if (!base || !label) return null;
  const shown = Number(base[1]);
  const nominal = Math.round(shown);
  if (nominal < 1 || nominal > 240) return null;
  // Premiere shows two or three decimals: 23.976 or 23.98, 29.97, 59.94, 119.88.
  const fractional = shown !== nominal;
  if (fractional && Math.abs(shown - (nominal * 1000) / 1001) > 0.006) return null;
  const dropFrame = label[6] === ";";
  if (dropFrame && (!fractional || ![30, 60, 120, 240].includes(nominal))) return null;
  const [hours, minutes, seconds, frames] = [label[1], label[3], label[5], label[7]].map(Number);
  if (minutes > 59 || seconds > 59 || frames >= nominal) return null;
  const totalMinutes = hours * 60 + minutes;
  const dropped = dropFrame ? (nominal / 15) * (totalMinutes - Math.floor(totalMinutes / 10)) : 0;
  return {
    fps: fractional ? Number(((nominal * 1000) / 1001).toFixed(3)) : nominal,
    nominal,
    count: fractional ? { numerator: nominal * 1000, denominator: 1001 } : { numerator: nominal, denominator: 1 },
    dropFrame,
    startFrame: (totalMinutes * 60 + seconds) * nominal + frames - dropped,
  };
}

/**
 * How many media frames share one timecode frame. High-rate media in a list at
 * an exact fraction of its rate (50 in 25, 59.94 in 29.97) uses the list's
 * frame numbers; other media above 60 fps is halved until two digits hold it.
 * Drop-frame only exists at 29.97 and 59.94. Null when no whole divisor works.
 */
function sourceFrameDivisor(source: SourceTimecode, listNominal: number, listFractional: boolean): number | null {
  const sameFamily = (source.count.denominator === 1001) === listFractional;
  if (sameFamily && source.nominal > listNominal && source.nominal % listNominal === 0 && !(source.dropFrame && listNominal % 30 !== 0)) return source.nominal / listNominal;
  let divisor = 1;
  while (source.nominal / divisor > 60 && source.nominal % (divisor * 2) === 0) divisor *= 2;
  return source.nominal / divisor > 99 ? null : divisor;
}

function sanitizeReel(value: string): string {
  const cleaned = value.toUpperCase().replace(/[^A-Z0-9_]/g, "").slice(0, MAX_REEL_LENGTH);
  return cleaned || "AX";
}

function parseClips(track: Record<string, unknown>, label: string): Clip[] {
  const clips = track.clips;
  if (!Array.isArray(clips)) fail(`${label}.clips must be an array`);
  if (clips.length > MAX_EDL_EVENTS) fail(`${label} has more than ${MAX_EDL_EVENTS} clips`);
  return clips.map((entry, index) => {
    if (!isRecord(entry)) fail(`${label}.clips[${index}] must be an object`);
    const start = finite(entry.startSeconds ?? entry.start_seconds, `${label}.clips[${index}].startSeconds`);
    const end = finite(entry.endSeconds ?? entry.end_seconds, `${label}.clips[${index}].endSeconds`);
    if (end <= start) fail(`${label}.clips[${index}] must end after it starts`);
    const inPoint = finite(entry.inPointSeconds ?? entry.in_seconds, `${label}.clips[${index}].inPointSeconds`, 0);
    const outPoint = finite(entry.outPointSeconds ?? entry.out_seconds, `${label}.clips[${index}].outPointSeconds`, inPoint + (end - start));
    const mediaStart = finite(entry.mediaStartSeconds, `${label}.clips[${index}].mediaStartSeconds`, 0);
    let speed = finite(entry.speed_percent ?? entry.speed, `${label}.clips[${index}].speed`, 100);
    // get_sequence_structure reports getSpeed() as a multiplier (1 = 100%); the
    // export readback already scales to percent. Treat |x| <= 10 as a multiplier.
    if (entry.speed_percent === undefined && Math.abs(speed) <= 10) speed *= 100;
    const enabled = entry.enabled === undefined ? entry.disabled !== true : entry.enabled !== false;
    const rawName = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : typeof entry.projectItemName === "string" && entry.projectItemName.trim() ? entry.projectItemName.trim() : `CLIP ${index + 1}`;
    const tapeName = typeof entry.tapeName === "string" && entry.tapeName.trim() ? entry.tapeName.trim() : null;
    const nodeId = typeof entry.nodeId === "string" ? entry.nodeId : typeof entry.id === "string" ? entry.id : null;
    return {
      nodeId, name: rawName.slice(0, 255), tapeName, start, end, inPoint, outPoint, mediaStart,
      startTicks: hostTicks(entry.startTicks),
      endTicks: hostTicks(entry.endTicks),
      inPointTicks: hostTicks(entry.inPointTicks),
      outPointTicks: hostTicks(entry.outPointTicks),
      mediaStartTicks: hostTicks(entry.mediaStartTicks),
      source: parseSourceTimecode(entry.mediaStartTimecode, entry.mediaTimebase),
      enabled, speed,
    };
  }).sort((left, right) => left.start - right.start);
}

function selectTrack(snapshot: Record<string, unknown>, type: EdlTrackType, index: number): Record<string, unknown> {
  const tracks = Array.isArray(snapshot.tracks) ? snapshot.tracks : null;
  if (tracks) {
    const match = tracks.find((track) => isRecord(track) && (track.type ?? track.mediaType) === type && Number(track.index ?? track.trackIndex) === index);
    if (!isRecord(match)) fail(`No ${type} track with index ${index} exists in the snapshot`);
    return match;
  }
  const raw = type === "video" ? snapshot.videoTracks : snapshot.audioTracks;
  if (!Array.isArray(raw)) fail("snapshot must include tracks, videoTracks, or audioTracks");
  const match = raw.find((track) => isRecord(track) && Number(track.index) === index) ?? raw[index];
  if (!isRecord(match)) fail(`No ${type} track with index ${index} exists in the snapshot`);
  return match;
}

/** Builds and self-validates a CMX 3600 EDL for one track of a sequence snapshot. */
export function buildCmx3600Edl(snapshotInput: unknown, options: EdlExportOptions = {}): EdlExport {
  if (!isRecord(snapshotInput)) fail("snapshot must be an object");
  const snapshot = snapshotInput;
  const trackType = optionalEnum(options.track_type, "track_type", EDL_TRACK_TYPES, "video");
  const trackIndex = finite(options.track_index, "track_index", 0);
  if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > 255) fail("track_index must be an integer from 0 through 255");
  const actualFps = finite(snapshot.frameRate ?? snapshot.frame_rate, "snapshot.frameRate", 30);
  if (actualFps <= 0 || actualFps > 240) fail("snapshot.frameRate must be between 0 and 240");
  const { rate, note } = resolveTimecodeRate(actualFps, options.frame_rate);
  const countRate = resolveFractionalCountRate(actualFps, rate, options.frame_rate);
  const dropDefault = snapshot.dropFrame === true && (rate === 29.97 || rate === 59.94);
  const dropFrame = optionalBoolean(options.drop_frame, "drop_frame", dropDefault);
  if (dropFrame && rate !== 29.97 && rate !== 59.94) fail("drop_frame is only valid at 29.97 or 59.94 fps");
  const reelMode = optionalEnum(options.reel_mode, "reel_mode", REEL_MODES, "clip_name");
  const includeDisabled = optionalBoolean(options.include_disabled, "include_disabled", false);
  const includeComments = optionalBoolean(options.include_clip_name_comments, "include_clip_name_comments", true);
  const zeroPoint = finite(snapshot.zeroPointSeconds, "snapshot.zeroPointSeconds", 0);
  const recordStart = finite(options.record_start_seconds, "record_start_seconds", zeroPoint);
  if (recordStart < 0 || recordStart > 86_400) fail("record_start_seconds must be from 0 through 86400");
  const sequenceName = typeof snapshot.name === "string" && snapshot.name.trim() ? snapshot.name.trim() : null;
  const sequenceId = typeof snapshot.id === "string" || typeof snapshot.id === "number" ? String(snapshot.id) : null;
  const titleSource = options.title === undefined ? sequenceName ?? "PREMIERE SEQUENCE" : options.title;
  if (typeof titleSource !== "string" || !titleSource.trim() || titleSource.length > MAX_EDL_TITLE_LENGTH) fail(`title must be a non-empty string of at most ${MAX_EDL_TITLE_LENGTH} characters`);
  const title = titleSource.trim().replace(/[\r\n]+/g, " ");

  const track = selectTrack(snapshot, trackType, trackIndex);
  const clips = parseClips(track, `${trackType}Tracks[${trackIndex}]`);
  const warnings: string[] = [];
  const assumptions: string[] = [
    "CMX 3600 is a single-track format; this list covers exactly one Premiere track and writes cuts only.",
    "Source timecode is the media's own: its start timecode, frame rate and drop-frame mode plus the clip in point. Clips without a readable start timecode or rate are counted at the sequence rate from mediaStartSeconds, or from 00:00:00:00.",
    "Record timecode starts at the sequence zero point (or record_start_seconds) plus the clip position.",
  ];
  if (note) warnings.push(note);
  if (clips.length === 0) fail(`${trackType} track ${trackIndex} has no clips to export`);

  const reels: EdlExport["reels"] = [];
  const reelByName = new Map<string, string>();
  const usedReels = new Set<string>();
  const reelFor = (clip: Clip, ordinal: number): { reel: string; source: "clip_name" | "tape_name" | "numbered" } => {
    if (reelMode === "numbered") {
      const reel = String(ordinal).padStart(3, "0");
      reels.push({ reel, clip_name: clip.name, source: "numbered" });
      return { reel, source: "numbered" };
    }
    const preferred = reelMode === "tape_name" && clip.tapeName ? clip.tapeName : clip.name;
    const source: "clip_name" | "tape_name" = reelMode === "tape_name" && clip.tapeName ? "tape_name" : "clip_name";
    const existing = reelByName.get(preferred);
    if (existing) return { reel: existing, source };
    let reel = sanitizeReel(preferred);
    let suffix = 1;
    while (usedReels.has(reel)) {
      const digits = String(++suffix);
      reel = `${sanitizeReel(preferred).slice(0, MAX_REEL_LENGTH - digits.length)}${digits}`;
    }
    usedReels.add(reel);
    reelByName.set(preferred, reel);
    reels.push({ reel, clip_name: preferred, source });
    return { reel, source };
  };

  const events: EdlEvent[] = [];
  const lines: string[] = [`TITLE: ${title}`, `FCM: ${dropFrame ? "DROP FRAME" : "NON-DROP FRAME"}`, ""];
  const zeroPointTicks = options.record_start_seconds === undefined ? hostTicks(snapshot.zeroPointTicks) : null;
  const recordStartTicks = countRate === null ? 0n : zeroPointTicks ?? secondsToBigIntTicks(recordStart);
  let skippedDisabled = 0;
  let retimed = 0;
  const otherSourceTimecode: number[] = [];
  const highFrameNumbers: number[] = [];
  const reinterpreted: number[] = [];
  let previousRecordOut: number | null = null;
  const trackCode = trackType === "video" ? "V" : trackIndex === 0 ? "A" : `A${trackIndex + 1}`;

  for (const clip of clips) {
    if (!clip.enabled && !includeDisabled) {
      skippedDisabled++;
      continue;
    }
    if (events.length >= MAX_EDL_EVENTS) fail(`The EDL exceeds the ${MAX_EDL_EVENTS}-event limit`);
    const eventNumber = events.length + 1;
    const recordInSeconds = recordStart + clip.start;
    const recordOutSeconds = recordStart + clip.end;
    const divisor = clip.source ? sourceFrameDivisor(clip.source, Math.round(rate), (countRate?.denominator ?? (Number.isInteger(rate) ? 1 : 1001)) === 1001) : null;
    const source = divisor === null ? null : clip.source;
    const mediaStart = source ? (source.startFrame * source.count.denominator) / source.count.numerator : clip.mediaStart;
    const sourceInSeconds = mediaStart + clip.inPoint;
    const speedFactor = Math.abs(clip.speed) > EPSILON ? Math.abs(clip.speed) / 100 : 1;
    // For an untouched clip the source span equals the record span; a retimed
    // clip keeps the host's own out point and gets an M2 motion-memory line.
    const isUntouchedSpeed = Math.abs(clip.speed - 100) <= EPSILON;
    const sourceOutSeconds = isUntouchedSpeed ? sourceInSeconds + (clip.end - clip.start) : mediaStart + clip.outPoint;
    let recordIn: number;
    let recordOut: number;
    let sourceIn: number;
    let sourceOut: number;
    if (countRate === null) {
      recordIn = Math.round(recordInSeconds * rate);
      recordOut = Math.round(recordOutSeconds * rate);
      sourceIn = Math.round(sourceInSeconds * rate);
      sourceOut = Math.round(sourceOutSeconds * rate);
    } else {
      const startTicks = clip.startTicks ?? secondsToBigIntTicks(clip.start);
      const endTicks = clip.endTicks ?? secondsToBigIntTicks(clip.end);
      const mediaStartTicks = clip.mediaStartTicks ?? secondsToBigIntTicks(clip.mediaStart);
      const sourceInTicks = mediaStartTicks + (clip.inPointTicks ?? secondsToBigIntTicks(clip.inPoint));
      const sourceOutTicks = isUntouchedSpeed ? sourceInTicks + (endTicks - startTicks) : mediaStartTicks + (clip.outPointTicks ?? secondsToBigIntTicks(clip.outPoint));
      recordIn = ticksToFrameIndex(recordStartTicks + startTicks, countRate);
      recordOut = ticksToFrameIndex(recordStartTicks + endTicks, countRate);
      sourceIn = ticksToFrameIndex(sourceInTicks, countRate);
      sourceOut = ticksToFrameIndex(sourceOutTicks, countRate);
    }
    let sourceRate: number = rate;
    let sourceDrop = dropFrame;
    if (source && divisor !== null) {
      const inTicks = clip.inPointTicks ?? secondsToBigIntTicks(clip.inPoint);
      const outTicks = isUntouchedSpeed
        ? inTicks + (clip.endTicks ?? secondsToBigIntTicks(clip.end)) - (clip.startTicks ?? secondsToBigIntTicks(clip.start))
        : clip.outPointTicks ?? secondsToBigIntTicks(clip.outPoint);
      sourceIn = Math.floor((source.startFrame + ticksToFrameIndex(inTicks, source.count)) / divisor);
      sourceOut = Math.floor((source.startFrame + ticksToFrameIndex(outTicks, source.count)) / divisor);
      // Nested sequences report a media start of 0, so only a real one is compared.
      if (clip.mediaStart > 0 && Math.abs(clip.mediaStart - mediaStart) > 0.001) reinterpreted.push(eventNumber);
      sourceRate = Number((source.fps / divisor).toFixed(3));
      sourceDrop = source.dropFrame;
    }
    if (recordOut <= recordIn) fail(`Clip '${clip.name}' collapses to zero frames at ${rate} fps`);
    if (sourceOut <= sourceIn) sourceOut = sourceIn + (source ? Math.max(1, Math.round((clip.end - clip.start) * sourceRate)) : recordOut - recordIn);
    const otherSource = Math.round(sourceRate) !== Math.round(rate) || sourceDrop !== dropFrame;
    if (otherSource) otherSourceTimecode.push(eventNumber);
    if (Math.round(sourceRate) > Math.round(rate)) highFrameNumbers.push(eventNumber);
    if (previousRecordOut !== null && recordIn < previousRecordOut) {
      fail(`Clip '${clip.name}' overlaps the previous event on ${trackType} track ${trackIndex}; export one track at a time from a flattened sequence`);
    }
    if (previousRecordOut !== null && recordIn > previousRecordOut) warnings.push(`Gap of ${recordIn - previousRecordOut} frame(s) before event ${eventNumber} ('${clip.name}')`);
    previousRecordOut = recordOut;
    const { reel } = reelFor(clip, eventNumber);
    const event: EdlEvent = {
      event_number: eventNumber,
      reel,
      clip_name: clip.name,
      node_id: clip.nodeId,
      track: trackCode,
      transition: "C",
      source_in: framesToTimecode(sourceIn, sourceRate, sourceDrop),
      source_out: framesToTimecode(sourceOut, sourceRate, sourceDrop),
      record_in: framesToTimecode(recordIn, rate, dropFrame),
      record_out: framesToTimecode(recordOut, rate, dropFrame),
      source_in_seconds: Number(sourceInSeconds.toFixed(6)),
      source_out_seconds: Number(sourceOutSeconds.toFixed(6)),
      source_timecode_rate: sourceRate,
      record_in_seconds: Number(recordInSeconds.toFixed(6)),
      record_out_seconds: Number(recordOutSeconds.toFixed(6)),
      speed_percent: clip.speed,
      motion_line: null,
      disabled: !clip.enabled,
    };
    if (Math.abs(clip.speed - 100) > EPSILON) {
      retimed++;
      // CMX motion memory: signed play speed in frames per second, e.g. "050.0" or "-025.0".
      const motionFps = `${clip.speed < 0 ? "-" : ""}${((Math.round(sourceRate) === Math.round(rate) ? rate : sourceRate) * speedFactor).toFixed(1).padStart(5, "0")}`;
      event.motion_line = `M2   ${reel.padEnd(MAX_REEL_LENGTH)} ${motionFps.padStart(6)} ${event.source_in}`;
    }
    events.push(event);
    lines.push(`${String(eventNumber).padStart(3, "0")}  ${reel.padEnd(MAX_REEL_LENGTH)} ${trackCode.padEnd(5)} ${event.transition}        ${event.source_in} ${event.source_out} ${event.record_in} ${event.record_out}`);
    if (event.motion_line) lines.push(event.motion_line);
    if (includeComments) lines.push(`* FROM CLIP NAME: ${clip.name.replace(/[\r\n]+/g, " ").slice(0, 200)}`);
    if (otherSource) lines.push(`* SOURCE TIMECODE: ${sourceRate} FPS${sourceDrop ? " DROP FRAME" : " NON-DROP FRAME"}`);
    if (!clip.enabled) lines.push("* DISABLED IN PREMIERE");
    lines.push("");
  }
  if (events.length === 0) fail(`${trackType} track ${trackIndex} has no enabled clips; pass include_disabled to export disabled clips`);
  if (skippedDisabled > 0) warnings.push(`${skippedDisabled} disabled clip(s) were skipped; pass include_disabled to keep them.`);
  const eventList = (numbers: number[]) => `${numbers.slice(0, 20).join(", ")}${numbers.length > 20 ? ` and ${numbers.length - 20} more` : ""}`;
  if (otherSourceTimecode.length > 0) warnings.push(`${otherSourceTimecode.length} event(s) have source timecode in their media's own rate or drop-frame mode, marked with a SOURCE TIMECODE comment: ${eventList(otherSourceTimecode)}. Confirm the conform target reads mixed frame rates.`);
  if (highFrameNumbers.length > 0) warnings.push(`Source frame numbers can exceed ${Math.round(rate) - 1} in event(s) ${eventList(highFrameNumbers)}; a reader that expects one rate for the whole list may reject them.`);
  if (reinterpreted.length > 0) warnings.push(`Premiere shows a start timecode that does not match the media start in event(s) ${eventList(reinterpreted)}, usually because the footage was interpreted at another frame rate; check their source timecode against the files.`);
  if (retimed > 0) warnings.push(`${retimed} retimed clip(s) carry M2 motion lines; confirm the conform target honours them.`);

  const edl = `${lines.join("\r\n").replace(/(\r\n)+$/, "")}\r\n`;
  const validation = validateCmx3600Edl(parseCmx3600Edl(edl), rate);
  if (!validation.valid) fail(`Generated EDL failed self-validation: ${validation.errors.join("; ")}`);
  const digest = createHash("sha256").update(edl).digest("hex");

  return {
    edl,
    title,
    sequence_name: sequenceName,
    sequence_id: sequenceId,
    track_type: trackType,
    track_index: trackIndex,
    actual_frame_rate: Number(actualFps.toFixed(3)),
    timecode_rate: rate,
    drop_frame: dropFrame,
    record_start_seconds: Number(recordStart.toFixed(6)),
    event_count: events.length,
    skipped_disabled: skippedDisabled,
    retimed_events: retimed,
    reels,
    events,
    validation,
    edl_sha256: digest,
    plan_revision: `sha256:${createHash("sha256").update(JSON.stringify({ digest, trackType, trackIndex, rate, dropFrame, reelMode, includeDisabled, recordStart, title })).digest("hex")}`,
    warnings,
    assumptions,
  };
}
