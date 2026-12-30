import { asciiLiteral } from "./video-intrinsic-names.js";

/**
 * Display names of the components every clip carries, in every language
 * Premiere Pro ships. Source: the dictionaries of Premiere Pro 26.5.2, by the
 * component's own key where one exists (`MediaCore/AEFilters/<name>/Name`,
 * `MediaCore/Backend/AudioPanProcessor/Panner`) and by the Paste/Remove
 * Attributes labels. Where Premiere uses two words for one component, both are
 * listed: a name in this table only ever prevents a removal. The Spanish
 * entries equal the names measured on a live host (#674).
 *
 * Column order: es_ES, de_DE, fr_FR, it_IT, pt_BR, ru_RU, ja_JP, ko_KR, zh_CN.
 */
export const BUILT_IN_COMPONENT_NAMES: Readonly<Record<string, readonly (string | readonly string[])[]>> = {
  "Motion": ["Movimiento", "Bewegung", "Trajectoire", "Movimento", "Movimento", "Движение", "モーション", ["모션", "동작"], "运动"],
  "Opacity": ["Opacidad", "Deckkraft", "Opacité", "Opacità", "Opacidade", "Непрозрачность", "不透明度", "불투명도", "不透明度"],
  "Vector Motion": ["Movimiento del vector", "Vektorbewegung", "Mouvement vectoriel", "Movimento vettoriale", "Movimento do vetor", "Векторное движение", "ベクトルモーション", "벡터 모션", "矢量运动"],
  "Text": ["Texto", "Text", "Texte", "Testo", "Texto", "Текст", "テキスト", "텍스트", "文本"],
  "Shape": ["Forma", "Form", "Forme", "Forma", "Forma", "Фигура", "シェイプ", "모양", "形状"],
  "Time Remapping": [["Reasignación del tiempo", "Tiempo de reconfiguración"], ["Zeit-Neuzuordnung", "Zeit-Verzerrungen"], ["Remappage temporel", "Modification de vitesse"], "Modifica tempo", "Remapeamento de tempo", "Изменение времени", "タイムリマップ", "시간 다시 매핑", "时间重映射"],
  "Volume": ["Volumen", "Lautstärke", "Volume", "Volume", "Volume", "Громкость", "ボリューム", "볼륨", "音量"],
  "Channel Volume": ["Volumen del canal", "Lautstärke pro Kanal", "Volume de canal", "Volume canale", "Volume do canal", "Громкость канала", "チャンネルボリューム", "채널 볼륨", "声道音量"],
  "Panner": [["Panoramizador", "Paneo de balance"], "Balance", "Panoramique", "Panning", ["Aplicador de deslocamento", "Panorâmica"], "Средство панорамирования", "パンナー", "패너", "声像器"],
  "Balance": ["Equilibrio", ["Balance", "Ausgleich"], "Balance", "Bilanciamento", "Equilíbrio", "Баланс", "バランス", "균형", "平衡"],
};

const AUDIO_COMPONENTS = ["Volume", "Channel Volume", "Panner", "Balance"];

/** ES3 object literal: every display name of the given components, as \u escapes. */
const nameTable = (components: readonly string[]) =>
  `{ ${[...new Set(components.flatMap((name) => [name, ...BUILT_IN_COMPONENT_NAMES[name].flat()]))].map((name) => `${asciiLiteral(name)}: true`).join(", ")} }`;

export const BUILT_IN_COMPONENTS_LITERAL = nameTable(Object.keys(BUILT_IN_COMPONENT_NAMES));
export const INTRINSIC_AUDIO_NAMES_LITERAL = nameTable(AUDIO_COMPONENTS);
