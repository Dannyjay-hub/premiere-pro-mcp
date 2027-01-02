import { validateXmlStructure } from "./evidence.js";

/** Element cap for timeline interchange; a 30-minute interview export from a remote recorder runs to ~75,000 elements. The 10 MiB byte cap still bounds the read. */
export const MAX_INTERCHANGE_XML_ELEMENTS = 400_000;

export interface XmlNode { name: string; attributes: Record<string, string>; children: XmlNode[]; text: string }
function decode(value: string): string {
  return value.replace(/&([^;]+);/g, (_whole, entity: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (Object.hasOwn(named, entity)) return named[entity];
    if (/^#x[0-9a-f]+$/i.test(entity)) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (/^#[0-9]+$/.test(entity)) return String.fromCodePoint(Number(entity.slice(1)));
    throw new Error("Unsupported XML entity");
  });
}
/** Build only after the existing bounded gate validates each event; no entity resolver. */
export function parseInterchangeXml(contents: string): XmlNode {
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  validateXmlStructure(contents.replace(/^\uFEFF/, ""), {
    text(value, literal) { if (stack.length) stack[stack.length - 1].text += literal ? value : decode(value); },
    open(name, attributes, selfClosing) {
      const values: Record<string, string> = Object.create(null);
      for (const match of attributes.matchAll(/\s+([A-Za-z_][\w:.-]*)\s*=\s*(["'])([\s\S]*?)\2/g)) values[match[1]] = decode(match[3]);
      const node: XmlNode = { name, attributes: values, children: [], text: "" };
      if (stack.length) stack[stack.length - 1].children.push(node); else root = node;
      if (!selfClosing) stack.push(node);
    },
    close() { stack.pop(); },
  }, MAX_INTERCHANGE_XML_ELEMENTS);
  if (!root) throw new Error("Missing XML document element");
  return root;
}
export function child(node: XmlNode, name: string): XmlNode | undefined {
  const matches = node.children.filter(item => item.name === name);
  if (matches.length > 1) throw new Error(`Ambiguous duplicate XML field ${name}`);
  return matches[0];
}
export function descendants(node: XmlNode, predicate: (node: XmlNode) => boolean): XmlNode[] {
  const found: XmlNode[] = [];
  const visit = (current: XmlNode) => { if (predicate(current)) found.push(current); for (const item of current.children) visit(item); };
  visit(node); return found;
}
