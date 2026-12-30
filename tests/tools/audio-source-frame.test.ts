import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { describe, expect, it, vi } from "vitest";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getSourceMonitorTools } from "../../src/tools/source-monitor.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";

const T = 254016000000, SAMPLE = T / 48000, NTSC = T * 1001 / 30000;

/** Premiere 26.5.2: a mark is floored to the sample, and an exact sample lands one early. */
function audioItem() {
  let left = 0, right = 15 * T;
  const floor = (seconds: number) => {
    const samples = seconds * T / SAMPLE, nearest = Math.round(samples);
    return (samples > 0 && Math.abs(samples - nearest) < 1e-6 ? nearest - 1 : Math.floor(samples)) * SAMPLE;
  };
  const time = (ticks: number) => ({ ticks: String(Math.round(ticks)), seconds: ticks / T });
  return {
    nodeId: "tone", name: "Tone", type: 1,
    getProjectMetadata: () => "<p:Column.Intrinsic.MediaType>Audio</p:Column.Intrinsic.MediaType><p:Column.Intrinsic.MediaTimebase>48000 Hz</p:Column.Intrinsic.MediaTimebase>" +
      "<p:Column.Intrinsic.AudioInPoint>00:00:00:00000</p:Column.Intrinsic.AudioInPoint><p:Column.Intrinsic.AudioOutPoint>00:00:15:00000</p:Column.Intrinsic.AudioOutPoint>",
    getFootageInterpretation: () => ({ frameRate: 2.75404699046078e-8 }),
    getInPoint: () => time(left), getOutPoint: () => time(right),
    setInPoint: (seconds: number) => { left = floor(seconds); }, setOutPoint: (seconds: number) => { right = floor(seconds); },
    marks: () => ({ left, right }),
  };
}

// The frame a placed clip starts on: overwriteClip floors the In to the sequence frame.
const placedFrame = (ticks: number, frameTicks: number) => Math.floor(ticks / frameTicks + 1e-9);

function run(code: string, globals: Record<string, unknown>) {
  const script = `${getHelpersSource()}\n${code}`;
  parse(script, { ecmaVersion: 3, allowReserved: "never" });
  return runInNewContext(script, globals);
}

describe("audio source marks on frames that fall between samples", () => {
  // Frames 30 to 34 cover every position a 29.97 frame can take between 48 kHz samples.
  const frames = [30, 31, 32, 33, 34, 47, 401];

  it.each(frames)("a temporary source range keeps frame %s at 29.97", (frame) => {
    const item = audioItem();
    expect(run(`__setItemMarks(item, ${Math.round(frame * NTSC)}, ${Math.round((frame + 20) * NTSC)}, 2, ${NTSC / 2})`, { item })).toBe(true);
    const { left, right } = item.marks();
    expect(placedFrame(left, NTSC)).toBe(frame);
    expect(placedFrame(right, NTSC)).toBe(frame + 20);
    expect(left - frame * NTSC).toBeLessThan(SAMPLE);
  });

  it.each(frames)("set_item_in_out and set_source_in_out keep frame %s at 29.97", async (frame) => {
    for (const tool of ["item", "source"] as const) {
      const item = audioItem();
      const app = { project: { rootItem: { children: { numItems: 1, 0: item } } }, sourceMonitor: { getProjectItem: () => item } };
      vi.mocked(sendCommand).mockImplementation(async (script) => JSON.parse(String(run(String(script), { app, Time: class { seconds = 0; ticks = "0"; } }))));
      const range = { in_seconds: frame * NTSC / T, out_seconds: (frame + 20) * NTSC / T };
      const result = tool === "item"
        ? await getTrackTargetingTools({}).set_item_in_out.handler({ item_id: "tone", ...range })
        : await getSourceMonitorTools({}).set_source_in_out.handler(range);
      expect(result, JSON.stringify(result)).toMatchObject({ success: true, data: { verified: true } });
      expect(placedFrame(item.marks().left, NTSC)).toBe(frame);
      expect(placedFrame(item.marks().right, NTSC)).toBe(frame + 20);
    }
  });

  it("keeps a mark that is already on a sample", () => {
    const item = audioItem();
    run(`__setItemMarks(item, ${48000 * SAMPLE}, ${96001 * SAMPLE}, 2)`, { item });
    expect(item.marks()).toEqual({ left: 48000 * SAMPLE, right: 96001 * SAMPLE });
  });
});
