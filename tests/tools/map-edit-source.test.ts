import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir, cleanupTempDirs } from "../helpers/temp-dir.js";
import { mapEditRanges, validateMappingInput } from "../../src/interchange/source-mapping.js";
import { parseInterchangeXml } from "../../src/interchange/xml-tree.js";
import { getInterchangeWorkflowTools } from "../../src/tools/interchange-workflows.js";
import { capabilityForTool, resolveCapabilities } from "../../src/security/capabilities.js";
import { collectTools } from "../../src/server.js";
const directory = makeTempDir("edit-source-map-");
const source = join(directory, 'raw "speaker" & one.mov'), other = join(directory, "other.mov");
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const rate = (base = 25, ntsc = false) => `<rate><timebase>${base}</timebase><ntsc>${ntsc ? "TRUE" : "FALSE"}</ntsc></rate>`;
const file = (id = "raw", path = source, base = 25) => `<file id="${id}"><name>Raw</name><pathurl>${escape(pathToFileURL(path).href)}</pathurl>${rate(base)}<duration>100000</duration></file>`;
const clip = (id: string, start: number, end: number, inside: number, out: number, media = '<file id="raw"/>', extra = "") => `<clipitem id="${id}"><name>Speech speed notes</name><start>${start}</start><end>${end}</end><in>${inside}</in><out>${out}</out>${media}${extra}</clipitem>`;
const document = (clips = clip("a", 0, 50, 250, 300, file()) + clip("b", 50, 100, 500, 550), base = 25, ntsc = false, extraTracks = "") => `<?xml version="1.0"?><!DOCTYPE xmeml><xmeml version="5"><sequence id="edit"><name>Edited program</name>${rate(base, ntsc)}<media><video><track>${clips}</track>${extraTracks}</video></media></sequence></xmeml>`;
const args = (start = 1, end = 3) => ({ path: join(directory, "edit.xml"), source_media: source, ranges: [{ start_seconds: start, end_seconds: end }] });
afterAll(cleanupTempDirs);

describe("FCP7 edit-to-source mapping", () => {
  it("splits a range at a removed pause without reintroducing the omitted source", () => {
    const result = mapEditRanges(document(), args());
    const range = result.ranges[0];
    expect(range.fully_mapped).toBe(true);
    expect(range.flags).toEqual(expect.arrayContaining(["crosses_cut", "source_discontinuity"]));
    expect(range.segments.map(item => [item.applied_source.start_seconds, item.applied_source.end_seconds])).toEqual([[11, 12], [20, 21]]);
    expect(range.discontinuities[0]).toMatchObject({ kind: "removed_source_material", omitted_source: { start_seconds: 12, end_seconds: 20 } });
  });
  it("preserves an exclusive cut boundary instead of adding a source frame", () => {
    expect(mapEditRanges(document(), args(0, 2)).ranges[0].segments).toMatchObject([{ applied_source: { start_seconds: 10, end_seconds: 12 } }]);
    expect(mapEditRanges(document(), args(2, 4)).ranges[0].segments).toMatchObject([{ applied_source: { start_seconds: 20, end_seconds: 22 } }]);
  });
  it("reports reordered/repeated material rather than calling it a removed pause", () => {
    const result = mapEditRanges(document(clip("a", 0, 50, 500, 550, file()) + clip("b", 50, 100, 250, 300)), args());
    expect(result.ranges[0].discontinuities[0]).toMatchObject({ kind: "reordered_or_repeated_source" });
    expect(result.ranges[0].discontinuities[0]).not.toHaveProperty("omitted_source");
  });
  it("keeps timeline gaps and other sources explicitly unmapped", () => {
    const xml = document(clip("a", 0, 25, 250, 275, file()) + clip("b", 50, 75, 500, 525, file("other", other)));
    const result = mapEditRanges(xml, args(0, 3)).ranges[0];
    expect(result.fully_mapped).toBe(false);
    expect(result.unmapped.map(item => item.reason)).toEqual(["timeline_gap", "different_source"]);
  });
  it("uses declared sequence-frame units across differing rates and applies mixed-rate offsets", () => {
    const xml = document(clip("a", 0, 25, 25, 50, file("raw", source, 50), "<mixedratesoffset>1</mixedratesoffset>"));
    const result = mapEditRanges(xml, args(0, 1)).ranges[0].segments[0];
    expect(result.requested_source).toMatchObject({ start_seconds: 1.02, end_seconds: 2.02 });
    expect(result.source_rate).toEqual({ numerator: 50, denominator: 1 });
    expect(result.flags).toContain("mixed_rates_offset_applied");
  });
  it("supports an explicit source-frame-unit producer override", () => {
    const xml = document(clip("a", 0, 25, 50, 100, file("raw", source, 50)));
    expect(() => mapEditRanges(xml, args(0, 1))).toThrow(/durations differ/);
    expect(mapEditRanges(xml, { ...args(0, 1), fcp7_source_frame_units: "source" }).ranges[0].segments[0].applied_source).toMatchObject({ start_seconds: 1, end_seconds: 2 });
  });
  it("treats a one-frame source/edit mismatch as exporter rounding and keeps the edit duration", () => {
    // Remote-recorder FCP7 exports round In/Out and Start/End separately: 54 edit frames against 55 source frames.
    const xml = document(clip("a", 0, 54, 100, 155, file()) + clip("b", 54, 100, 200, 245));
    const result = mapEditRanges(xml, args(0, 4));
    const [first, second] = result.ranges[0].segments;
    expect(first.applied_source).toMatchObject({ start_seconds: 4, end_seconds: 6.16 });
    expect(first.flags).toContain("source_out_rounded_one_frame");
    expect(second.applied_source).toMatchObject({ start_seconds: 8, end_seconds: 9.84 });
    expect(second.flags).toContain("source_out_rounded_one_frame");
    expect(result.ranges[0].flags).toContain("source_out_rounded_one_frame");
  });
  it("still refuses a two-frame source/edit mismatch as a retime", () => {
    expect(() => mapEditRanges(document(clip("a", 0, 50, 100, 152, file())), args(0, 1))).toThrow(/durations differ/);
  });
  it("reads an interchange file larger than the generic 20,000-element gate", () => {
    const filler = Array.from({ length: 1500 }, (_, i) => clip(`f${i}`, i * 10, i * 10 + 10, i * 10, i * 10 + 10)).join("");
    const xml = document(undefined, 25, false, `<track>${filler}</track><track>${filler.replace(/id="f/g, 'id="g')}</track>`);
    expect((xml.match(/<[A-Za-z]/g) ?? []).length).toBeGreaterThan(20_000);
    expect(mapEditRanges(xml, args()).ranges[0].fully_mapped).toBe(true);
  });
  it("uses the exact NTSC frame clock", () => {
    const xml = document(clip("a", 0, 48, 240, 288, `<file id="raw"><pathurl>${escape(pathToFileURL(source).href)}</pathurl>${rate(24, true)}</file>`), 24, true);
    const result = mapEditRanges(xml, args(0, 1.001));
    expect(result.frame_rate).toEqual({ numerator: 24000, denominator: 1001 });
    expect(result.ranges[0].applied_edit.end_ticks).toBe("254270016000");
    expect(result.ranges[0].segments[0].applied_source).toMatchObject({ start_seconds: 10.01, end_seconds: 11.011 });
  });
  it("requires an explicit index for multiple sequences and respects selected tracks", () => {
    const body = document().replace('</xmeml>', document().slice(document().indexOf('<sequence'), document().lastIndexOf('</xmeml>')) + '</xmeml>');
    expect(() => mapEditRanges(body, args())).toThrow(/sequence_index/);
    expect(mapEditRanges(body, { ...args(), sequence_index: 1 }).ranges[0].fully_mapped).toBe(true);
    const twoTracks = document(clip("a", 0, 50, 250, 300, file()), 25, false, `<track>${clip("b", 0, 50, 500, 550, file("second", other))}</track>`);
    expect(() => mapEditRanges(twoTracks, { ...args(0, 1), source_media: other })).toThrow(/absent/);
    expect(mapEditRanges(twoTracks, { ...args(0, 1), source_media: other, track_index: 1 }).ranges[0].fully_mapped).toBe(true);
  });
  it("requires an exact source path/URL or asset ID, never a basename guess", () => {
    expect(mapEditRanges(document(), { ...args(), source_media: "raw" }).ranges[0].fully_mapped).toBe(true);
    expect(() => mapEditRanges(document(), { ...args(), source_media: 'raw "speaker" & one.mov' })).toThrow(/absent/);
  });
  it.each([
    () => document(clip("a", 0, 50, 250, 298, file())),
    () => document(clip("a", 0, 50, 250, 300, file()) + clip("b", 25, 75, 500, 550)),
    () => document(clip("a", 0, 50, 250, 300, file(), '<filter><effect><effectid>timeremap</effectid></effect></filter>')),
    () => document(clip("a", 0, 50, 250, 300, file(), '<sequence/>')),
    () => document(clip("a", 0, 50, 250, 300, file(), '<enabled>FALSE</enabled>')),
    () => document(clip("a", -1, 50, 250, 300, file())),
    () => document(clip("a", 0, 50, 250, 300, file()) + '<transitionitem/>'),
  ])("refuses unsupported timing/visibility instead of silently linearizing it", build => expect(() => mapEditRanges(build(), args(0, 1))).toThrow());
  it("preserves every word row, including one that collapses after snapping", () => {
    const result = mapEditRanges(document(), { path: args().path, source_media: source, words: [{ word: '"hello" \\ world', start: 1, end: 3 }, { word: "a", start: 0, end: 0.001 }] });
    expect(result.ranges[0]).toMatchObject({ word: '"hello" \\ world', fully_mapped: true });
    expect(result.ranges[1]).toMatchObject({ word: "a", fully_mapped: false, flags: ["collapsed_after_frame_snap"] });
  });
  it("pages input ranges without omitting their identities", () => {
    const result = mapEditRanges(document(), { ...args(), ranges: [{ start_seconds: 0, end_seconds: 1 }, { start_seconds: 2, end_seconds: 3 }], range_offset: 1, range_limit: 1 });
    expect(result.pagination).toMatchObject({ total_ranges: 2, offset: 1, returned: 1, next_offset: null });
    expect(result.ranges[0].input_index).toBe(1);
  });
});

const fcpx = (extra = "") => `<fcpxml version="1.10"><resources><format id="f" frameDuration="1/25s"/><asset id="r" src="${escape(pathToFileURL(source).href)}" start="3600s" duration="100s" format="f"/></resources><library><event><project><sequence format="f" tcStart="0s"><spine><asset-clip ref="r" offset="0s" start="3610s" duration="2s"/>${extra}</spine></sequence></project></event></library></fcpxml>`;
it("maps a flat FCPXML spine and subtracts the asset timecode origin", () => {
  const result = mapEditRanges(fcpx('<asset-clip ref="r" offset="2s" start="3620s" duration="2s"/>'), { ...args(), source_media: "r" });
  expect(result.ranges[0].segments.map(item => item.applied_source.start_seconds)).toEqual([11, 20]);
});
it.each([fcpx('<asset-clip ref="r" offset="1s" start="3620s" duration="2s"/>'), fcpx().replace('duration="2s"/>', 'duration="2s"><timeMap/></asset-clip>'), fcpx().replace('tcStart="0s"', 'tcStart="3600s"')])("refuses unsupported FCPXML composition/origin", contents => expect(() => mapEditRanges(contents, args())).toThrow());

const rt = (value: number, rate = 25) => ({ OTIO_SCHEMA: "RationalTime.1", value, rate });
const timeRange = (start: number, duration: number, rate = 25) => ({ OTIO_SCHEMA: "TimeRange.1", start_time: rt(start, rate), duration: rt(duration, rate) });
function otio(origin: number | null = 90000) {
  return JSON.stringify({ OTIO_SCHEMA: "Timeline.1", name: "Edit", global_start_time: rt(0), tracks: { OTIO_SCHEMA: "Stack.1", children: [{ OTIO_SCHEMA: "Track.1", kind: "Video", name: "V1", children: [
    { OTIO_SCHEMA: "Clip.2", name: "First", source_range: timeRange((origin ?? 0) + 250, 50), media_reference: { OTIO_SCHEMA: "ExternalReference.1", target_url: pathToFileURL(source).href, available_range: origin === null ? null : timeRange(origin, 10000) } },
    { OTIO_SCHEMA: "Clip.2", name: "Second", source_range: timeRange((origin ?? 0) + 500, 50), media_reference: { OTIO_SCHEMA: "ExternalReference.1", target_url: pathToFileURL(source).href, available_range: origin === null ? null : timeRange(origin, 10000) } },
  ] }] } });
}
it("reuses OTIO timing and removes the declared media timecode origin", () => {
  const result = mapEditRanges(otio(), args());
  expect(result.ranges[0].segments.map(item => item.applied_source.start_seconds)).toEqual([11, 20]);
});
it("requires an explicit assumption when OTIO lacks its media origin", () => {
  expect(() => mapEditRanges(otio(null), args())).toThrow(/origin is unknown/);
  expect(mapEditRanges(otio(null), { ...args(), assume_otio_zero_origin: true }).ranges[0].flags).toContain("assumed_zero_media_origin");
});

describe("local boundary, validation and XML safety", () => {
  it("uses the existing bounded XML gate for entities, duplicate attributes and well-formedness", () => {
    expect(() => parseInterchangeXml('<!DOCTYPE xmeml [<!ENTITY leak SYSTEM "file:///private/secret">]><xmeml>&leak;</xmeml>')).toThrow();
    expect(() => parseInterchangeXml('<xmeml a="1" a="2"/>')).toThrow();
    expect(() => parseInterchangeXml('<xmeml><sequence></xmeml>')).toThrow();
    expect(parseInterchangeXml('<xmeml><name><![CDATA[A & B]]></name></xmeml>').children[0].text).toBe("A & B");
  });
  it.each([{ ranges: [], words: [] }, { ranges: [{ start_seconds: 2, end_seconds: 1 }] }, { ranges: [{ start_seconds: Infinity, end_seconds: 2 }] }, { words: [{ word: "a", start: -1, end: 1 }] }, { ranges: [{ start_seconds: 0, end_seconds: 1 }], track_index: -1 }])("rejects invalid inputs %j", invalid => expect(() => validateMappingInput({ path: args().path, source_media: source, ...invalid } as any)).toThrow());
  it("reads and hashes only the caller-selected interchange file, never its media references", async () => {
    writeFileSync(args().path, document());
    const tool = getInterchangeWorkflowTools({}).map_edit_ranges_to_source;
    const result = await tool.handler(args());
    expect(result).toMatchObject({ success: true, data: { hostVerified: false, mutatesProject: false, artifact: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
  });
  it("keeps missing/malformed files as failures and requires filesystem authority", async () => {
    const tool = getInterchangeWorkflowTools({}).map_edit_ranges_to_source;
    expect(await tool.handler({ ...args(), path: join(directory, "missing.xml") })).toMatchObject({ success: false });
    expect(capabilityForTool("map_edit_ranges_to_source")).toBe("filesystem");
    await expect(collectTools({}, resolveCapabilities("inspect")).map_edit_ranges_to_source.handler(args())).rejects.toThrow(/filesystem/);
    writeFileSync(args().path, document());
    expect(await collectTools({}, resolveCapabilities("filesystem")).map_edit_ranges_to_source.handler(args())).toMatchObject({ success: true });
  });
});

it("keeps the source frame on screen when a range is shorter than one source frame", () => {
  const xml = document(clip("a", 0, 25, 0, 25, file("raw", source, 1)));
  const row = mapEditRanges(xml, args(0, 0.04)).ranges[0];
  expect(row).toMatchObject({ fully_mapped: true, segments: [{ applied_source: { start_seconds: 0, end_seconds: 1 }, requested_source: { end_seconds: 0.04 } }] });
});
// Frame numbers read from pictures Premiere 26.5.2 exported for these clips.
// A time inside a source frame shows that frame; the nearest one is often the next.
it.each([
  ["23.976 in 25", 24, true, 25, false, 75, [[0, 71], [1, 72], [25, 95], [49, 118]]],
  ["29.97 in 25", 30, true, 25, false, 75, [[0, 89], [1, 91], [25, 119], [49, 148]]],
  ["23.976 in 29.97", 24, true, 30, true, 90, [[0, 72], [1, 72], [30, 96], [59, 119]]],
  ["50 in 29.97", 50, false, 30, true, 120, [[0, 200], [1, 201], [30, 250], [59, 298]]],
] as const)("maps %s to the source frame Premiere shows", (_name, base, ntsc, editBase, editNtsc, inside, samples) => {
  const clock = (value: number, drop: boolean) => drop ? value * 1000 / 1001 : value;
  const media = file("raw", source, base).replace(rate(base), rate(base, ntsc));
  const xml = document(clip("a", 0, 60, inside, inside + 60, media), editBase, editNtsc);
  for (const [frame, shown] of samples) {
    const edit = clock(editBase, editNtsc), raw = clock(base, ntsc);
    const [segment] = mapEditRanges(xml, args(Number((frame / edit).toFixed(9)), Number(((frame + 1) / edit).toFixed(9)))).ranges[0].segments;
    expect(Math.round(segment.applied_source.start_seconds * raw)).toBe(shown);
    expect(Math.round(segment.applied_source.end_seconds * raw)).toBeGreaterThan(shown);
  }
});
it("refuses conflicting file declarations and target clocks", () => {
  const conflicting = document(clip("a", 0, 50, 250, 300, file()) + clip("b", 50, 100, 500, 550, file("raw", other)));
  expect(() => mapEditRanges(conflicting, args())).toThrow(/Conflicting file/);
  const clocks = document(clip("a", 0, 50, 250, 300, file()) + clip("b", 50, 100, 500, 550, file("raw2", source, 50)));
  expect(() => mapEditRanges(clocks, args())).toThrow(/conflicting declared clocks/);
});
it("refuses source ranges outside available media and unknown formats", () => {
  expect(() => mapEditRanges(otio().replace('"value":10000', '"value":10'), args())).toThrow(/outside available media/);
  expect(() => mapEditRanges(document().replace('<duration>100000</duration>', '<duration>200</duration>'), args())).toThrow(/exceeds declared/);
  expect(() => mapEditRanges('<unrelated/>', args())).toThrow(/requires FCP7/);
});
it("bounds result segments and rejects page offsets rather than silently truncating", () => {
  const clips = Array.from({ length: 129 }, (_, i) => clip(String(i), i, i + 1, i, i + 1, i ? '<file id="raw"/>' : file())).join("");
  expect(() => mapEditRanges(document(clips), args(0, 129 / 25))).toThrow(/segment budget/);
  expect(() => mapEditRanges(document(), { ...args(), range_offset: 2 })).toThrow(/exceeds the input/);
});
it("handles escaped entities exactly once and ignores an external DTD without resolving it", () => {
  const node = parseInterchangeXml('<!DOCTYPE xmeml SYSTEM "https://invalid.example/no-request"><xmeml label="&amp;quot; &quot; &apos; &#65; &#x42;"/>');
  expect(node.attributes.label).toBe('&quot; " \' A B');
  expect(() => parseInterchangeXml('<xmeml>&#0;</xmeml>')).toThrow(/invalid character/);
});
