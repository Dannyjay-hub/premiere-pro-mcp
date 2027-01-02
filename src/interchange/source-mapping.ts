import { frameToTicks, secondsToTicks, ticks, ticksToFrame, PREMIERE_TICKS_PER_SECOND as TPS, type RationalRate } from "../tools/timeline-editorial.js";
import { boundedText, onlyKeys, record } from "./bounded-file.js";
import { parseSourceTimeline, targetMatches, type SourceMapOptions } from "./source-map-formats.js";

export interface MapRangesArgs extends SourceMapOptions {
  path: string; source_media: string; ranges?: unknown[]; words?: unknown[]; range_offset?: number; range_limit?: number;
}
interface InputRange { id: string; text?: string; start: bigint; end: bigint }
const snapshot = (start: bigint, end: bigint) => ({ start_ticks: start.toString(), end_ticks: end.toString(), start_seconds: Number(start) / Number(TPS), end_seconds: Number(end) / Number(TPS), end_policy: "exclusive" });
const snap = (value: bigint, frameRate: RationalRate) => ticks(frameToTicks(ticksToFrame(value.toString(), frameRate), frameRate));
// Premiere shows the source frame a time falls inside, not the nearest one
// (live 26.5.2: 108 of 108 sampled frames across 25, 23.976, 29.97 and 50 fps
// clips in 25, 23.976 and 29.97 sequences). Two ticks absorb rounded clocks.
function shownFrame(value: bigint, { numerator, denominator }: RationalRate): bigint {
  return (value + 2n) * BigInt(numerator) / (BigInt(denominator) * TPS);
}
/** Raw frames shown in [start, end). A frame held across the end still counts. */
function shownSource(start: bigint, end: bigint, editFrame: bigint, sourceRate: RationalRate): [bigint, bigint] {
  const at = (frame: bigint) => ticks(frameToTicks(frame.toString(), sourceRate));
  const first = shownFrame(start, sourceRate), last = shownFrame(end - editFrame > start ? end - editFrame : start, sourceRate);
  const next = shownFrame(end, sourceRate);
  return [at(first), at(next > last ? next : last + 1n)];
}
function inputSeconds(value: unknown): bigint {
  if (typeof value !== "number" && typeof value !== "string") throw new Error("Range times require numeric or plain decimal seconds");
  const result = ticks(secondsToTicks(value));
  if (result < 0n || result > TPS * 604800n) throw new Error("Edit times must be within zero through seven days");
  return result;
}
export function validateMappingInput(args: MapRangesArgs): InputRange[] {
  onlyKeys(args as unknown as Record<string, unknown>, ["path", "source_media", "ranges", "words", "range_offset", "range_limit", "sequence_index", "track_index", "track_type", "fcp7_source_frame_units", "assume_otio_zero_origin"], "mapping arguments");
  boundedText(args.path, "path", 4096, false); boundedText(args.source_media, "source_media", 4096, false);
  if ((args.ranges === undefined) === (args.words === undefined)) throw new Error("Provide ranges or words, not both");
  const list = args.ranges ?? args.words;
  if (!Array.isArray(list) || list.length < 1 || list.length > 2000) throw new Error("Provide 1–2,000 ranges or words");
  for (const key of ["sequence_index", "track_index", "range_offset", "range_limit"] as const) {
    const value = args[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > (key === "range_limit" ? 200 : 2000))) throw new Error(`${key} is outside its supported integer bound`);
  }
  if (args.range_limit === 0) throw new Error("range_limit must be positive");
  if (args.track_type !== undefined && !["video", "audio"].includes(args.track_type)) throw new Error("track_type must be video or audio");
  if (args.fcp7_source_frame_units !== undefined && !["sequence", "source"].includes(args.fcp7_source_frame_units)) throw new Error("Unsupported FCP7 In/Out frame-unit policy");
  if (args.assume_otio_zero_origin !== undefined && typeof args.assume_otio_zero_origin !== "boolean") throw new Error("assume_otio_zero_origin must be boolean");
  return list.map((value, index) => {
    const range = record(value, `range ${index}`), word = args.words !== undefined;
    onlyKeys(range, word ? ["id", "word", "start", "end"] : ["id", "start_seconds", "end_seconds"], `range ${index}`);
    const start = inputSeconds(range[word ? "start" : "start_seconds"]), end = inputSeconds(range[word ? "end" : "end_seconds"]);
    if (end <= start) throw new Error(`Range ${index} must have a positive duration`);
    return { id: range.id === undefined ? String(index) : boundedText(range.id, "range id", 128, false), ...(word ? { text: boundedText(range.word, "word", 256, false) } : {}), start, end };
  });
}
export function mapEditRanges(contents: string, args: MapRangesArgs) {
  const ranges = validateMappingInput(args), timeline = parseSourceTimeline(contents, args);
  const matching = timeline.spans.filter(span => targetMatches(span, args.source_media));
  if (!matching.length) throw new Error("Target media is absent on the selected sequence/track; use its exact file path/URL or XML asset ID, never a basename guess");
  if (new Set(matching.map(span => `${span.sourceRate.numerator}/${span.sourceRate.denominator}`)).size > 1) throw new Error("Target media has conflicting declared clocks; select an exact asset ID or review interpretations");
  const editFrame = ticks(frameToTicks("1", timeline.frameRate));
  const offset = args.range_offset ?? 0, limit = args.range_limit ?? 50;
  if (offset > ranges.length) throw new Error("range_offset exceeds the input range count");
  let count = 0;
  const results = ranges.slice(offset, offset + limit).map((range, pageIndex) => {
    const start = snap(range.start, timeline.frameRate), end = snap(range.end, timeline.frameRate);
    if (end <= start) return { input_index: offset + pageIndex, id: range.id, ...(range.text === undefined ? {} : { word: range.text }), requested_edit: snapshot(range.start, range.end), applied_edit: snapshot(start, end), fully_mapped: false, flags: ["collapsed_after_frame_snap"], segments: [], discontinuities: [], unmapped: [{ reason: "collapsed_after_frame_snap", edit: snapshot(range.start, range.end) }] };
    const flags = new Set<string>(), unmapped: Array<{ reason: string; edit: ReturnType<typeof snapshot> }> = [];
    const segments: Array<{ clip_id: string; source_id: string; source_media: string; edit: ReturnType<typeof snapshot>; requested_source: ReturnType<typeof snapshot>; applied_source: ReturnType<typeof snapshot>; source_rate: RationalRate; flags: string[] }> = [];
    const discontinuities: Array<{ kind: string; previous_clip_id: string; next_clip_id: string; source_delta_ticks: string; omitted_source?: ReturnType<typeof snapshot> }> = [];
    if (start !== range.start || end !== range.end) flags.add("edit_frame_snapped");
    let cursor = start, touched = 0;
    for (const span of timeline.spans) {
      if (span.end <= start || span.start >= end) continue;
      touched++;
      const a = span.start > start ? span.start : start, b = span.end < end ? span.end : end;
      if (a > cursor) unmapped.push({ reason: "timeline_gap", edit: snapshot(cursor, a) });
      if (!targetMatches(span, args.source_media)) {
        unmapped.push({ reason: "different_source", edit: snapshot(a, b) });
      } else {
        const sourceStart = span.sourceStart + a - span.start, sourceEnd = span.sourceStart + b - span.start;
        const [appliedStart, appliedEnd] = shownSource(sourceStart, sourceEnd, editFrame, span.sourceRate);
        const segmentFlags = [...span.flags];
        if (sourceStart !== appliedStart || sourceEnd !== appliedEnd) segmentFlags.push("source_frame_snapped");
        const previous = segments.at(-1);
        if (previous && previous.edit.end_ticks === a.toString()) {
          const delta = sourceStart - ticks(previous.requested_source.end_ticks);
          if (delta) {
            flags.add("source_discontinuity");
            const forward = delta > 0n;
            discontinuities.push({ kind: forward ? "removed_source_material" : "reordered_or_repeated_source", previous_clip_id: previous.clip_id, next_clip_id: span.id, source_delta_ticks: delta.toString(), ...(forward ? { omitted_source: snapshot(ticks(previous.requested_source.end_ticks), sourceStart) } : {}) });
          }
        }
        if (++count > 1000 || segments.length >= 128) throw new Error("Mapping exceeds the page/segment budget; reduce range_limit or request smaller ranges");
        segments.push({ clip_id: span.id, source_id: span.sourceId, source_media: span.sourcePath, edit: snapshot(a, b), requested_source: snapshot(sourceStart, sourceEnd), applied_source: snapshot(appliedStart, appliedEnd), source_rate: span.sourceRate, flags: segmentFlags });
        for (const flag of segmentFlags) flags.add(flag);
      }
      cursor = b;
    }
    if (cursor < end) unmapped.push({ reason: "timeline_gap", edit: snapshot(cursor, end) });
    if (touched > 1) flags.add("crosses_cut");
    if (unmapped.length) flags.add("not_fully_mapped");
    return { input_index: offset + pageIndex, id: range.id, ...(range.text === undefined ? {} : { word: range.text }), requested_edit: snapshot(range.start, range.end), applied_edit: snapshot(start, end), fully_mapped: unmapped.length === 0 && segments.length > 0, flags: [...flags], segments, discontinuities, unmapped };
  });
  const response = { format: timeline.format, sequence_name: timeline.sequenceName, frame_rate: timeline.frameRate,
    track_type: args.track_type ?? "video", track_index: args.track_index ?? 0, edit_time_origin: "sequence_relative_zero", source_time_origin: "raw_media_start",
    timing_policy_flags: timeline.flags, source_media: args.source_media, ranges: results,
    pagination: { total_ranges: ranges.length, offset, returned: results.length, next_offset: offset + results.length < ranges.length ? offset + results.length : null },
    hostVerified: false, mutatesProject: false, verificationBoundary: "declared_linear_interchange_time_mapping_only", warning: "No media was opened or content recognized. Source gaps are reported, never filled or selected. Review producer frame units, snapped boundaries and actual raw frames before editing." };
  if (JSON.stringify(response).length > 200000) throw new Error("Mapping exceeds 200,000 characters; reduce range_limit");
  return response;
}
