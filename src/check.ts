import { readFile } from 'node:fs/promises';

import { chromium, type CDPSession, type Page } from 'playwright';

import { compareSpecs, type Finding, type Status } from './compare.ts';
import type { CheckInput } from './config.ts';
import { hasLineHeight, isDrawn, isHugText, textRounding, toStyleSpec, type FigmaNode } from './figma.ts';
import { forceStates, measure, settle, usedFonts, type Measured, type Rect, type UsedFont } from './measure.ts';
import type { Snapshot } from './snapshot.ts';
import type { StyleSpec } from './spec.ts';

/**
 * 레이어 ID → 셀렉터. data-figma-id를 넣을 수 없거나 같은 요소가 반복될 때 쓴다.
 * 순번은 ".item >> nth=1"처럼 Playwright 셀렉터로 적는다.
 * skip에는 비교하지 않을 경로와 이유를 적는다.
 */
export type Mapping = Record<string, string | { selector?: string; skip?: Record<string, string> }>;

export interface LayerResult {
  id: string;
  name: string;
  selector: string;
  findings: Finding[];
  /** 위치를 잰 기준 */
  origin?: string;
}

export interface CheckResult {
  counts: Record<Status, number>;
  layers: LayerResult[];
  /** 화면 요소와 연결되지 않은 레이어 중 글자나 칠이 있는 것 */
  unmapped: { id: string; name: string }[];
  /** 연결되지 않은 도형과, 칠이 없는 묶음의 수 */
  unmappedOther: number;
}

export interface CheckOptions {
  url: string;
  document: FigmaNode;
  viewport: { width: number; height: number };
  mapping?: Mapping;
  /** 시안 글꼴 → 화면에서 일부러 대신 쓰는 글꼴 */
  fonts?: Record<string, string>;
  /** 마우스를 올린 모습으로 잴 레이어 ID */
  hover?: string;
  /** 키보드로 선택한 모습으로 잴 레이어 ID */
  focus?: string;
}

/** 연결된 레이어 하나. 두 상자는 시안과 화면 각각의 왼쪽 위에서 잰 값이다. */
interface Placed {
  node: FigmaNode;
  design: Rect;
  rendered: Rect;
  /** 화면에서 잰 세로 위치가 틀릴 수 있는 px */
  error: number;
}

export async function checkFiles({ snapshot, map, ...options }: CheckInput): Promise<CheckResult> {
  const { document } = JSON.parse(await readFile(snapshot, 'utf8')) as Snapshot;
  const mapping = map ? (JSON.parse(await readFile(map, 'utf8')) as Mapping) : {};
  const size = options.viewport ?? document.absoluteBoundingBox;
  if (!size) throw new Error('시안 크기를 알 수 없습니다. 브라우저 크기(viewport)를 정해 주세요');
  const viewport = { width: Math.round(size.width), height: Math.round(size.height) };
  return check({ ...options, document, mapping, viewport });
}

export async function check(options: CheckOptions): Promise<CheckResult> {
  const { url, document, viewport, mapping = {}, fonts = {}, hover, focus } = options;
  const nodes = drawnNodes(document);
  const known = new Set(nodes.map(({ id }) => id));
  const unknown = Object.keys(mapping).filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`시안에 없거나 숨겨진 레이어가 연결되어 있습니다: ${unknown.join(', ')}`);
  const missing = [hover, focus].filter((id) => id !== undefined && !known.has(id));
  if (missing.length > 0) throw new Error(`hover나 focus로 볼 레이어가 시안에 없거나 숨겨져 있습니다: ${missing.join(', ')}`);

  const families = new Set(nodes.filter(({ type }) => type === 'TEXT').map(({ style }) => style?.fontFamily));
  const unused = Object.keys(fonts).filter((family) => !families.has(family));
  if (unused.length > 0) {
    throw new Error(`시안에서 쓰지 않는 글꼴입니다: ${unused.join(', ')} (시안의 글꼴: ${[...families].join(', ')})`);
  }

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport });
    const response = await page.goto(url);
    if (response && !response.ok()) throw new Error(`화면을 열 수 없습니다(${response.status()}): ${url}`);
    await settle(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    await cdp.send('DOM.getDocument');
    if (hover || focus) {
      await forceStates(page, cdp, {
        hover: hover && (await stateSelector(page, mapping, hover)),
        focus: focus && (await stateSelector(page, mapping, focus)),
      });
      await settle(page);
    }
    return compareTree(document, mapping, fonts, await measureNodes(page, cdp, nodes, mapping));
  } finally {
    await browser.close();
  }
}

function drawnNodes(node: FigmaNode): FigmaNode[] {
  return isDrawn(node) ? [node, ...(node.children ?? []).flatMap(drawnNodes)] : [];
}

function entryOf(mapping: Mapping, id: string): { selector?: string; skip?: Record<string, string> } {
  const entry = mapping[id];
  return typeof entry === 'string' ? { selector: entry } : (entry ?? {});
}

function selectorOf(mapping: Mapping, id: string): string {
  return entryOf(mapping, id).selector ?? `[data-figma-id~=${JSON.stringify(id)}]`;
}

async function stateSelector(page: Page, mapping: Mapping, id: string): Promise<string> {
  const selector = selectorOf(mapping, id);
  const count = await page.locator(selector).count();
  if (count !== 1) throw new Error(`hover나 focus로 볼 레이어(${id})를 화면 요소 하나와 연결해야 합니다(지금 ${count}개 연결됨)`);
  return selector;
}

interface Match {
  elements: Measured[];
  fonts: UsedFont[];
}

async function measureNodes(
  page: Page,
  cdp: CDPSession,
  nodes: FigmaNode[],
  mapping: Mapping,
): Promise<Map<string, Match>> {
  const matches = new Map<string, Match>();
  for (const { id, type } of nodes) {
    const selector = selectorOf(mapping, id);
    const elements = await measure(page, selector);
    const fonts = type === 'TEXT' && elements.length === 1 ? await usedFonts(page, cdp, selector) : [];
    matches.set(id, { elements, fonts });
  }
  return matches;
}

function compareTree(
  root: FigmaNode,
  mapping: Mapping,
  substitutes: Record<string, string>,
  matches: Map<string, Match>,
): CheckResult {
  const rootCount = matches.get(root.id)?.elements.length ?? 0;
  if (rootCount !== 1) {
    throw new Error(
      `시안 전체(${root.name}, ${root.id})를 화면 요소 하나와 연결해야 위치를 잴 수 있습니다(지금 ${rootCount}개 연결됨)`,
    );
  }
  const result: CheckResult = { counts: { pass: 0, fail: 0, unchecked: 0 }, layers: [], unmapped: [], unmappedOther: 0 };

  const visit = (
    node: FigmaNode,
    parentOpacity: number,
    parent?: FigmaNode,
    ancestor?: Placed,
    previous?: Placed,
  ): Placed | undefined => {
    const { selector: mapped, skip } = entryOf(mapping, node.id);
    const layer = { id: node.id, name: node.name, selector: selectorOf(mapping, node.id) };
    const { elements = [], fonts = [] } = matches.get(node.id) ?? {};
    const design = toStyleSpec(node, root);
    design.opacity = (design.opacity ?? 1) * parentOpacity;
    applySubstitutes(node, design, substitutes);
    let placed: Placed | undefined;

    const [element] = elements;
    if (element && elements.length === 1) {
      const rendered = toRenderedSpec(node, design, element, fonts);
      const designBox = design.box as Rect | undefined;
      const renderedBox = rendered.box as Rect | undefined;
      if (designBox && renderedBox) {
        const error = node.type === 'TEXT' && hasLineHeight(node) ? element.textError : 0;
        placed = { node, design: designBox, rendered: renderedBox, error };
      }
      const origin = placed && placeRelative(design, rendered, placed, parent, ancestor, previous);
      const error = placed?.error ?? 0;
      design.slack = {
        'box.height': heightRounding(node, parent),
        'box.y': error,
        gap: parent?.layoutMode === 'VERTICAL' ? error + (previous?.error ?? 0) : 0,
      };
      design.unsupported = { ...design.unsupported, ...skip };
      const { findings } = compareSpecs(design, rendered);
      result.layers.push({ ...layer, findings, origin });
    } else if (elements.length > 1 || mapped) {
      const reason =
        elements.length > 1
          ? `요소 ${elements.length}개가 연결됨. 매핑 파일에서 ">> nth=0"처럼 순번을 정해야 함`
          : `셀렉터와 맞는 요소가 없음: ${mapped}`;
      result.layers.push({ ...layer, findings: [{ path: 'selector', status: 'fail', reason }] });
    } else if (isVisibleContent(node, design)) {
      result.unmapped.push({ id: node.id, name: node.name });
    } else {
      result.unmappedOther++;
    }

    let previousChild: Placed | undefined;
    for (const child of (node.children ?? []).filter(isDrawn)) {
      const isInFlow = child.layoutPositioning !== 'ABSOLUTE';
      const placedChild = visit(child, design.opacity, node, placed ?? ancestor, isInFlow ? previousChild : undefined);
      if (isInFlow) previousChild = placedChild;
    }
    return placed;
  };
  visit(root, 1);

  for (const { status } of result.layers.flatMap(({ findings }) => findings)) result.counts[status]++;
  return result;
}

/** 글꼴을 바꾸면 글자 폭도 달라지므로, 그 폭에 맞춰 늘어나는 상자의 폭은 비교하지 않는다. */
function applySubstitutes(node: FigmaNode, design: StyleSpec, substitutes: Record<string, string>) {
  const substituteOf = ({ style }: FigmaNode) => substitutes[style?.fontFamily ?? ''];
  const substitute = substituteOf(node);
  if (design.typography && substitute) design.typography.fontFamily = substitute;

  const replaced = design.hugsText && drawnNodes(node).find((text) => isHugText(text) && substituteOf(text));
  if (!replaced) return;
  const reason = `글꼴을 ${replaced.style?.fontFamily}에서 ${substituteOf(replaced)}(으)로 바꿔 글자 폭이 달라짐`;
  design.unsupported = { ...design.unsupported, 'box.width': reason };
}

function isVisibleContent(node: FigmaNode, { fill, border, shadow, unsupported = {} }: StyleSpec): boolean {
  if (node.type === 'TEXT') return true;
  if ('radius' in unsupported) return false;
  return Boolean(fill || border || shadow) || 'fill.background' in unsupported || 'border' in unsupported;
}

function toRenderedSpec(node: FigmaNode, design: StyleSpec, element: Measured, fonts: UsedFont[]): StyleSpec {
  const { box, text, shadow, background, hasBackgroundImage, opacity } = element;
  const unsupported: Record<string, string> = {};
  const spec: StyleSpec = { box, opacity, unsupported };

  if (node.type === 'TEXT') {
    if (text) {
      const across = design.hugsText ? text : box;
      const down = hasLineHeight(node) ? text : box;
      spec.box = { x: across.x, width: across.width, y: down.y, height: down.height };
    } else {
      spec.box = undefined;
      unsupported.box = '화면에서 글자를 찾을 수 없음';
    }
    const { fontSize, fontWeight, lineHeight, letterSpacing, color } = element;
    const fontFamily = renderedFont(design.typography?.fontFamily, element.fontFamily, fonts);
    spec.typography = { fontFamily, fontSize, fontWeight, lineHeight, letterSpacing, color };
    // 버튼처럼 상자와 글자가 한 요소면 배경과 테두리는 상자 레이어에서 비교한다.
    if (element.isShared) return spec;
  } else if (design.radius) {
    const [topLeft, topRight, bottomRight, bottomLeft] = element.radius.map(([horizontal]) => horizontal);
    spec.radius = matchPill(design, { topLeft, topRight, bottomRight, bottomLeft }, box);
    if (element.radius.some(([horizontal, vertical]) => Math.abs(horizontal - vertical) > 0.01)) {
      unsupported.radius = '타원 모서리';
    }
  }

  spec.fill = { background };
  if (hasBackgroundImage) unsupported['fill.background'] = '배경 이미지나 그라데이션';
  readLines(design, element, spec, unsupported);
  spec.shadow = shadow;
  return spec;
}

/** 포커스 링처럼 outline만 있으면 테두리로 비교한다. */
function readLines(design: StyleSpec, element: Measured, spec: StyleSpec, unsupported: Record<string, string>) {
  const { outline, border } = element;
  const hasBorder = Object.keys(border).length > 0;
  const styles = outline && !hasBorder ? [outline.style] : element.borderStyles;
  spec.border = border;
  if (styles.some((style) => style !== 'solid')) unsupported['border.style'] = styles.join(', ');
  if (!outline) return;
  if (hasBorder) {
    unsupported.outline = '테두리와 함께 쓴 outline은 비교할 수 없음';
    return;
  }
  const side = { width: outline.width, color: outline.color };
  spec.border = { top: side, right: side, bottom: side, left: side };
  if (!design.border || !spec.box) return;
  // 시안 상자에는 바깥 선이 들어 있지만 CSS 상자에는 outline이 빠져 있다.
  const outset = outline.width + outline.offset;
  const { x = 0, y = 0, width = 0, height = 0 } = spec.box;
  spec.box = { x: x - outset, y: y - outset, width: width + outset * 2, height: height + outset * 2 };
}

/** 반지름이 짧은 변의 절반을 넘으면 999px과 9999px은 똑같이 보이므로 시안 값으로 맞춘다. */
function matchPill(design: StyleSpec, rendered: NonNullable<StyleSpec['radius']>, box: Rect): StyleSpec['radius'] {
  const isPill = (radius: StyleSpec['radius'], { width = 0, height = 0 }: NonNullable<StyleSpec['box']>) =>
    Object.values(radius ?? {}).every((value) => value > 0 && value >= Math.min(width, height) / 2);
  return isPill(design.radius, design.box ?? {}) && isPill(rendered, box) ? design.radius : rendered;
}

/** 시안 글꼴로 그려졌으면 그 이름을, 아니면 실제로 쓰인 글꼴 이름을 준다. */
function renderedFont(designFamily: string | undefined, declared: string, fonts: UsedFont[]): string {
  const [first = ''] = declared.split(',');
  const wanted = fontKey(designFamily ?? '');
  // 웹폰트 파일 안의 이름은 @font-face에서 정한 이름과 다를 수 있다.
  const isWanted = ({ familyName, isCustomFont }: UsedFont) =>
    fontKey(familyName) === wanted || (isCustomFont && fontKey(first) === wanted);
  if (designFamily && fonts.length > 0 && fonts.every(isWanted)) return designFamily;
  return [...new Set(fonts.map(({ familyName }) => familyName))].join(', ') || first;
}

function fontKey(name: string): string {
  const key = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return key.replace(/(variable|vf|thin|extralight|light|regular|medium|semibold|extrabold|bold|black)+$/, '');
}

/**
 * 두 상자의 위치를 같은 기준에서 잰 거리로 바꾸고 기준의 이름을 돌려준다.
 * 바로 앞 형제가 연결되어 있으면 그 사이 간격을 쓴다. 위쪽 하나가 밀려도 아래가 줄줄이 실패하지 않는다.
 */
function placeRelative(
  design: StyleSpec,
  rendered: StyleSpec,
  current: Placed,
  parent: FigmaNode | undefined,
  ancestor: Placed | undefined,
  previous: Placed | undefined,
): string | undefined {
  const place = (box: Rect, of: 'design' | 'rendered') => ({
    ...box,
    x: ancestor && box.x - ancestor[of].x,
    y: ancestor && box.y - ancestor[of].y,
  });
  const designBox = place(current.design, 'design');
  const renderedBox = place(current.rendered, 'rendered');
  design.box = designBox;
  rendered.box = renderedBox;
  if (!ancestor) return undefined;

  if (design.hugsText && designBox.x !== undefined && renderedBox.x !== undefined) {
    // 글자 폭이 조금 다르면 가운데·오른쪽 정렬에서 왼쪽 끝이 밀린다. 세 기준 중 가장 잘 맞는 것으로 잰다.
    const shift = renderedBox.x - designBox.x;
    const wider = renderedBox.width - designBox.width;
    const [closest = shift] = [shift, shift + wider / 2, shift + wider].sort((a, b) => Math.abs(a) - Math.abs(b));
    renderedBox.x = designBox.x + closest;
  }

  const isRow = parent?.layoutMode === 'HORIZONTAL';
  const isStack = isRow || parent?.layoutMode === 'VERTICAL';
  // 양끝 정렬의 간격은 글자 폭에 따라 달라지므로 위치로 비교한다.
  if (!previous || !isStack || parent?.layoutWrap === 'WRAP' || parent?.primaryAxisAlignItems === 'SPACE_BETWEEN') {
    return ancestor.node.name;
  }
  const [start, size] = isRow ? (['x', 'width'] as const) : (['y', 'height'] as const);
  const gap = (of: 'design' | 'rendered') => current[of][start] - previous[of][start] - previous[of][size];
  design.gap = gap('design');
  rendered.gap = gap('rendered');
  designBox[start] = undefined;
  renderedBox[start] = undefined;
  return `${ancestor.node.name}, 간격은 ${previous.node.name}부터`;
}

function heightRounding(node: FigmaNode, parent: FigmaNode | undefined): number {
  if (node.layoutSizingVertical !== 'FILL' || parent?.layoutMode !== 'VERTICAL') return textRounding(node);
  // 남는 높이를 채우는 상자는 형제들의 반올림만큼 달라진다.
  return (parent.children ?? []).reduce((sum, child) => sum + textRounding(child), 0);
}
