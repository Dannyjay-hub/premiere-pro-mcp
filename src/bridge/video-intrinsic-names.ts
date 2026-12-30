/**
 * Display names of the built-in Motion and Opacity parameters in every language
 * Premiere Pro ships. The components have stable match names, but CEP exposes no
 * language-independent name for their parameters, so the names have to be
 * matched. Source: the `$$$/MediaCore/AEFilters/Motion` and `/Opacity` keys in
 * the dictionaries of Premiere Pro 26.5.2. The Spanish entries equal the names
 * measured on a live host (#722).
 *
 * Column order: es_ES, de_DE, fr_FR, it_IT, pt_BR, ru_RU, ja_JP, ko_KR, zh_CN.
 */
export const VIDEO_INTRINSIC_NAMES: Readonly<Record<string, readonly string[]>> = {
  "Position": ["Posición", "Position", "Position", "Posizione", "Posição", "Положение", "位置", "위치", "位置"],
  "Scale": ["Escala", "Skalieren", "Echelle", "Scala", "Escala", "Масштаб", "スケール", "비율 조정", "缩放"],
  "Scale Height": ["Altura de escala", "Skalierungshöhe", "Hauteur d'échelle", "Altezza scala", "Dimensionar altura", "Масштабировать высоту", "スケール (高さ)", "높이 비율 조정", "缩放高度"],
  "Scale Width": ["Anchura de escala", "Skalierungsbreite", "Largeur d'échelle", "Larghezza scala", "Dimensionar largura", "Масштабировать ширину", "スケール (幅)", "폭 비율 조정", "缩放宽度"],
  "Uniform Scale": ["Escala uniforme", "Gleichmäßige Skalierung", "Echelle uniforme", "Scala uniforme", "Dimensionar uniformemente", "Равномерный масштаб", "縦横比を固定", "균일 비율", "等比缩放"],
  "Rotation": ["Rotación", "Drehung", "Rotation", "Rotazione", "Rotação", "Поворот", "回転", "회전", "旋转"],
  "Anchor Point": ["Punto de anclaje", "Ankerpunkt", "Point d'ancrage", "Punto di ancoraggio", "Ponto de ancoragem", "Опорная точка", "アンカーポイント", "기준점", "锚点"],
  "Anti-flicker Filter": ["Filtro antiparpadeo", "Anti-Flimmer-Filter", "Filtre antiscintillement", "Filtro anti-sfarfallio", "Filtro anti-cintilação", "Фильтр мерцаний", "アンチフリッカー", "깜박임 제거 필터", "防闪烁滤镜"],
  "Opacity": ["Opacidad", "Deckkraft", "Opacité", "Opacità", "Opacidade", "Непрозрачность", "不透明度", "불투명도", "不透明度"],
  "Blend Mode": ["Modo de fusión", "Überblendmodus", "Mode de fusion", "Metodo fusione", "Modo de mesclagem", "Режим смешивания", "描画モード", "혼합 모드", "混合模式"],
};

// Written as \u escapes so the comparison does not depend on how ExtendScript
// decodes the helper file.
export const asciiLiteral = (name: string) =>
  JSON.stringify(name).replace(/[^\x20-\x7e]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));

const englishByLocalName = Object.entries(VIDEO_INTRINSIC_NAMES).flatMap(([english, localNames]) =>
  [...new Set(localNames)].filter((name) => name !== english).map((name) => `${asciiLiteral(name)}: ${asciiLiteral(english)}`));

/**
 * ES3 helpers that translate built-in names to English. Anything they do not
 * know is returned unchanged, so unknown labels still fail closed.
 */
export const VIDEO_INTRINSIC_HELPER = `
var __VIDEO_INTRINSIC_ENGLISH = {
  ${englishByLocalName.join(",\n  ")}
};
function __videoIntrinsicName(displayName) {
  var name = String(displayName);
  return __VIDEO_INTRINSIC_ENGLISH.hasOwnProperty(name) ? __VIDEO_INTRINSIC_ENGLISH[name] : name;
}
// English name of a component every clip carries, found by match name so it
// works in any host language; the display name for everything else.
function __intrinsicComponentName(component) {
  var match = "";
  try { match = String(component.matchName || ""); } catch (eMatch) {}
  if (match === "AE.ADBE Motion") return "Motion";
  if (match === "AE.ADBE Opacity") return "Opacity";
  if (match === "AE.ADBE Time Remapping") return "Time Remapping";
  if (/^Internal Volume\\b/.test(match)) return "Volume";
  if (/^Internal Channel Volume\\b/.test(match)) return "Channel Volume";
  if (/^Internal (Audio )?Panner\\b/.test(match)) return "Panner";
  return String(component.displayName);
}
`;
