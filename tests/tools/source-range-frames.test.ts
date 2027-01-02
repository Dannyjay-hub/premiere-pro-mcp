import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { getCompetitorGapTools } from "../../src/tools/competitor-gaps.js";
import { getTimelineTools } from "../../src/tools/timeline.js";
import { sourceRangeHost } from "../helpers/source-range-host.js";

const T = 254016000000;
const sent = vi.mocked(sendCommand);
const NTSC24 = 24000 / 1001, NTSC30 = 30000 / 1001, NTSC60 = 60000 / 1001;
const clock = (ticks: number) => ({ ticks: String(Math.round(ticks)), seconds: ticks / T });

interface Model {
  media: number;
  sequence: number;
  /** Real sample rate of the sound; 48 kHz unless the metadata says otherwise. */
  sampleRate?: number;
  metadata?: string;
  mediaSeconds?: number;
  nested?: boolean;
}

/**
 * Premiere 26.5.2 as measured live: a mark floors to the media's own frame or
 * sample, and placing the clip floors it again to a sequence frame, separately
 * for picture and sound. The destination rounds to the nearest sequence frame.
 * Marking picture and sound together (media type 4) uses the picture's frames
 * for both. Placed clips always get a new node ID.
 */
function premiere(model: Model) {
  const h = sourceRangeHost();
  const frame = Math.round(T / model.sequence), mediaFrame = T / model.media, sample = T / (model.sampleRate ?? 48000);
  const end = Math.round((model.mediaSeconds ?? 20) * model.media) * mediaFrame;
  const marks: Record<number, [number, number]> = { 1: [0, end], 2: [0, end] };
  const floorTo = (ticks: number, grid: number) => Math.floor(ticks / grid + 1e-9) * grid;
  let separate = false;
  const write = (index: 0 | 1) => (seconds: number, kind: number) => {
    for (const stream of kind === 4 ? [1, 2] : [kind]) marks[stream][index] = floorTo(seconds * T, kind === 2 ? sample : mediaFrame);
    separate = kind !== 4;
  };
  const read = (index: 0 | 1) => (kind = 4) => clock(marks[kind === 4 ? 1 : kind][index]);
  Object.assign(h.item, {
    getProjectMetadata: () => model.metadata ?? "",
    getFootageInterpretation: () => ({ frameRate: model.nested ? 2.75e-8 : model.media }),
    getInPoint: read(0), getOutPoint: read(1), setInPoint: write(0), setOutPoint: write(1),
  });
  h.seq.timebase = String(frame);
  if (model.nested) {
    h.item.isSequence = () => true;
    (h.context as any).app.project.sequences = { numSequences: 1, 0: { projectItem: h.item, timebase: String(Math.round(mediaFrame)) } };
  }
  let count = 0;
  const lists = { 1: [] as any[], 2: [] as any[] };
  const tracks = { 1: h.seq.videoTracks[0], 2: h.seq.audioTracks[0] };
  const publish = () => {
    for (const kind of [1, 2] as const) tracks[kind].clips = { numItems: lists[kind].length, ...lists[kind] };
  };
  publish();
  const place = (at: any, kinds: readonly (1 | 2)[]) => {
    const start = Number(typeof at === "object" ? at.ticks : at);
    for (const kind of kinds) {
      const inside = floorTo(marks[kind][0], frame), outside = floorTo(marks[kind][1], frame);
      const from = Math.round(start / frame) * frame + (model.nested && separate ? inside : 0), to = from + outside - inside;
      lists[kind] = lists[kind].filter((clip) => Number(clip.end.ticks) <= from + 2 || Number(clip.start.ticks) >= to - 2);
      lists[kind].push({ nodeId: `clip-${++count}`, projectItem: h.item, start: clock(from), end: clock(to), inPoint: clock(inside), outPoint: clock(outside) });
    }
    publish();
    return true;
  };
  h.seq.overwriteClip = (_item: unknown, at: unknown) => place(at, [1, 2]);
  tracks[1].overwriteClip = (_item: unknown, at: unknown) => place(at, [1]);
  tracks[2].overwriteClip = (_item: unknown, at: unknown) => place(at, [2]);
  (h.context as any).__insertClipHonoringSyncLock = (_seq: unknown, _item: unknown, at: unknown) => {
    place(at, [1, 2]);
    return { ok: true, data: { verified: true, insertedTrackItems: [], splitRemainders: [], placedOnVideoTrack: true, placedOnAudioTrack: true } };
  };
  sent.mockImplementation(async (script) => h.run(script));
  const frames = (kind: 1 | 2) => lists[kind].map((clip) => ({
    start: Math.round(Number(clip.start.ticks) / frame),
    in: Math.round(Number(clip.inPoint.ticks) / frame),
    length: Math.round((Number(clip.end.ticks) - Number(clip.start.ticks)) / frame),
  }));
  return { item: h.item, marks, frames, frame, end };
}

const overwrite = (args: Record<string, unknown>) => getAdvancedTools({}).overwrite_clip.handler({ item_id: 'source"\\id', start_seconds: 0, ...args } as any) as Promise<any>;

beforeEach(() => { sent.mockReset(); });

describe("source times between sequence frames", () => {
  const rates = [["25", 25], ["23.976", NTSC24], ["29.97", NTSC30], ["59.94", NTSC60]] as const;
  const pairs = rates.flatMap(([mediaName, media]) => rates.map(([sequenceName, sequence]) => [mediaName, sequenceName, media, sequence] as const));

  it.each(pairs)("%s media in a %s sequence keeps picture and sound together", async (_media, _sequence, media, sequence) => {
    for (const from of [2.5, 3, 7.013]) {
      const host = premiere({ media, sequence });
      const result = await overwrite({ source_in_seconds: from, source_out_seconds: from + 1 });
      expect(result.error).toBeUndefined();
      const [picture] = host.frames(1), [sound] = host.frames(2);
      expect(sound).toEqual(picture);
      // At most about one media frame from the requested start.
      expect(Math.abs(picture.in - from * sequence)).toBeLessThanOrEqual(Math.max(1, sequence / media) + 0.01);
      // Slow media cannot end on every frame of a faster sequence.
      expect(Math.abs(picture.length - sequence)).toBeLessThanOrEqual(Math.max(1, sequence / media));
      expect(result.data.sourceRange.marksRestored).toBe(true);
      expect(result.data.sourceRange.applied.inTicks).toBe(String(picture.in * host.frame));
    }
  });

  it("stays inside media that ends before the next sequence frame", async () => {
    const host = premiere({ media: 25, sequence: NTSC30, mediaSeconds: 4 });
    const result = await overwrite({ source_in_seconds: 3, source_out_seconds: 4 });
    expect(result.error).toBeUndefined();
    const [picture] = host.frames(1);
    expect(host.frames(2)).toEqual([picture]);
    expect((picture.in + picture.length) * host.frame).toBeLessThanOrEqual(host.end);
  });

  it.each([
    ["add_to_timeline", (range: object) => getTimelineTools({}).add_to_timeline.handler({ item_id: 'source"\\id', start_seconds: 0, scope: "target_tracks", ...range } as any)],
    ["add_to_timeline_batch", (range: object) => getCompetitorGapTools({}).add_to_timeline_batch.handler({ clips: [{ item_id: 'source"\\id', start_seconds: 0, ...range }] } as any)],
  ])("%s verifies the range it placed", async (_name, call) => {
    const host = premiere({ media: 25, sequence: NTSC30 });
    const result: any = await call({ source_in_seconds: 3, source_out_seconds: 4 });
    expect(result.error).toBeUndefined();
    expect(host.frames(2)).toEqual(host.frames(1));
  });
});

describe("putting the item's own marks back", () => {
  it.each([["29.97", NTSC30, 717], ["59.94", NTSC60, 719]])("accepts an unmarked %s clip whose sound ends between samples", async (_name, rate, frameCount) => {
    const host = premiere({ media: rate, sequence: rate, mediaSeconds: frameCount / rate });
    const original = host.marks[2][1];
    expect(original / (T / 48000) % 1).toBeGreaterThan(0.01);
    const result = await overwrite({ source_in_seconds: 3, source_out_seconds: 4 });
    expect(result.error).toBeUndefined();
    expect(result.data.sourceRange.marksRestored).toBe(true);
    // The next whole sample, so a later whole-clip placement keeps its last frame.
    expect(host.marks[2][1]).toBeGreaterThanOrEqual(original);
    expect(host.marks[2][1] - original).toBeLessThan(T / 48000);
  });

  it("uses the sound's own rate from the Audio Info column", async () => {
    const metadata = "<p:Column.Intrinsic.MediaTimebase>29.97 fps</p:Column.Intrinsic.MediaTimebase><p:Column.Intrinsic.AudioInfo>44100 Hz - 16-bit - Mono</p:Column.Intrinsic.AudioInfo>";
    const host = premiere({ media: NTSC30, sequence: NTSC30, sampleRate: 44100, metadata });
    const result = await overwrite({ source_in_seconds: 5.3, source_out_seconds: 6.3 });
    expect(result.error).toBeUndefined();
    expect(result.data.sourceRange.marksRestored).toBe(true);
    expect(host.frames(2)).toEqual(host.frames(1));
  });
});

describe("another part of a clip that already starts there", () => {
  it("verifies the swap instead of calling it an earlier placement", async () => {
    const host = premiere({ media: 25, sequence: 25 });
    await overwrite({ source_in_seconds: 2, source_out_seconds: 3 });
    const result = await overwrite({ source_in_seconds: 8, source_out_seconds: 9 });
    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({ verified: true, placedOnVideoTrack: true, placedOnAudioTrack: true });
    expect(host.frames(1)).toEqual([{ start: 0, in: 200, length: 25 }]);
  });
});

describe("a sequence used as a clip", () => {
  it.each([["25", 25, 25], ["23.976", NTSC24, 25], ["29.97", NTSC30, NTSC30], ["25 in 29.97", 25, NTSC30]])("places a range of a %s sequence where it was asked for", async (_name, media, sequence) => {
    const host = premiere({ media, sequence, nested: true });
    const result = await overwrite({ start_seconds: 2, source_in_seconds: 3, source_out_seconds: 4 });
    expect(result.error).toBeUndefined();
    const [picture] = host.frames(1);
    expect(picture.start).toBe(Math.round(2 * sequence));
    expect(host.frames(2)).toEqual([picture]);
    expect(result.data.sourceRange.marksRestored).toBe(true);
  });
});

describe("while editing is locked", () => {
  it("passes on the lock and how to clear it instead of blaming the clip", async () => {
    const error = "HOST_RECOVERY_REQUIRED: inspect recovery first.";
    sent.mockResolvedValue({ success: false, error } as any);
    const result = await overwrite({ source_in_seconds: 3, source_out_seconds: 4 });
    expect(result).toMatchObject({ success: false, data: { outcome: "not_applied" } });
    expect(result.error).toContain(error);
    expect(result.error).not.toContain("Source media inspection failed");
  });
});
