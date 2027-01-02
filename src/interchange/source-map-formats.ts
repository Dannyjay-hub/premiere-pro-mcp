import { divide } from "./otio.js";
import { isAbsolute, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { frameToTicks, PREMIERE_TICKS_PER_SECOND as TPS, rate, ticks, type RationalRate } from "../tools/timeline-editorial.js";
import { MAX_INTERCHANGE_ENTRIES, record } from "./bounded-file.js";
import { inspectOtio, rationalTime } from "./otio.js";
import { child, descendants, parseInterchangeXml, type XmlNode } from "./xml-tree.js";

export interface SourceSpan {
  id: string; sourceId: string; sourcePath: string; start: bigint; end: bigint;
  sourceStart: bigint; sourceEnd: bigint; sourceRate: RationalRate; flags: string[];
}
export interface SourceTimeline { format: string; sequenceName: string; frameRate: RationalRate; spans: SourceSpan[]; flags: string[] }
export interface SourceMapOptions { sequence_index?: number; track_type?: "video" | "audio"; track_index?: number; fcp7_source_frame_units?: "sequence" | "source"; assume_otio_zero_origin?: boolean }
const text = (node: XmlNode, name: string) => {
  const field = child(node, name);
  if (field?.children.length) throw new Error(`XML field ${name} must contain simple text`);
  return field?.text.trim();
};
function integer(value: string | undefined, label: string, signed = false): bigint {
  if (value === undefined || !(signed ? /^-?[0-9]{1,15}$/ : /^[0-9]{1,15}$/).test(value)) throw new Error(`${label} must be a readable bounded integer`);
  return BigInt(value);
}
function xmlRate(node: XmlNode | undefined, fallback?: RationalRate): RationalRate {
  if (!node) { if (fallback) return fallback; throw new Error("Missing declared XML frame rate"); }
  const base = Number(integer(text(node, "timebase"), "timebase"));
  const ntsc = (text(node, "ntsc") ?? "FALSE").toUpperCase();
  if (base < 1 || base > 240 || !["TRUE", "FALSE"].includes(ntsc)) throw new Error("Unsupported XML frame rate");
  return rate({ numerator: base * (ntsc === "TRUE" ? 1000 : 1), denominator: ntsc === "TRUE" ? 1001 : 1 });
}
function choose<T>(items: T[], index: number | undefined, label: string): T {
  if (index === undefined && items.length !== 1) throw new Error(`Choose ${label}_index explicitly from ${items.length} ${label}s`);
  const selected = items[index ?? 0]; if (!selected) throw new Error(`${label}_index is out of range`); return selected;
}
export function mediaIdentity(value: string): string {
  if (/^file:/i.test(value)) return normalize(fileURLToPath(value));
  if (!isAbsolute(value)) throw new Error("Media reference must be an absolute path or local file URL; use its exact XML asset ID instead of a basename");
  return normalize(value);
}
export function targetMatches(span: SourceSpan, target: string): boolean {
  if (target === span.sourceId) return true;
  if (!isAbsolute(target) && !/^file:/i.test(target)) return false;
  try { return mediaIdentity(span.sourcePath) === mediaIdentity(target); } catch { return false; }
}
function validateSpans(timeline: SourceTimeline): SourceTimeline {
  if (timeline.spans.length > MAX_INTERCHANGE_ENTRIES) throw new Error("Source map exceeds 2,000 clips");
  timeline.spans.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  let previous: SourceSpan | undefined;
  const frame = ticks(frameToTicks("1", timeline.frameRate));
  for (const span of timeline.spans) {
    if (span.start < 0n || span.end <= span.start || span.sourceStart < 0n || span.sourceEnd <= span.sourceStart) throw new Error("Invalid clip interval or unsupported transition sentinel");
    if (previous && span.start < previous.end) throw new Error("Overlapping clips require an explicit composition model; mapping refused");
    const drift = (span.end - span.start) - (span.sourceEnd - span.sourceStart);
    if (drift > 1n || drift < -1n) {
      // FCP7 exporters can round In/Out and Start/End separately, leaving exactly one frame of difference with no speed change.
      // Treat the edit duration as authoritative and flag it; any larger difference is still a retime.
      const off = drift < 0n ? -drift : drift;
      if (timeline.format !== "fcp7xml" || off < frame - 1n || off > frame + 1n) throw new Error("Clip source and edit durations differ; retiming/rate conform is not supported");
      span.sourceEnd = span.sourceStart + (span.end - span.start);
      span.flags.push("source_out_rounded_one_frame");
      if (!timeline.flags.includes("exporter_one_frame_rounding")) timeline.flags.push("exporter_one_frame_rounding");
    }
    previous = span;
  }
  return timeline;
}
function xmeml(root: XmlNode, options: SourceMapOptions): SourceTimeline {
  const sequences: XmlNode[] = [];
  function visit(node: XmlNode) { if (node.name === "clipitem") return; if (node.name === "sequence") { sequences.push(node); return; } for (const item of node.children) visit(item); }
  visit(root);
  const sequence = choose(sequences, options.sequence_index, "sequence"), frameRate = xmlRate(child(sequence, "rate"));
  const media = child(sequence, "media"), family = media && child(media, options.track_type ?? "video");
  if (!family) throw new Error("Requested media track family is absent");
  const track = family.children.filter(item => item.name === "track")[options.track_index ?? 0];
  if (!track) throw new Error("track_index is out of range");
  if (descendants(track, node => ["transitionitem", "sequence", "multiclip", "generatoritem", "timemap", "timeMap", "speed", "reverse", "anchoroffset", "subframeoffset", "mediadelay"].includes(node.name)).length) throw new Error("Transitions, nests, speed or subframe timing are unsupported");
  const definitions = new Map<string, XmlNode>();
  for (const file of descendants(root, node => node.name === "file" && !!child(node, "pathurl"))) {
    const id = file.attributes.id;
    if (!id) continue;
    const previous = definitions.get(id);
    if (previous && (text(previous, "pathurl") !== text(file, "pathurl") || JSON.stringify(child(previous, "rate")) !== JSON.stringify(child(file, "rate")))) throw new Error(`Conflicting file declarations: ${id}`);
    definitions.set(id, file);
  }
  if ((text(track, "enabled") ?? "TRUE").toUpperCase() !== "TRUE") throw new Error("Disabled or unreadable track state");
  const spans: SourceSpan[] = [];
  for (const clip of track.children.filter(node => node.name === "clipitem")) {
    if ((text(clip, "enabled") ?? "TRUE").toUpperCase() !== "TRUE") throw new Error("Disabled clip content is not mapped as visible media");
    const filters = descendants(clip, node => node.name === "filter").flatMap(filter => descendants(filter, node => node.name === "effectid" || node.name === "name"));
    if (filters.some(node => /time.?remap|time.?warp|speed|reverse/i.test(node.text))) throw new Error("Retimed clip mapping is unsupported");
    const reference = child(clip, "file");
    if (!reference) throw new Error("Clip has no direct media file reference");
    const file = child(reference, "pathurl") ? reference : definitions.get(reference.attributes.id);
    if (!file) throw new Error("Unresolved media file reference");
    const path = text(file, "pathurl");
    if (!path) throw new Error("Media path is unreadable");
    const sourceRate = xmlRate(child(file, "rate") ?? child(clip, "rate"), frameRate);
    const units = options.fcp7_source_frame_units === "source" ? sourceRate : frameRate;
    const start = ticks(frameToTicks(integer(text(clip, "start"), "clip start").toString(), frameRate));
    const end = ticks(frameToTicks(integer(text(clip, "end"), "clip end").toString(), frameRate));
    const offset = integer(text(clip, "mixedratesoffset") ?? "0", "mixedratesoffset", true);
    const correction = ticks(frameToTicks(offset.toString(), sourceRate));
    const sourceStart = ticks(frameToTicks(integer(text(clip, "in"), "clip in").toString(), units)) + correction;
    const sourceEnd = ticks(frameToTicks(integer(text(clip, "out"), "clip out").toString(), units)) + correction;
    const flags = sourceRate.numerator * frameRate.denominator !== frameRate.numerator * sourceRate.denominator ? ["mixed_frame_rates_review_units"] : [];
    if (offset) flags.push("mixed_rates_offset_applied");
    if (descendants(clip, node => node.name === "filter").length) flags.push("non_timing_effects_not_evaluated");
    const duration = text(file, "duration");
    if (duration && sourceEnd > ticks(frameToTicks(integer(duration, "media duration").toString(), sourceRate))) throw new Error("Source range exceeds declared media duration");
    spans.push({ id: clip.attributes.id ?? `offline:clip:${spans.length}`, sourceId: reference.attributes.id ?? file.attributes.id ?? `offline:source:${spans.length}`, sourcePath: path, start, end, sourceStart, sourceEnd, sourceRate, flags });
  }
  return validateSpans({ format: "fcp7xml", sequenceName: text(sequence, "name") ?? "", frameRate, spans, flags: ["source_frame_units:" + (options.fcp7_source_frame_units ?? "sequence")] });
}
function rationalSeconds(value: string, label: string): bigint {
  const match = /^(-?[0-9]{1,18})(?:\/([0-9]{1,12}))?s$/.exec(value);
  if (!match || (match[2] && BigInt(match[2]) === 0n)) throw new Error(`${label} must be rational seconds`);
  return divide(BigInt(match[1]) * TPS, BigInt(match[2] ?? 1));
}
function fcpxml(root: XmlNode, options: SourceMapOptions): SourceTimeline {
  if (options.track_index || options.track_type === "audio") throw new Error("FCPXML mapping supports its primary flat spine only");
  const sequence = choose(descendants(root, node => node.name === "sequence"), options.sequence_index, "sequence");
  if (sequence.attributes.tcStart && rationalSeconds(sequence.attributes.tcStart, "tcStart") !== 0n) throw new Error("Nonzero FCPXML sequence timecode origin requires an unsupported explicit conform");
  function resources(name: string): Map<string, XmlNode> {
    const result = new Map<string, XmlNode>();
    for (const node of descendants(root, item => item.name === name)) {
      const id = node.attributes.id;
      if (!id || result.has(id)) throw new Error(`Missing or duplicate FCPXML ${name} identity`);
      result.set(id, node);
    }
    return result;
  }
  const formats = resources("format"), assets = resources("asset");
  function frameRate(id: string): RationalRate {
    const duration = formats.get(id)?.attributes.frameDuration;
    if (!duration) throw new Error("Missing FCPXML format frameDuration");
    const match = /^([0-9]+)(?:\/([0-9]+))?s$/.exec(duration);
    if (!match) throw new Error("Invalid FCPXML frameDuration");
    return rate({ numerator: Number(match[2] ?? 1), denominator: Number(match[1]) });
  }
  const sequenceRate = frameRate(sequence.attributes.format), spine = child(sequence, "spine");
  if (!spine) throw new Error("Missing FCPXML spine");
  const spans: SourceSpan[] = []; let cursor = 0n;
  for (const clip of spine.children) {
    if (!["asset-clip", "gap"].includes(clip.name)) throw new Error("Only flat asset clips/gaps are supported in FCPXML");
    if (clip.children.some(node => !["metadata", "note", "keyword", "rating", "marker"].includes(node.name))) throw new Error("Nested, adjusted or retimed FCPXML clips are unsupported");
    if (clip.attributes.lane && clip.attributes.lane !== "0") throw new Error("Non-primary FCPXML lanes are unsupported");
    const start = clip.attributes.offset === undefined ? cursor : rationalSeconds(clip.attributes.offset, "offset"), duration = rationalSeconds(clip.attributes.duration, "duration");
    if (duration <= 0n) throw new Error("Nonpositive FCPXML duration");
    if (start < cursor) throw new Error("Overlapping or reordered FCPXML spine entries are unsupported");
    cursor = start + duration;
    if (clip.name === "gap") continue;
    if (clip.attributes.enabled === "0") throw new Error("Disabled FCPXML clips cannot map visible content");
    const asset = assets.get(clip.attributes.ref); if (!asset) throw new Error("Unresolved FCPXML asset");
    const alternatives = asset.children.filter(node => node.name === "media-rep" && (!node.attributes.kind || node.attributes.kind === "original-media"));
    const path = asset.attributes.src ?? (alternatives.length === 1 ? alternatives[0].attributes.src : undefined);
    if (!path) throw new Error("Ambiguous/unreadable FCPXML asset media");
    const origin = rationalSeconds(asset.attributes.start ?? "0s", "asset start");
    const sourceStart = rationalSeconds(clip.attributes.start ?? asset.attributes.start ?? "0s", "clip start") - origin;
    const sourceEnd = sourceStart + duration;
    if (asset.attributes.duration && sourceEnd > rationalSeconds(asset.attributes.duration, "asset duration")) throw new Error("Source exceeds FCPXML asset duration");
    spans.push({ id: clip.attributes.name ?? `offline:clip:${spans.length}`, sourceId: clip.attributes.ref, sourcePath: path, start, end: start + duration, sourceStart, sourceEnd, sourceRate: frameRate(asset.attributes.format ?? sequence.attributes.format), flags: [] });
  }
  return validateSpans({ format: "fcpxml", sequenceName: "", frameRate: sequenceRate, spans, flags: ["flat_primary_spine_only"] });
}
function otio(contents: string, options: SourceMapOptions): SourceTimeline {
  if (options.sequence_index) throw new Error("OTIO input contains one timeline");
  const snapshot = inspectOtio(contents);
  if (!snapshot.complete) throw new Error(`OTIO mapping refuses unresolved timing/loss warnings: ${snapshot.warnings[0]}`);
  const kind = options.track_type === "audio" ? "Audio" : "Video";
  const index = options.track_index ?? 0;
  const selected = snapshot.tracks.filter(track => track.kind === kind)[index]; if (!selected) throw new Error("OTIO track is absent");
  const raw = JSON.parse(contents), tracks = raw.tracks.children;
  const trackIndex = snapshot.tracks.indexOf(selected), rawEntries = tracks[trackIndex].children;
  const spans: SourceSpan[] = [];
  for (const [entryIndex, entry] of selected.entries.entries()) {
    if (entry.kind === "gap") continue;
    if (entry.kind !== "clip" || entry.effects.length) throw new Error("OTIO nests/transitions/effects are not mapped");
    if (!entry.media_reference) throw new Error("OTIO clip has no external media");
    const reference = record(rawEntries[entryIndex].media_reference, "media_reference");
    let origin = 0n; const flags: string[] = [];
    if (reference.available_range != null) {
      const available = record(reference.available_range, "available_range");
      origin = ticks(rationalTime(available.start_time, "available start").ticks);
      const length = ticks(rationalTime(available.duration, "available duration").ticks);
      if (ticks(entry.source_start_ticks) < origin || ticks(entry.source_start_ticks) + ticks(entry.duration_ticks) > origin + length) throw new Error("OTIO clip lies outside available media");
    } else {
      if (!options.assume_otio_zero_origin) throw new Error("OTIO media origin is unknown; provide available_range or explicitly assume zero origin");
      flags.push("assumed_zero_media_origin");
    }
    const sourceStart = ticks(entry.source_start_ticks) - origin;
    spans.push({ id: entry.id, sourceId: entry.id, sourcePath: entry.media_reference, start: ticks(entry.record_start_ticks), end: ticks(entry.record_start_ticks) + ticks(entry.duration_ticks), sourceStart, sourceEnd: sourceStart + ticks(entry.duration_ticks), sourceRate: entry.source_rate, flags });
  }
  return validateSpans({ format: "otio", sequenceName: snapshot.name, frameRate: snapshot.rate, spans, flags: [] });
}
export function parseSourceTimeline(contents: string, options: SourceMapOptions): SourceTimeline {
  contents = contents.replace(/^\uFEFF/, "");
  if (contents.trimStart().startsWith("{")) return otio(contents, options);
  const root = parseInterchangeXml(contents);
  if (root.name === "xmeml") return xmeml(root, options);
  if (root.name === "fcpxml") return fcpxml(root, options);
  throw new Error("Mapping requires FCP7 xmeml, flat FCPXML or the supported OTIO subset");
}
