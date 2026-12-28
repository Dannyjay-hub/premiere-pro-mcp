import { createContext, runInContext } from "node:vm";
import { parse } from "acorn";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCmx3600Edl } from "../../src/ai/edl-export.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getEditorRequestTools } from "../../src/tools/editor-requests.js";

const TICKS = 254016000000n;
const SAMPLE = TICKS / 48000n;
const seconds = (value: bigint) => Number(value) / Number(TICKS);
const frame = (count: number, numerator: number) => (BigInt(count) * TICKS * 1001n) / BigInt(numerator);

/** A clip as the export readback reports it: float seconds plus the exact ticks they came from. */
function clip(name: string, start: bigint, end: bigint, inPoint = 0n, mediaStart = 0n) {
  const outPoint = inPoint + (end - start);
  return {
    name, enabled: true, speed: 100,
    startSeconds: seconds(start), endSeconds: seconds(end), inPointSeconds: seconds(inPoint), outPointSeconds: seconds(outPoint), mediaStartSeconds: seconds(mediaStart),
    startTicks: String(start), endTicks: String(end), inPointTicks: String(inPoint), outPointTicks: String(outPoint), mediaStartTicks: String(mediaStart),
  };
}

function sequence(numerator: number, clips: unknown[], extra: Record<string, unknown> = {}, type = "video") {
  return { name: "Exact", id: "1", frameRate: numerator / 1001, zeroPointSeconds: 0, dropFrame: false, tracks: [{ type, index: 0, clips }], ...extra };
}

describe("export_sequence_edl exact ticks", () => {
  const tenHours = 36036n * TICKS;
  const halfFrameClips = [
    clip("Audio 1", tenHours + 5005n * SAMPLE, tenHours + 7007n * SAMPLE, 5005n * SAMPLE, tenHours),
    clip("Audio 2", tenHours + 7007n * SAMPLE, tenHours + 9009n * SAMPLE, 7007n * SAMPLE, tenHours),
  ];

  it("keeps one-frame audio clips on half-frame edges far from the start", () => {
    const result = buildCmx3600Edl(sequence(24000, halfFrameClips, { zeroPointSeconds: 36036, zeroPointTicks: String(tenHours) }, "audio"), { track_type: "audio" });
    expect(result.events.map((event) => [event.record_in, event.record_out, event.source_in, event.source_out])).toEqual([
      ["20:00:00:03", "20:00:00:04", "10:00:00:03", "10:00:00:04"],
      ["20:00:00:04", "20:00:00:05", "10:00:00:04", "10:00:00:05"],
    ]);
  });

  it("falls back to seconds for missing or malformed ticks", () => {
    const entry = clip("Hour", frame(86_400, 24000), frame(86_424, 24000));
    for (const bad of [undefined, null, "", "NaN", "-0", "1.5", 12]) {
      const result = buildCmx3600Edl(sequence(24000, [{ ...entry, startTicks: bad, endTicks: bad, inPointTicks: bad, outPointTicks: bad, mediaStartTicks: bad }], { zeroPointTicks: bad }));
      expect([result.events[0].record_in, result.events[0].record_out]).toEqual(["01:00:00:00", "01:00:01:00"]);
    }
  });

  it("uses an explicit record start instead of the zero point ticks", () => {
    const snapshot = sequence(24000, [clip("First", 0n, frame(24, 24000))], { zeroPointSeconds: 36036, zeroPointTicks: String(tenHours) });
    expect(buildCmx3600Edl(snapshot).events[0].record_in).toBe("10:00:00:00");
    expect(buildCmx3600Edl(snapshot, { record_start_seconds: 3603.6 }).events[0].record_in).toBe("01:00:00:00");
    expect(buildCmx3600Edl(snapshot, { record_start_seconds: 0 }).events[0].record_in).toBe("00:00:00:00");
  });

  it("reads the out point ticks of a retimed clip", () => {
    const retimed = { ...clip("Fast", 0n, frame(24, 24000), frame(86_400, 24000)), speed: 200, outPointTicks: String(frame(86_448, 24000)), outPointSeconds: seconds(frame(86_448, 24000)) };
    const [event] = buildCmx3600Edl(sequence(24000, [retimed])).events;
    expect([event.source_in, event.source_out]).toEqual(["01:00:00:00", "01:00:02:00"]);
  });
});

describe("export_sequence_edl frame_rate that only relabels the sequence", () => {
  it.each([
    [24000, 24, 86_400, "01:00:00:00"],
    [30000, 29.97, 1_080_000, "10:00:00:00"],
    [30000, 30, 1_080_000, "10:00:00:00"],
    [48000, 50, 180_000, "01:00:00:00"],
    [60000, 59.94, 2_160_000, "10:00:00:00"],
    [60000, 60, 2_160_000, "10:00:00:00"],
  ])("%d/1001 written as %d counts the true frames", (numerator, frameRate, count, expected) => {
    const snapshot = sequence(numerator, [clip("Mark", frame(count, numerator), frame(count + 10, numerator))]);
    expect(buildCmx3600Edl(snapshot, { frame_rate: frameRate }).events[0].record_in).toBe(expected);
  });

  it("matches the default list when frame_rate repeats the default label", () => {
    const snapshot = sequence(60000, [clip("Mark", frame(648_000, 60000), frame(648_060, 60000))], { dropFrame: true });
    expect(buildCmx3600Edl(snapshot, { frame_rate: 59.94 }).edl).toBe(buildCmx3600Edl(snapshot).edl);
  });

  it("still converts when a different rate is asked for", () => {
    const hour = 3600n * TICKS;
    const snapshot = sequence(24000, [clip("Hour", hour, hour + TICKS)]);
    expect(buildCmx3600Edl(snapshot, { frame_rate: 25 }).events[0].record_in).toBe("01:00:00:00");
    expect(buildCmx3600Edl(snapshot, { frame_rate: 30 }).events[0].record_in).toBe("01:00:00:00");
  });
});

describe("export_sequence_edl host readback", () => {
  const send = vi.mocked(sendCommand);
  beforeEach(() => { send.mockReset(); });

  it("returns the host's ticks and exports exact timecode from them", async () => {
    const time = (ticks: bigint) => ({ ticks: String(ticks), seconds: seconds(ticks) });
    const start = 36036n * TICKS;
    const hostClip = (name: string, from: bigint, to: bigint) => ({
      nodeId: name, name, start: time(start + from), end: time(start + to), inPoint: time(from), outPoint: time(to),
      isDisabled: () => false, getSpeed: () => 1, projectItem: { name, startTime: () => time(start) },
    });
    const clips = Object.assign([hostClip("A1", 5005n * SAMPLE, 7007n * SAMPLE), hostClip("A2", 7007n * SAMPLE, 9009n * SAMPLE)], { numItems: 2 });
    const sequenceObject = { name: "Mix", sequenceID: "9", timebase: "10594584000", zeroPoint: String(start), videoDisplayFormat: 110, videoTracks: Object.assign([], { numTracks: 0 }), audioTracks: Object.assign([{ name: "A1", clips }], { numTracks: 1 }) };
    const context = createContext({
      app: { project: { activeSequence: sequenceObject, sequences: Object.assign([sequenceObject], { numSequences: 1 }) }, enableQE() {} },
      $: { os: "Macintosh", global: {} },
      File: function (this: { fsName: string }, file: string) { this.fsName = file; },
      Time: function (this: { ticks: string }) { this.ticks = "0"; },
    });
    runInContext(getHelpersSource(), context);
    let readback: Record<string, unknown> = {};
    send.mockImplementation(async (script: string) => {
      parse(script, { ecmaVersion: 3 });
      const reply = JSON.parse(String(runInContext(script, context)));
      readback = reply.data;
      return reply.success === false ? { success: false, error: reply.error } : { success: true, data: reply.data };
    });
    const result = await getEditorRequestTools({ tempDir: "/tmp/edl-exact-ticks", timeoutMs: 1000 }).export_sequence_edl.handler({ track_type: "audio" });
    expect(result.error).toBeUndefined();
    expect(readback).toMatchObject({ zeroPointTicks: String(start), tracks: [{ clips: [{ startTicks: String(start + 5005n * SAMPLE), mediaStartTicks: String(start) }, {}] }] });
    expect((result.data as { events: Array<{ record_in: string; record_out: string }> }).events.map((event) => [event.record_in, event.record_out])).toEqual([
      ["20:00:00:03", "20:00:00:04"],
      ["20:00:00:04", "20:00:00:05"],
    ]);
  });
});
