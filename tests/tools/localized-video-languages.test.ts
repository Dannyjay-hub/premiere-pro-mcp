import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { VIDEO_INTRINSIC_HELPER, VIDEO_INTRINSIC_NAMES } from "../../src/bridge/video-intrinsic-names.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { getCompetitorGapTools } from "../../src/tools/competitor-gaps.js";
import { getInspectionTools } from "../../src/tools/inspection.js";
import { getKeyframeTools } from "../../src/tools/keyframes.js";
import { getMaskFitTools } from "../../src/tools/mask-fit.js";

const send = vi.mocked(sendCommand);
const options = { tempDir: "/tmp/localized-languages", timeoutMs: 5000 } as BridgeOptions;
const tools = getTrackTargetingTools(options);

const LANGUAGES = ["es_ES", "de_DE", "fr_FR", "it_IT", "pt_BR", "ru_RU", "ja_JP", "ko_KR", "zh_CN"];

/** A clip whose built-ins carry the names of one language. */
function host(language: number, settings: { unknown?: Record<string, string>; effects?: Array<{ displayName: string; matchName: string; property: string }> } = {}) {
  const local = (english: string) => settings.unknown?.[english] ?? VIDEO_INTRINSIC_NAMES[english][language];
  const values: Record<string, unknown> = {
    "Position": [0.5, 0.5], "Scale": 100, "Scale Width": 100, "Uniform Scale": false,
    "Rotation": 0, "Anchor Point": [0.5, 0.5], "Anti-flicker Filter": 0, "Opacity": 100,
  };
  const component = (displayName: string, matchName: string, names: string[], label = local) => {
    const props = names.map((name) => ({
      displayName: label(name), isTimeVarying: () => false, getValue: () => values[name], setValue: (value: unknown) => { values[name] = value; },
    }));
    return { displayName, matchName, properties: { numItems: props.length, ...props } };
  };
  const components = [
    component("built-in 1", "AE.ADBE Opacity", ["Opacity"]),
    component("built-in 2", "AE.ADBE Motion", ["Position", "Scale", "Scale Width", "Uniform Scale", "Rotation", "Anchor Point", "Anti-flicker Filter"]),
    ...(settings.effects ?? []).map((effect) => component(effect.displayName, effect.matchName, [effect.property], (name) => name)),
  ];
  const at = (seconds: number) => ({ seconds, ticks: String(seconds * 254016000000) });
  const clip = { nodeId: "c1", name: "Video", start: at(0), end: at(5), inPoint: at(0), outPoint: at(5), duration: at(5), components: { numItems: components.length, ...components } };
  const sequence = { frameSizeHorizontal: 1920, frameSizeVertical: 1080, videoTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: clip } } }, audioTracks: { numTracks: 0 } };
  send.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: sequence } } }))));
  return values;
}

beforeEach(() => vi.clearAllMocks());

describe("built-in video controls in every Premiere language", () => {
  it("covers all nine translated languages, and no name stands for two parameters", () => {
    const owner = new Map<string, string>();
    for (const [english, names] of Object.entries(VIDEO_INTRINSIC_NAMES)) {
      expect(names).toHaveLength(LANGUAGES.length);
      for (const name of [english, ...names]) {
        expect(owner.get(name) ?? english).toBe(english);
        owner.set(name, english);
      }
    }
    expect(VIDEO_INTRINSIC_HELPER).toMatch(/^[\x00-\x7f]*$/);
  });

  it.each(LANGUAGES.map((name, index) => [name, index] as const))("%s: every dedicated setter writes and reads back", async (_name, language) => {
    const values = host(language);
    const verified = { success: true, data: { verified: true } };
    await expect(tools.set_clip_position.handler({ node_id: "c1", x: 1152, y: 540 })).resolves.toMatchObject(verified);
    await expect(tools.set_clip_scale.handler({ node_id: "c1", scale: 120 })).resolves.toMatchObject(verified);
    expect(values).toMatchObject({ Position: [0.6, 0.5], Scale: 120, "Scale Width": 120 });
    await expect(tools.set_scale_width_height.handler({ node_id: "c1", scale_width: 110, scale_height: 90 })).resolves.toMatchObject({ success: true });
    await expect(tools.set_clip_rotation.handler({ node_id: "c1", degrees: 15 })).resolves.toMatchObject(verified);
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject(verified);
    await expect(tools.set_clip_anchor_point.handler({ node_id: "c1", x: 0.25, y: 0.75, units: "normalized" })).resolves.toMatchObject({ success: true });
    await expect(tools.set_anti_alias_quality.handler({ node_id: "c1", enabled: true })).resolves.toMatchObject(verified);
    await expect(tools.set_uniform_scale.handler({ node_id: "c1", uniform: true })).resolves.toMatchObject({ success: true });
    expect(values).toEqual({
      Position: [0.6, 0.5], Scale: 90, "Scale Width": 110, "Uniform Scale": true, Rotation: 15, "Anchor Point": [0.25, 0.75], "Anti-flicker Filter": 1, Opacity: 60,
    });
  });

  it.each(LANGUAGES.map((name, index) => [name, index] as const))("%s: English property names reach the built-ins in the general tools", async (_name, language) => {
    const values = host(language);
    await expect(getCompetitorGapTools(options).set_clip_properties_batch.handler({ items: [{ node_id: "c1", opacity: 40, scale: 130, rotation: 5 }] })).resolves.toMatchObject({ success: true });
    expect(values).toMatchObject({ Opacity: 40, Scale: 130, "Scale Width": 130, Rotation: 5 });
    await expect(getKeyframeTools(options).set_effect_property.handler({ node_id: "c1", effect_name: "AE.ADBE Motion", property_name: "Rotation", value: 25 })).resolves.toMatchObject({ success: true });
    expect(values.Rotation).toBe(25);
  });

  it("gives compute_mask_fit_motion the current values under their English names", async () => {
    host(1);
    await getMaskFitTools(options).compute_mask_fit_motion.handler({ node_id: "c1", subject: { left: 0.25, top: 0.2, right: 0.75, bottom: 0.6 } });
    const data = (await send.mock.results[0].value) as any;
    expect(data.data.motion.properties.map((property: any) => property.name)).toEqual(["Position", "Scale", "Scale Width", "Uniform Scale", "Rotation", "Anchor Point", "Anti-flicker Filter"]);
  });

  it("does not translate a parameter of another effect", async () => {
    const values = host(1, { effects: [{ displayName: "Titel", matchName: "Vendor.Title", property: "Opacity" }] });
    const result = await getKeyframeTools(options).set_effect_property.handler({ node_id: "c1", effect_name: "Vendor.Title", property_name: "Deckkraft", value: 25 });
    expect(result).toMatchObject({ success: false });
    expect(values.Opacity).toBe(100);
  });

  it("still changes nothing when a built-in label is unknown", async () => {
    const values = host(1, { unknown: { Opacity: "Transparenz" } });
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject({ success: false });
    expect(values.Opacity).toBe(100);
  });

  it("warns about an oversized scale on a German host", async () => {
    const values = host(1);
    values.Scale = 250;
    const result = await getInspectionTools(options).inspect_edit_readiness.handler({}) as any;
    expect(result.data.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "EXCESSIVE_SCALE", scalePercent: 250 })]));
  });
});
