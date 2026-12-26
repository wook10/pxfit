import { formatColor, type BorderSide, type RGBA, type Shadow, type StyleSpec } from './spec.ts';

export interface FigmaPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  blendMode: string;
  /** SOLID에만 있다. */
  color?: RGBA;
  /** 아래 둘은 GRADIENT_*에만 있다. 좌표는 상자 크기를 1로 본 비율이다. */
  gradientStops?: { position: number; color: RGBA }[];
  gradientHandlePositions?: { x: number; y: number }[];
}

interface FigmaEffect {
  type: string;
  visible: boolean;
  color?: RGBA;
  offset?: { x: number; y: number };
  radius?: number;
  spread?: number;
}

interface FigmaTextStyle {
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  lineHeightPx?: number;
  /** 플러그인 API로 읽은 시안에만 있다. 이때는 실제 행간을 알 수 없다. */
  lineHeightAuto?: boolean;
  letterSpacing?: number;
  italic?: boolean;
  textCase?: string;
  textDecoration?: string;
  textAutoResize?: string;
  textAlignHorizontal?: string;
  fills?: FigmaPaint[];
}

/** 피그마 REST API 노드 중 이 도구가 읽는 부분 */
export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  isMask?: boolean;
  clipsContent?: boolean;
  children?: FigmaNode[];
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  rotation?: number;
  opacity?: number;
  blendMode?: string;
  fills?: FigmaPaint[];
  strokes?: FigmaPaint[];
  strokeWeight?: number;
  individualStrokeWeights?: Record<Side, number>;
  strokeAlign?: 'INSIDE' | 'OUTSIDE' | 'CENTER';
  strokeDashes?: number[];
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  effects?: FigmaEffect[];
  layoutMode?: 'NONE' | 'HORIZONTAL' | 'VERTICAL' | 'GRID';
  layoutWrap?: 'NO_WRAP' | 'WRAP';
  layoutPositioning?: 'AUTO' | 'ABSOLUTE';
  layoutSizingHorizontal?: Sizing;
  layoutSizingVertical?: Sizing;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  itemSpacing?: number;
  counterAxisSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  characters?: string;
  style?: FigmaTextStyle;
  characterStyleOverrides?: number[];
  styleOverrideTable?: Record<string, FigmaTextStyle>;
}

export type Sizing = 'FIXED' | 'HUG' | 'FILL';
type Side = 'top' | 'right' | 'bottom' | 'left';

export interface FigmaRef {
  fileKey: string;
  nodeId: string;
}

export function parseFigmaUrl(input: string): FigmaRef {
  const url = URL.parse(input);
  const path = url && /(^|\.)figma\.com$/.test(url.hostname)
    ? /^\/(?:design|file)\/(\w+)(?:\/branch\/(\w+))?/.exec(url.pathname)
    : null;
  const fileKey = path?.[2] ?? path?.[1];
  const nodeId = url?.searchParams.get('node-id');
  if (!fileKey || !nodeId) throw new Error(`node-id가 있는 피그마 디자인 링크가 아닙니다: ${input}`);
  return { fileKey, nodeId: nodeId.replaceAll('-', ':') };
}

export function isDrawn(node: FigmaNode): boolean {
  return node.visible !== false;
}

const CSS_BOX_TYPES = new Set(['FRAME', 'RECTANGLE', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);
const CONTAINER_TYPES = new Set(['GROUP', 'SECTION']);
const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];

/**
 * 노드 하나를 공통 수치 형식으로 바꾼다. 위치는 frame의 왼쪽 위에서 잰다.
 * padding과 gap은 화면에서 잰 거리여야 하므로 노드 속성만으로 채우지 않는다.
 */
export function toStyleSpec(node: FigmaNode, frame: FigmaNode): StyleSpec {
  const unsupported: Record<string, string> = {};
  const spec: StyleSpec = { opacity: node.opacity ?? 1, unsupported };

  if (node.blendMode && !['PASS_THROUGH', 'NORMAL'].includes(node.blendMode)) unsupported.blendMode = node.blendMode;
  if (Math.abs(node.rotation ?? 0) > 0.001) unsupported.rotation = '회전';

  const isCssBox = CSS_BOX_TYPES.has(node.type) && !node.isMask;
  const stroke = isCssBox ? strokeWidths(node) : undefined;
  spec.box = boxOf(node, frame, stroke);

  if (node.type === 'TEXT') {
    readText(node, spec, unsupported);
  } else if (isCssBox) {
    const [topLeft, topRight, bottomRight, bottomLeft] =
      node.rectangleCornerRadii ?? Array<number>(4).fill(node.cornerRadius ?? 0);
    spec.radius = { topLeft, topRight, bottomRight, bottomLeft };

    const fill = readPaint(node.fills);
    if (typeof fill === 'string') unsupported['fill.background'] = fill;
    else if (fill) spec.fill = { background: fill };

    if (stroke) readBorder(node, stroke, spec, unsupported);
  } else if (!CONTAINER_TYPES.has(node.type) || node.isMask) {
    const reason = `${node.isMask ? '마스크' : `CSS 상자가 아닌 도형(${node.type})`}${describeShape(node)}`;
    for (const path of ['radius', 'fill', 'border']) unsupported[path] = reason;
  }

  if (isCssBox && node.layoutSizingHorizontal === 'HUG' && containsHugText(node)) spec.hugsText = true;

  readEffects(node, isCssBox, spec, unsupported);
  return spec;
}

/** 수치로 나타낼 수 없어 그림으로 비교할 레이어인지. 아이콘 도형, 이미지, 그라데이션이다. */
export function isGraphic(node: FigmaNode): boolean {
  if (node.type === 'TEXT') return false;
  const paints = [...visiblePaints(node.fills), ...visiblePaints(node.strokes)];
  const isShape = !CSS_BOX_TYPES.has(node.type) && !CONTAINER_TYPES.has(node.type);
  return isShape ? paints.length > 0 : paints.some(({ color }) => !color);
}

/** 칠, 선, 그림자처럼 눈에 보이는 것이 있는 레이어인지 */
export function isVisible({ fills, strokes, effects = [] }: FigmaNode): boolean {
  return visiblePaints(fills).length > 0 || visiblePaints(strokes).length > 0 || effects.some(({ visible }) => visible);
}

/** 이미지나 그라데이션이 칠해진 레이어인지 */
export function isPicture({ fills, strokes }: FigmaNode): boolean {
  return [...visiblePaints(fills), ...visiblePaints(strokes)].some(({ color }) => !color);
}

/** 시안의 글자가 한 줄인지 */
export function isSingleLine({ characters, absoluteBoundingBox: box, style = {} }: FigmaNode): boolean {
  if (!box || characters?.trim().includes('\n')) return false;
  const lineHeight = style.lineHeightPx ?? (style.fontSize ?? 0) * 1.2;
  return Math.round(box.height / lineHeight) <= 1;
}

export function isHugText({ type, style, layoutSizingHorizontal }: FigmaNode): boolean {
  return type === 'TEXT' && (layoutSizingHorizontal === 'HUG' || style?.textAutoResize === 'WIDTH_AND_HEIGHT');
}

function containsHugText(node: FigmaNode): boolean {
  return (node.children ?? []).some((child) => isDrawn(child) && (isHugText(child) || containsHugText(child)));
}

/** 글자 상자의 높이가 글자 줄 수로 정해지는지 */
export function hasLineHeight(node: FigmaNode): boolean {
  const { layoutSizingVertical, style } = node;
  return layoutSizingVertical === 'HUG' || ['WIDTH_AND_HEIGHT', 'HEIGHT'].includes(style?.textAutoResize ?? '');
}

/**
 * 피그마는 글자 상자 높이를 정수로 반올림하고 CSS는 하지 않는다(행간 20.4px → 20px).
 * 이 차이가 글자를 담은 상자의 높이에 얼마나 쌓이는지 px로 구한다.
 */
export function textRounding(node: FigmaNode): number {
  if (!isDrawn(node) || !hasLineHeight(node)) return 0;
  if (node.type === 'TEXT') {
    // 행간을 모르면 정수로 반올림할 때 생길 수 있는 가장 큰 차이로 본다.
    if (node.style?.lineHeightAuto) return 0.5;
    const lineHeight = node.style?.lineHeightPx;
    const height = node.absoluteBoundingBox?.height;
    if (!lineHeight || !height) return 0;
    return Math.abs(height - Math.max(1, Math.round(height / lineHeight)) * lineHeight);
  }
  const inFlow = (node.children ?? []).filter((child) => child.layoutPositioning !== 'ABSOLUTE').map(textRounding);
  if (node.layoutMode === 'VERTICAL') return inFlow.reduce((sum, value) => sum + value, 0);
  return node.layoutMode === 'HORIZONTAL' ? Math.max(0, ...inFlow) : 0;
}

function strokeWidths(node: FigmaNode): Record<Side, number> | undefined {
  if (visiblePaints(node.strokes).length === 0) return undefined;
  const all = node.strokeWeight ?? 0;
  return node.individualStrokeWeights ?? { top: all, right: all, bottom: all, left: all };
}

function boxOf(node: FigmaNode, frame: FigmaNode, stroke: Record<Side, number> | undefined): StyleSpec['box'] {
  const box = node.absoluteBoundingBox;
  const origin = frame.absoluteBoundingBox;
  if (!box || !origin) return undefined;
  // 피그마 상자에는 바깥으로 나간 선이 빠져 있지만 CSS 상자에는 테두리가 들어간다.
  const ratio = { INSIDE: 0, CENTER: 0.5, OUTSIDE: 1 }[node.strokeAlign ?? 'INSIDE'];
  const { top, right, bottom, left } = stroke ?? { top: 0, right: 0, bottom: 0, left: 0 };
  return {
    x: box.x - origin.x - left * ratio,
    y: box.y - origin.y - top * ratio,
    width: box.width + (left + right) * ratio,
    height: box.height + (top + bottom) * ratio,
  };
}

function readBorder(
  node: FigmaNode,
  widths: Record<Side, number>,
  spec: StyleSpec,
  unsupported: Record<string, string>,
) {
  const color = readPaint(node.strokes);
  if (typeof color === 'string') {
    unsupported.border = color;
    return;
  }
  if (!color) return;
  const border: Partial<Record<Side, BorderSide>> = {};
  for (const side of SIDES) if (widths[side] > 0) border[side] = { width: widths[side], color };
  spec.border = border;
  if (node.strokeDashes?.length) unsupported['border.style'] = '점선';
}

const TEXT_PATHS = {
  fontFamily: 'fontFamily',
  fontSize: 'fontSize',
  fontWeight: 'fontWeight',
  lineHeightPx: 'lineHeight',
  lineHeightAuto: 'lineHeight',
  letterSpacing: 'letterSpacing',
  italic: 'fontStyle',
  textCase: 'textCase',
  textDecoration: 'textDecoration',
  fills: 'color',
} as const;

function readText(node: FigmaNode, spec: StyleSpec, unsupported: Record<string, string>) {
  const style = node.style ?? {};
  spec.hugsText = isHugText(node);
  spec.typography = {
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    lineHeight: style.lineHeightPx,
    letterSpacing: style.letterSpacing ?? 0,
  };

  const color = readPaint(node.fills);
  if (typeof color === 'string') unsupported['typography.color'] = color;
  else spec.typography.color = color;

  if (style.lineHeightAuto) unsupported['typography.lineHeight'] = '피그마의 자동 행간';
  if (style.italic) unsupported['typography.fontStyle'] = '기울임';
  if (style.textCase && style.textCase !== 'ORIGINAL') unsupported['typography.textCase'] = style.textCase;
  if (style.textDecoration && style.textDecoration !== 'NONE') {
    unsupported['typography.textDecoration'] = style.textDecoration;
  }
  // 나머지 정렬은 글자가 놓인 위치로 비교한다.
  if (!spec.hugsText && style.textAlignHorizontal === 'JUSTIFIED') unsupported['typography.textAlign'] = 'JUSTIFIED';
  if (visiblePaints(node.strokes).length > 0) unsupported['typography.stroke'] = '글자 외곽선';

  for (const id of new Set(node.characterStyleOverrides)) {
    const override = node.styleOverrideTable?.[id] ?? {};
    for (const [key, path] of Object.entries(TEXT_PATHS)) {
      if (key in override) unsupported[`typography.${path}`] = '글자마다 다름';
    }
  }
}

function readEffects(node: FigmaNode, isCssBox: boolean, spec: StyleSpec, unsupported: Record<string, string>) {
  const shadows: Shadow[] = [];
  for (const { type, visible, color, offset, radius = 0, spread = 0 } of node.effects ?? []) {
    if (!visible) continue;
    if (color && offset && (type === 'DROP_SHADOW' || type === 'INNER_SHADOW')) {
      if (color.a === 0) continue;
      shadows.push({ ...offset, blur: radius, spread, color: toCssColor(color), inset: type === 'INNER_SHADOW' });
    } else {
      unsupported[`effect.${type}`] = `효과(${type})`;
    }
  }
  if (shadows.length === 0) return;
  if (isCssBox) spec.shadow = shadows;
  else unsupported.shadow = 'CSS 상자가 아닌 레이어의 그림자';
}

function visiblePaints(paints: FigmaPaint[] = []): FigmaPaint[] {
  return paints.filter(({ visible, opacity, color }) => visible !== false && opacity !== 0 && color?.a !== 0);
}

/** 단색이면 색을, 단색으로 나타낼 수 없으면 이유를, 칠이 없으면 undefined를 준다. */
function readPaint(paints: FigmaPaint[] | undefined): RGBA | string | undefined {
  const visible = visiblePaints(paints);
  const top = visible.at(-1);
  if (!top) return undefined;
  if (!top.color) return describePaint(top);
  if (top.blendMode !== 'NORMAL') return `혼합 모드(${top.blendMode})`;
  const color = toCssColor(top.color, top.opacity);
  return visible.length > 1 && color.a < 1 ? '여러 겹의 칠' : color;
}

function describeShape(node: FigmaNode): string {
  const describe = (paints: FigmaPaint[]) =>
    paints
      .map((paint) => (paint.color ? formatColor(toCssColor(paint.color, paint.opacity)) : describePaint(paint)))
      .join(' + ');
  const fills = visiblePaints(node.fills);
  const strokes = visiblePaints(node.strokes);
  return [
    fills.length > 0 ? `, 칠 ${describe(fills)}` : '',
    strokes.length > 0 ? `, 선 ${Math.round((node.strokeWeight ?? 0) * 100) / 100}px ${describe(strokes)}` : '',
  ].join('');
}

function describePaint({ type, opacity, gradientStops, gradientHandlePositions }: FigmaPaint): string {
  const [start, end] = gradientHandlePositions ?? [];
  if (!gradientStops || !start || !end) return type;
  const percent = (ratio: number) => `${Math.round(ratio * 10_000) / 100 + 0}%`;
  const point = ({ x, y }: { x: number; y: number }) => `(${percent(x)}, ${percent(y)})`;
  const stops = gradientStops.map(
    ({ position, color }) => `${formatColor(toCssColor(color, opacity))} ${percent(position)}`,
  );
  return `${type} ${point(start)}에서 ${point(end)}까지, ${stops.join(', ')}`;
}

function toCssColor({ r, g, b, a }: RGBA, opacity = 1): RGBA {
  return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255), a: a * opacity };
}
