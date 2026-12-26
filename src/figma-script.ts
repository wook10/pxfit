/**
 * 피그마 플러그인 API로 시안을 읽어 REST API와 같은 모양의 JSON 문자열로 돌려주는 코드.
 * AI가 결과를 옮겨 적을 수 있으므로 기본값은 빼고, 잘못 옮긴 것을 찾을 수 있게 hash를 붙인다.
 * Claude Code는 50KB가 넘는 결과를 파일로 저장한다. 옮겨 적지 않고 파일로 넘기도록 공백으로 길이를 채운다.
 * figma 전역은 피그마에만 있어서 타입을 검사하지 않는 문자열로 둔다.
 */
export function readScript(nodeId: string): string {
  return `const root = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
if (!root) throw new Error('레이어가 없습니다: ' + ${JSON.stringify(nodeId)});
let page = root;
while (page.type !== 'PAGE') page = page.parent;
await figma.setCurrentPageAsync(page);

const mixed = figma.mixed;
const round = (value) => Math.round(value * 1000) / 1000;
const hex = ({ r, g, b }) => '#' + [r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
const readPaint = (paint) => {
  const { type, blendMode, opacity = 1, color, gradientStops, gradientTransform } = paint;
  if (color && blendMode === 'NORMAL' && opacity === 1) return hex(color);
  const out = { type, blendMode };
  if (opacity !== 1) out.opacity = opacity;
  if (color) out.color = { ...color, a: 1 };
  if (gradientStops) {
    const [[a, b, c], [d, e, f]] = gradientTransform;
    const point = (u, v) => ({
      x: round((e * (u - c) - b * (v - f)) / (a * e - b * d)),
      y: round((a * (v - f) - d * (u - c)) / (a * e - b * d)),
    });
    out.gradientStops = gradientStops.map(({ position, color }) => ({ position, color }));
    out.gradientHandlePositions = type === 'GRADIENT_LINEAR' ? [point(0, 0.5), point(1, 0.5)] : [point(0.5, 0.5), point(1, 0.5)];
  }
  return out;
};
const readPaints = (paints) => paints.filter(({ visible }) => visible !== false).map(readPaint);
const toPx = ({ unit, value }, fontSize) => (unit === 'PERCENT' ? round((value * fontSize) / 100) : round(value));
const readStyle = (part) => {
  const style = {
    fontFamily: part.fontName.family,
    fontSize: part.fontSize,
    fontWeight: part.fontWeight,
    letterSpacing: toPx(part.letterSpacing, part.fontSize),
  };
  if (part.lineHeight.unit === 'AUTO') style.lineHeightAuto = true;
  else style.lineHeightPx = toPx(part.lineHeight, part.fontSize);
  if (/italic|oblique/i.test(part.fontName.style)) style.italic = true;
  if (part.textCase !== 'ORIGINAL') style.textCase = part.textCase;
  if (part.textDecoration !== 'NONE') style.textDecoration = part.textDecoration;
  return style;
};
const readText = (node, out) => {
  out.characters = node.characters;
  const parts = node.getStyledTextSegments([
    'fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'textCase', 'textDecoration', 'fills',
  ]);
  if (parts.length === 0) return;
  const [base, ...others] = parts.map((part) => ({ ...readStyle(part), fills: readPaints(part.fills) }));
  const { fills, ...style } = base;
  out.fills = fills;
  out.style = { ...style, textAutoResize: node.textAutoResize, textAlignHorizontal: node.textAlignHorizontal };
  if (others.length === 0) return;
  out.characterStyleOverrides = others.map((_, index) => index + 1);
  out.styleOverrideTable = Object.fromEntries(
    others.map((other, index) => [
      index + 1,
      Object.fromEntries(
        [...new Set([...Object.keys(base), ...Object.keys(other)])]
          .filter((key) => JSON.stringify(base[key]) !== JSON.stringify(other[key]))
          .map((key) => [key, other[key] ?? null]),
      ),
    ]),
  );
};
const LAYOUT = [
  'layoutMode', 'layoutWrap', 'primaryAxisAlignItems', 'counterAxisAlignItems', 'itemSpacing', 'counterAxisSpacing',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
];
const readNode = (node) => {
  const { id, name, type, absoluteBoundingBox: box } = node;
  const out = { id, name, type };
  out.absoluteBoundingBox = box && { x: round(box.x), y: round(box.y), width: round(box.width), height: round(box.height) };
  if (node.isMask) out.isMask = true;
  if (node.clipsContent === false) out.clipsContent = false;
  if (node.rotation) out.rotation = node.rotation;
  if (node.opacity !== undefined && node.opacity !== 1) out.opacity = node.opacity;
  if (node.blendMode && !['PASS_THROUGH', 'NORMAL'].includes(node.blendMode)) out.blendMode = node.blendMode;
  if (Array.isArray(node.fills) && node.fills.length > 0) out.fills = readPaints(node.fills);
  if (node.strokes?.length > 0) {
    out.strokes = readPaints(node.strokes);
    out.strokeAlign = node.strokeAlign;
    if (node.strokeWeight !== mixed) out.strokeWeight = round(node.strokeWeight);
    else {
      const { strokeTopWeight: top, strokeRightWeight: right, strokeBottomWeight: bottom, strokeLeftWeight: left } = node;
      out.individualStrokeWeights = { top, right, bottom, left };
    }
    if (node.dashPattern?.length > 0) out.strokeDashes = node.dashPattern;
  }
  if (node.cornerRadius === mixed) {
    out.rectangleCornerRadii = [node.topLeftRadius, node.topRightRadius, node.bottomRightRadius, node.bottomLeftRadius];
  } else if (node.cornerRadius) out.cornerRadius = node.cornerRadius;
  if (node.effects?.length > 0) {
    out.effects = node.effects
      .filter(({ visible }) => visible)
      .map(({ type, visible, color, offset, radius, spread }) => ({ type, visible, color, offset, radius, spread }));
  }
  if (node.layoutMode && node.layoutMode !== 'NONE') for (const key of LAYOUT) if (node[key]) out[key] = node[key];
  if (node.layoutPositioning === 'ABSOLUTE') out.layoutPositioning = 'ABSOLUTE';
  if (node.layoutSizingHorizontal) out.layoutSizingHorizontal = node.layoutSizingHorizontal;
  if (node.layoutSizingVertical) out.layoutSizingVertical = node.layoutSizingVertical;
  if (type === 'TEXT') readText(node, out);
  const children = (node.children ?? []).filter(({ visible }) => visible);
  if (children.length > 0) out.children = children.map(readNode);
  return out;
};

const document = JSON.stringify(readNode(root));
${hashText.toString()}
return ('{"hash":"' + hashText(document) + '","document":' + document + '}').padEnd(60000);`;
}

/** FNV-1a. 피그마 안에서도 같은 코드가 실행된다. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16);
}
