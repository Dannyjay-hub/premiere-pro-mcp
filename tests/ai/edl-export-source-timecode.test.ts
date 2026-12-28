import { createContext, runInContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCmx3600Edl } from "../../src/ai/edl-export.js";
import { parseCmx3600Edl, validateCmx3600Edl } from "../../src/tools/interchange-analysis.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getEditorRequestTools } from "../../src/tools/editor-requests.js";

const TICKS = 254016000000;

type Source = { start?: unknown; base?: unknown; mediaStart?: number; inPoint?: number; at?: number; length?: number; extra?: Record<string, unknown> };

function clip({ start, base, mediaStart = 3600, inPoint = 0, at = 0, length = 10, extra = {} }: Source) {
  return {
    name: "Clip", enabled: true, speed: 100, startSeconds: at, endSeconds: at + length, inPointSeconds: inPoint, outPointSeconds: inPoint + length,
    mediaStartSeconds: mediaStart, mediaStartTimecode: start, mediaTimebase: base, ...extra,
  };
}

function build(fps: number, source: Source, options = {}, sequence: Record<string, unknown> = {}) {
  return buildCmx3600Edl({ name: "Mixed", id: "1", frameRate: fps, tracks: [{ type: "video", index: 0, clips: [clip(source)] }], ...sequence }, options);
}

const FILM = 24000 / 1001;
const NTSC = 30000 / 1001;

describe("export_sequence_edl source timecode in the media's own rate", () => {
  // Start timecodes and rates as Premiere 26.5.2 reports them.
  it.each([
    [25, "01:00:00:00", "23.976 fps", 3603.6, "01:00:00:00", "01:00:10:00"],
    [25, "01:00:00:00", "29.97 fps", 3603.6, "01:00:00:00", "01:00:10:00"],
    [25, "01;00;00;00", "29.97 fps", 3599.9964, "01:00:00;00", "01:00:10;00"],
    [25, "01;00;00;00", "59.94 fps", 3599.9964, "01:00:00;00", "01:00:09;59"],
    [25, "01:00:00:00", "25.00 fps", 3600, "01:00:00:00", "01:00:10:00"],
    [25, "01:00:00:00", "50.00 fps", 3600, "01:00:00:00", "01:00:10:00"],
    [FILM, "01:00:00:00", "25.00 fps", 3600, "01:00:00:00", "01:00:10:00"],
    [FILM, "01:00:00:00", "23.976 fps", 3603.6, "01:00:00:00", "01:00:10:00"],
    [NTSC, "01;00;00;00", "29.97 fps", 3599.9964, "01:00:00;00", "01:00:10;00"],
    [NTSC, "01;00;00;00", "59.94 fps", 3599.9964, "01:00:00;00", "01:00:10;00"],
    [NTSC, "01:00:00:00", "25.00 fps", 3600, "01:00:00:00", "01:00:10:00"],
  ])("%f fps sequence, media %s at %s", (fps, start, base, mediaStart, sourceIn, sourceOut) => {
    // About ten seconds, cut on a sequence frame like a real edit.
    const result = build(fps, { start, base, mediaStart, length: Math.round(10 * fps) / fps });
    expect(result.validation.errors).toEqual([]);
    expect(result.events[0].source_in).toBe(sourceIn);
    expect(result.events[0].source_out).toBe(sourceOut);
  });

  it("counts the in point in media frames", () => {
    // 2 s into 29.97 media is frame 60 (59.94), 2.96 s is frame 89 (88.7).
    expect(build(25, { start: "01:00:00:00", base: "29.97 fps", mediaStart: 3603.6, inPoint: 2 }).events[0].source_in).toBe("01:00:02:00");
    expect(build(25, { start: "01:00:00:00", base: "29.97 fps", mediaStart: 3603.6, inPoint: 2.96 }).events[0].source_in).toBe("01:00:02:29");
  });

  it("uses the list's frame numbers for media at a multiple of its rate", () => {
    const pal = build(25, { start: "01:00:00:00", base: "50.00 fps", inPoint: 0.48 });
    expect([pal.events[0].source_in, pal.events[0].source_timecode_rate]).toEqual(["01:00:00:12", 25]);
    expect(pal.edl).not.toContain("SOURCE TIMECODE");
    expect(pal.warnings).toEqual([]);
    // Drop-frame numbers stay whole across a dropped minute: 59.94 DF frame 3600 is 00:01:00;04, 29.97 DF 00:01:00;02.
    expect(build(NTSC, { start: "00;01;00;04", base: "59.94 fps", mediaStart: 0 }).events[0].source_in).toBe("00:01:00;02");
  });

  it.each([
    [25, "01:00:00:119", "120.00 fps", "01:00:00:59", 60],
    [25, "01:00:00:99", "100.00 fps", "01:00:00:24", 25],
    [FILM, "01;00;00;00", "119.88 fps", "01:00:00;00", 59.94],
    [25, "01:00:00:00", "75.00 fps", "01:00:00:00", 25],
    [24, "01:00:00:74", "75.00 fps", "01:00:00:74", 75],
    [25, "01:00:00:04", "5.00 fps", "01:00:00:04", 5],
    [48000 / 1001, "01:00:00:00", "47.952 fps", "01:00:00:00", 47.952],
  ])("writes two-digit frames for unusual rates: %f fps sequence, %s at %s", (fps, start, base, sourceIn, sourceRate) => {
    const { events, validation } = build(fps, { start, base, mediaStart: 0 });
    expect([events[0].source_in, events[0].source_timecode_rate, validation.valid]).toEqual([sourceIn, sourceRate, true]);
  });

  it("marks and warns about source timecode that differs from the list", () => {
    const result = build(25, { start: "01;00;00;00", base: "29.97 fps", mediaStart: 3599.9964, inPoint: 0.92 });
    expect(result.events[0].source_in).toBe("01:00:00;28");
    expect(result.edl).toContain("\r\n* SOURCE TIMECODE: 29.97 FPS DROP FRAME");
    expect(result.warnings.join("\n")).toMatch(/1 event\(s\) have source timecode in their media's own rate/);
    expect(result.warnings.join("\n")).toMatch(/can exceed 24 in event\(s\) 1/);
    expect(result.warnings.join("\n")).not.toMatch(/interpreted/);
  });

  it("follows the media, not the drop_frame option", () => {
    const { events } = build(NTSC, { start: "01:00:00:00", base: "29.97 fps", mediaStart: 3603.6 }, { drop_frame: true });
    expect([events[0].source_in, events[0].record_out]).toEqual(["01:00:00:00", "00:00:10;00"]);
  });

  it("starts a nested sequence at its own timecode although its media start reads 0", () => {
    const result = build(25, { start: "01:00:00:00", base: "23.976 fps", mediaStart: 0 });
    expect([result.events[0].source_in, result.events[0].source_in_seconds]).toEqual(["01:00:00:00", 3603.6]);
    expect(result.warnings.join("\n")).not.toMatch(/interpreted/);
  });

  it("warns when footage was interpreted at another rate", () => {
    // 59.94 DF media read as 23.976: Premiere shows 00:59:56:09, the file starts at 01;00;00;00.
    const result = build(25, { start: "00:59:56:09", base: "23.98 fps", mediaStart: 3599.9964 });
    expect(result.events[0].source_in).toBe("00:59:56:09");
    expect(result.warnings.join("\n")).toMatch(/interpreted at another frame rate/);
  });

  it.each([
    [undefined, undefined], [undefined, "25.00 fps"], ["00:00:00:00000", "48000 Hz"], ["01:00:00:00", "12.50 fps"], ["01:00:00:00", "0 fps"], ["01:00:00:00", "300 fps"],
    ["01:00:00:30", "29.97 fps"], ["01:60:00:00", "25.00 fps"], ["01:00:60:00", "25.00 fps"], ["01;00;00;00", "25.00 fps"], ["01;00;00;00", "23.976 fps"], ["1:00", "25.00 fps"], ["01:00:00:00", "125.00 fps"], [1, 2],
  ])("keeps the sequence rate without a usable start timecode and rate (%s, %s)", (start, base) => {
    const { events } = build(24, { start, base, mediaStart: 3600, inPoint: 0.5 });
    expect([events[0].source_in, events[0].source_out, events[0].source_timecode_rate]).toEqual(["01:00:00:12", "01:00:10:12", 24]);
  });

  it("keeps a retimed clip's out point and speed in media frames", () => {
    const result = build(25, { start: "01:00:00:00", base: "29.97 fps", mediaStart: 3603.6, extra: { speed: 200, outPointSeconds: 20.02 } });
    expect([result.events[0].source_out, result.events[0].motion_line]).toEqual(["01:00:20:00", "M2   CLIP      059.9 01:00:00:00"]);
  });

  it("gives a clip shorter than a media frame one frame", () => {
    const { events } = build(25, { start: "01:00:00:00", base: "5.00 fps", length: 0.04 });
    expect([events[0].source_in, events[0].source_out]).toEqual(["01:00:00:00", "01:00:00:01"]);
  });

  it("lists at most 20 event numbers in a warning", () => {
    const clips = Array.from({ length: 22 }, (_, index) => clip({ start: "01:00:00:00", base: "29.97 fps", mediaStart: 3603.6, at: index, length: 1 }));
    const result = buildCmx3600Edl({ name: "Many", frameRate: 25, tracks: [{ type: "video", index: 0, clips }] });
    expect(result.warnings.join("\n")).toContain("19, 20 and 2 more");
  });
});

describe("CMX 3600 source timecode comment", () => {
  const list = (comment: string) => parseCmx3600Edl(`TITLE: T\r\n${comment}\r\n001  A        V     C        01:00:00;28 01:00:10;28 00:00:00:00 00:00:10:00\r\n${comment}\r\n`);
  it("checks the source at its own rate and the record at the list rate", () => {
    expect(validateCmx3600Edl(list("* SOURCE TIMECODE: 29.97 FPS DROP FRAME"), 25).errors).toEqual([]);
  });
  it.each(["* FROM CLIP NAME: A", "* SOURCE TIMECODE: 0 FPS", "* SOURCE TIMECODE: fast"])("still refuses it without a usable rate (%s)", (comment) => {
    expect(validateCmx3600Edl(list(comment), 25).valid).toBe(false);
  });
});

describe("export_sequence_edl readback of media columns", () => {
  const send = vi.mocked(sendCommand);
  beforeEach(() => { send.mockReset(); });

  it("reads the packet once per item and survives items without one", async () => {
    const time = (seconds: number) => ({ ticks: String(seconds * TICKS), seconds });
    const packet = vi.fn(() => "<p:Column.Intrinsic.MediaTimebase>29.97 fps</p:Column.Intrinsic.MediaTimebase><p:Column.Intrinsic.MediaStart>01;00;00;00</p:Column.Intrinsic.MediaStart>");
    const film = { nodeId: "a", name: "A", startTime: () => time(3599.9964), getProjectMetadata: packet };
    const still = { nodeId: "b", name: "B", startTime: () => time(0), getProjectMetadata: () => "<p:Column.Intrinsic.MediaTimebase>25.00 fps</p:Column.Intrinsic.MediaTimebase>" };
    const broken = { nodeId: "c", name: "C", startTime: () => time(0), getProjectMetadata: () => { throw new Error("no packet"); } };
    const clips = [film, film, still, broken].map((projectItem, index) => ({ nodeId: String(index), name: projectItem.name, start: time(index), end: time(index + 1), inPoint: time(0), outPoint: time(1), disabled: false, getSpeed: () => 1, projectItem }));
    const track = { name: "V1", clips: Object.assign(clips, { numItems: clips.length }) };
    const seq = { name: "Mixed", sequenceID: "1", timebase: String(TICKS / 25), zeroPoint: "0", videoDisplayFormat: 101, videoTracks: Object.assign([track], { numTracks: 1 }), audioTracks: Object.assign([], { numTracks: 0 }) };
    send.mockImplementation(async (script: string) => {
      const context = createContext({ app: { project: { activeSequence: seq, sequences: Object.assign([seq], { numSequences: 1 }), rootItem: { children: { numItems: 0 } } }, enableQE() {} }, $: { global: {} } });
      runInContext(getHelpersSource(), context);
      const reply = runInContext(script, context);
      const parsed = JSON.parse(String(reply));
      return { success: parsed.success !== false, data: parsed.data ?? parsed, error: parsed.error };
    });
    const result = await getEditorRequestTools({ tempDir: "/tmp" } as never).export_sequence_edl.handler({});
    expect(result.error).toBeUndefined();
    const events = (result.data as { events: Array<{ source_in: string }> }).events;
    expect(events.map((event) => event.source_in)).toEqual(["01:00:00;00", "01:00:00;00", "00:00:00:00", "00:00:00:00"]);
    expect(packet).toHaveBeenCalledTimes(1);
  });
});
