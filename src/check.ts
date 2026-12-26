import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { chromium, type CDPSession, type Page } from 'playwright';

import { compareSpecs, DEFAULT_TOLERANCE, isSameColor, type Finding, type Status } from './compare.ts';
import type { CheckInput } from './config.ts';
import { hasLineHeight, isDrawn, isGraphic, isHugText, isPicture, isSingleLine, textRounding, toStyleSpec, type FigmaNode } from './figma.ts';
import { linkLayers } from './link.ts';
import { forceStates, markTexts, measure, settle, usedFonts, type Measured, type Rect, type UsedFont } from './measure.ts';
import { comparePixels, type PixelResult, type Region } from './pixels.ts';
import { imagePathOf, type Snapshot } from './snapshot.ts';
import type { BorderSide, StyleSpec } from './spec.ts';

/**
 * 레이어 ID → 셀렉터. data-figma-id를 넣을 수 없거나 같은 요소가 반복될 때 쓴다.
 * 순번은 ".item >> nth=1"처럼 Playwright 셀렉터로 적는다.
 * skip에는 비교하지 않을 경로와 이유를 적는다. 이유만 적으면 레이어를 안쪽까지 비교하지 않는다.
 */
type MappingEntry = { selector?: string; skip?: string | Record<string, string> };
export type Mapping = Record<string, string | MappingEntry>;

export interface LayerResult {
  id: string;
  name: string;
  selector: string;
  /** 직접 연결하지 않아서 화면에서 찾아 연결했는지 */
  isAutoLinked: boolean;
  findings: Finding[];
  /** 위치를 잰 기준 */
  origin?: string;
  /** 시안 그림과 화면 그림에서 차지한 자리. 요소 하나와 연결됐을 때만 있다. */
  boxes?: { design: Rect; rendered: Rect };
}

export interface CheckResult {
  counts: Record<Status, number>;
  layers: LayerResult[];
  /** 화면 요소와 연결되지 않은 레이어 중 글자, 칠, 도형이 있는 것 */
  unmapped: { id: string; name: string }[];
  /** 연결되지 않은 빈 묶음의 수 */
  unmappedOther: number;
  /** 화면을 찍은 PNG와 저장된 시안 PNG */
  images: { rendered: Buffer; design: Buffer | undefined };
}

/** review는 틀린 값은 없지만 비교하지 못한 것이 남아 있다는 뜻이다. */
export type Verdict = 'pass' | 'review' | 'fail';

export function verdictOf({ counts, unmapped }: CheckResult): Verdict {
  if (counts.fail > 0) return 'fail';
  return counts.unchecked > 0 || unmapped.length > 0 ? 'review' : 'pass';
}

export interface CheckOptions {
  url: string;
  document: FigmaNode;
  viewport: { width: number; height: number };
  mapping?: Mapping;
  /** 시안 글꼴 → 화면에서 일부러 대신 쓰는 글꼴 */
  fonts?: Record<string, string>;
  /** 시안 전체를 1배로 그린 PNG. 없으면 아이콘은 미검사로 남긴다. */
  image?: Buffer;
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
  /** 폭이 눈에 보이지 않는지 */
  hidesWidth: boolean;
  /** 칠이 없어서 안에 보이는 것으로 자리를 정한 상자인지 */
  isHolder: boolean;
}

/** 레이어 하나에서 읽은 값. 요소 하나와 연결됐을 때만 match가 있다. */
interface Layer {
  design: StyleSpec;
  match?: {
    element: Measured;
    rendered: StyleSpec;
    placed?: Placed;
    /** 안에 보이는 것이 놓인 자리로 비교할 상자인지 */
    isTransparent: boolean;
    isInvisible: boolean;
    isCentered: boolean;
    hidesWidth: boolean;
  };
}

export async function checkFiles({ snapshot, map, ...options }: CheckInput): Promise<CheckResult> {
  const absent = [snapshot, map].find((path) => path !== undefined && !existsSync(path));
  if (absent) throw new Error(`파일이 없습니다: ${absent}`);
  const { document } = JSON.parse(await readFile(snapshot, 'utf8')) as Snapshot;
  const mapping = map ? (JSON.parse(await readFile(map, 'utf8')) as Mapping) : {};
  const size = options.viewport ?? document.absoluteBoundingBox;
  if (!size) throw new Error('시안 크기를 알 수 없습니다. 브라우저 크기(viewport)를 정해 주세요');
  const viewport = { width: Math.round(size.width), height: Math.round(size.height) };
  const imagePath = imagePathOf(snapshot);
  const image = existsSync(imagePath) ? await readFile(imagePath) : undefined;
  return check({ ...options, document, mapping, viewport, image });
}

export async function check(options: CheckOptions): Promise<CheckResult> {
  const { url, document, viewport, mapping: written = {}, fonts = {}, image, hover, focus } = options;
  const nodes = drawnNodes(document);
  const known = new Set(nodes.map(({ id }) => id));
  const unknown = Object.keys(written).filter((id) => !known.has(id));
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
    const response = await page.goto(url).catch((error: Error) => {
      const [reason] = error.message.split('\n');
      throw new Error(`화면을 열 수 없습니다. 서버가 켜져 있고 주소가 맞는지 확인하세요: ${url}\n${reason}`, { cause: error });
    });
    if (response && !response.ok()) throw new Error(`화면을 열 수 없습니다(${response.status()}): ${url}`);
    await settle(page);
    const autoLinks = await findLinks(page, document, written, viewport.width);
    const mapping = { ...written };
    for (const [id, selector] of Object.entries(autoLinks)) mapping[id] = { ...entryOf(written, id), selector };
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
    const matches = await measureNodes(page, cdp, nodes, mapping);
    const rendered = await page.screenshot({ fullPage: true, animations: 'disabled' });
    const { regions, excluded } = pixelRegions(document, matches);
    let results = new Map<string, PixelResult | string>(regions.map(({ id }) => [id, '시안 그림이 없음. pull을 다시 실행해야 함']));
    if (image && regions.length > 0) {
      const masks = nodes.filter(({ type }) => type === 'TEXT').flatMap((node) => designRect(node, document) ?? []);
      const size = document.absoluteBoundingBox!;
      const compared = await comparePixels(browser, { design: image, rendered }, size, regions, masks);
      results = compared ?? new Map(regions.map(({ id }) => [id, '시안 그림의 크기가 시안과 다름']));
    }
    const pixels = new Map<string, Finding>([
      ...excluded.map((id): [string, Finding] => [id, { path: 'pixels', status: 'note', reason: '이미지나 그라데이션은 비교하지 않음' }]),
      ...[...results].map(([id, result]): [string, Finding] => [id, pixelFinding(result)]),
    ]);
    const { layers, ...result } = compareTree(document, mapping, fonts, matches, pixels);
    return {
      ...result,
      layers: layers.map((layer) => ({ ...layer, isAutoLinked: layer.id in autoLinks })),
      images: { rendered, design: image },
    };
  } finally {
    await browser.close();
  }
}

function hasText(node: FigmaNode): boolean {
  return drawnNodes(node).some(({ type }) => type === 'TEXT');
}

function drawnNodes(node: FigmaNode): FigmaNode[] {
  return isDrawn(node) ? [node, ...(node.children ?? []).flatMap(drawnNodes)] : [];
}

function entryOf(mapping: Mapping, id: string): MappingEntry {
  const entry = mapping[id];
  return typeof entry === 'string' ? { selector: entry } : (entry ?? {});
}

function selectorOf(mapping: Mapping, id: string): string {
  return entryOf(mapping, id).selector ?? `[data-figma-id~=${JSON.stringify(id)}]`;
}

function findLinks(page: Page, root: FigmaNode, mapping: Mapping, viewportWidth: number): Promise<Record<string, string>> {
  const entries = Object.keys(mapping).map((id) => ({ id, ...entryOf(mapping, id) }));
  return linkLayers(page, root, {
    selectors: Object.fromEntries(entries.flatMap(({ id, selector }) => (selector ? [[id, selector]] : []))),
    skipped: new Set(entries.filter(({ skip }) => typeof skip === 'string').map(({ id }) => id)),
    isFullPage: Math.round(root.absoluteBoundingBox?.width ?? 0) === viewportWidth,
  });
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
  await markTexts(page, nodes.filter(({ type }) => type === 'TEXT').map(({ id }) => selectorOf(mapping, id)));
  for (const { id, type } of nodes) {
    const selector = selectorOf(mapping, id);
    const elements = await measure(page, selector);
    const fonts = type === 'TEXT' && elements.length === 1 ? await usedFonts(page, cdp, selector) : [];
    matches.set(id, { elements, fonts });
  }
  return matches;
}

function holdsUnmatchedGraphic(node: FigmaNode, matches: Map<string, Match>): boolean {
  return (node.children ?? []).some(
    (child) =>
      isDrawn(child) && matches.get(child.id)?.elements.length !== 1 && (isGraphic(child) || holdsUnmatchedGraphic(child, matches)),
  );
}

function designRect({ absoluteBoundingBox: box }: FigmaNode, root: FigmaNode): Rect | undefined {
  const origin = root.absoluteBoundingBox;
  return box && origin ? { ...box, x: box.x - origin.x, y: box.y - origin.y } : undefined;
}

/**
 * 아이콘을 그림으로 비교할 자리와, 이미지나 그라데이션이 들어 있어 비교하지 않을 레이어를 고른다.
 * 아이콘은 안쪽 도형 대신 그것을 담은 요소만 연결하는 일이 많으므로,
 * 연결되지 않은 도형은 글자가 없는 가장 가까운 상자에서 비교한다.
 */
function pixelRegions(root: FigmaNode, matches: Map<string, Match>): { regions: Region[]; excluded: string[] } {
  const isMatched = ({ id }: FigmaNode) => matches.get(id)?.elements.length === 1;
  const drawings = drawnNodes(root).filter((node) => isMatched(node) && !hasText(node) && (isGraphic(node) || holdsUnmatchedGraphic(node, matches)));
  const regions = drawings.flatMap((node) => {
    const [element] = matches.get(node.id)?.elements ?? [];
    const design = designRect(node, root);
    return element && design && !drawnNodes(node).some(isPicture) ? [{ id: node.id, design, rendered: element.box }] : [];
  });
  return { regions, excluded: drawings.filter((node) => drawnNodes(node).some(isPicture)).map(({ id }) => id) };
}

// 이보다 적게 다르면 그리는 방식의 차이로 본다.
const PIXEL_RATIO = 0.01;

function pixelFinding(result: PixelResult | string): Finding {
  const path = 'pixels';
  if (typeof result === 'string') return { path, status: 'unchecked', reason: result };
  const { total, different } = result;
  if (total === 0) return { path, status: 'unchecked', reason: '글자에 모두 가려져 있음' };
  if (different / total <= PIXEL_RATIO) return { path, status: 'pass' };
  return { path, status: 'fail', reason: `그림이 ${((different / total) * 100).toFixed(1)}% 다름` };
}

type Compared = Omit<CheckResult, 'images' | 'layers'> & { layers: Omit<LayerResult, 'isAutoLinked'>[] };

function compareTree(
  root: FigmaNode,
  mapping: Mapping,
  substitutes: Record<string, string>,
  matches: Map<string, Match>,
  pixels: Map<string, Finding>,
): Compared {
  const rootCount = matches.get(root.id)?.elements.length ?? 0;
  if (rootCount !== 1) {
    throw new Error(
      `시안 전체(${root.name}, ${root.id})를 화면 요소 하나와 연결해야 위치를 잴 수 있습니다(지금 ${rootCount}개 연결됨)` +
        (rootCount === 0 ? '. 화면에서 찾지 못했으니 주소와 직접 적은 셀렉터가 맞는지 확인하세요' : ''),
    );
  }
  const result: Compared = { counts: { pass: 0, fail: 0, unchecked: 0, note: 0 }, layers: [], unmapped: [], unmappedOther: 0 };

  const boxesOf = groupBoxes(root, matches);
  const layers = new Map(
    drawnNodes(root).map((node) => [node.id, readLayer(node, root, mapping, substitutes, matches, boxesOf, pixels.get(node.id))]),
  );

  const visit = (
    node: FigmaNode,
    parentOpacity: number,
    parent?: FigmaNode,
    ancestor?: Placed,
    previous?: Placed,
    covered?: 'all' | 'graphics',
  ): Placed | undefined => {
    const { selector: mapped, skip } = entryOf(mapping, node.id);
    const layer = { id: node.id, name: node.name, selector: selectorOf(mapping, node.id) };
    const { elements = [] } = matches.get(node.id) ?? {};
    const { design, match } = layers.get(node.id)!;
    design.opacity = (design.opacity ?? 1) * parentOpacity;
    const pictureFinding = pixels.get(node.id);
    const isPictured = isCompared(pictureFinding);
    let coversChildren = isPictured ? 'all' : (covered ?? (pictureFinding && 'graphics'));
    let placed: Placed | undefined;

    if (typeof skip === 'string') {
      result.layers.push({ ...layer, findings: [{ path: 'layer', status: 'note', reason: skip }] });
      coversChildren = 'all';
    } else if (match) {
      const { element, rendered, isInvisible, isCentered, hidesWidth } = match;
      const contents = match.isTransparent && ancestor ? visibleInside(node, layers, mapping) : [];
      const size = { width: rendered.box?.width, height: rendered.box?.height };
      placed = match.placed && contents.length > 0 ? placeByContents(match.placed, contents) : match.placed;
      const isHolder = placed?.isHolder ?? false;
      const origin = placed && placeRelative(design, rendered, placed, parent, ancestor, previous);
      const error = placed?.error ?? 0;
      design.slack = {
        'box.height': heightRounding(node, parent),
        'box.x': ancestor && ((ancestor.isHolder && toStyleSpec(ancestor.node, root).hugsText) || followsHugText(node, ancestor.node)) ? HUG_TEXT_SHIFT : 0,
        'box.y': error,
        // CSS 자간은 마지막 글자 뒤에도 붙어서, 시안대로 만들어도 다음 레이어까지의 간격이 그만큼 달라진다.
        gap: parent?.layoutMode === 'VERTICAL' ? error + (previous?.error ?? 0) : Math.abs(previous?.node.style?.letterSpacing ?? 0),
      };
      if (isHolder) rendered.box = { ...rendered.box, ...size };
      if (isInvisible) excludeInvisibleSize(node, design, rendered, isHolder);
      if (isCentered) for (const spec of [design, rendered]) spec.box = { ...spec.box, height: undefined };
      if (hidesWidth) for (const spec of [design, rendered]) spec.box = { ...spec.box, width: undefined };
      design.excluded = { ...design.excluded, ...skip };
      // 그림으로 비교한 칠과 선은 수치로 비교하지 못했다고 다시 알리지 않는다.
      const isRedundant = ({ path, status }: Finding) =>
        isPictured && isGraphic(node) && status === 'unchecked' && /^(radius|fill|border)\b/.test(path) && !skip?.[path];
      const findings = compareSpecs(design, rendered).findings.filter((finding) => !isRedundant(finding));
      // 칠이 이미지인 레이어는 칠 항목에서 이미 알렸다.
      if (pictureFinding && !skip?.pixels && !isPicture(node)) findings.push(pictureFinding);
      if (node.type === 'TEXT' && element.text && !skip?.text) findings.push(textFinding(node, element));
      const boxOnImage = designRect(node, root);
      result.layers.push({ ...layer, findings, origin, boxes: boxOnImage && { design: boxOnImage, rendered: element.box } });
    } else if (elements.length > 1 || mapped) {
      const reason =
        elements.length > 1
          ? `요소 ${elements.length}개가 연결됨. 매핑 파일에서 ">> nth=0"처럼 순번을 정해야 함`
          : `셀렉터와 맞는 요소가 없음: ${mapped}`;
      result.layers.push({ ...layer, findings: [{ path: 'selector', status: 'fail', reason }] });
    } else if (covered !== 'all') {
      const isDrawing = !hasText(node) && (isGraphic(node) || holdsUnmatchedGraphic(node, matches));
      if (isDrawing) coversChildren = 'all';
      if (isDrawing ? covered !== 'graphics' : isVisibleContent(node, design)) result.unmapped.push({ id: node.id, name: node.name });
      else if (!isDrawing) result.unmappedOther++;
    }

    let previousChild: Placed | undefined;
    for (const child of (node.children ?? []).filter(isDrawn)) {
      const isInFlow = child.layoutPositioning !== 'ABSOLUTE';
      const placedChild = visit(child, design.opacity, node, placed ?? ancestor, isInFlow ? previousChild : undefined, coversChildren);
      if (isInFlow) previousChild = placedChild;
    }
    return placed;
  };
  visit(root, 1);

  for (const { status } of result.layers.flatMap(({ findings }) => findings)) result.counts[status]++;
  return result;
}

function isCompared(finding: Finding | undefined): boolean {
  return finding?.status === 'pass' || finding?.status === 'fail';
}

function readLayer(
  node: FigmaNode,
  root: FigmaNode,
  mapping: Mapping,
  substitutes: Record<string, string>,
  matches: Map<string, Match>,
  boxesOf: Map<number, FigmaNode[]>,
  pictureFinding: Finding | undefined,
): Layer {
  const design = toStyleSpec(node, root);
  applySubstitutes(node, design, substitutes);
  excludePictures(node, design);
  const { elements = [], fonts = [] } = matches.get(node.id) ?? {};
  const [element] = elements;
  if (!element || elements.length !== 1 || typeof entryOf(mapping, node.id).skip === 'string') return { design };

  const isInvisible = !isVisibleContent(node, design) && !pictureFinding;
  const boxes = boxesOf.get(element.key) ?? [];
  const isPaintedElsewhere = node.type !== 'TEXT' && mergePaints(node, design, boxes, root);
  const isShared = node.type === 'TEXT' && boxes.length > 0;
  const hugsLine = isShared || shrinksToLine(node, design, element);
  const hidesWidth = !design.hugsText && (hugsLine || isWholeLine(node, element));
  const rendered = toRenderedSpec(node, design, element, fonts, { isShared, hugsLine, hidesWidth });
  if (isPaintedElsewhere) dropPaints(rendered);
  if (isCompared(pictureFinding) && isDrawnByCss(node, matches, element)) dropDrawnPaints(design, rendered, element);
  if (isInvisible && isUnpainted(element)) {
    matchPadding(node, design, rendered, element);
    excludeHiddenRadius(node, design, rendered, element, root);
  }
  const isCentered = node.type === 'TEXT' && centerLine(node, design, rendered, element);
  const designBox = design.box as Rect | undefined;
  const renderedBox = rendered.box as Rect | undefined;
  const lineError = hasLineHeight(node) ? element.textError + (isCentered ? textRounding(node) / 2 : 0) : 0;
  const error = node.type === 'TEXT' ? Math.max(lineError, isOnBaseline(node, root) ? BASELINE_ROUNDING : 0) : 0;
  const placed = designBox && renderedBox && { node, design: designBox, rendered: renderedBox, error, hidesWidth, isHolder: false };
  const isTransparent = isInvisible && (isPaintedElsewhere || isUnpainted(element));
  return { design, match: { element, rendered, placed, isTransparent, isInvisible, isCentered, hidesWidth } };
}

// 피그마는 밑선을 맞춘 글자의 상자만 정수 위치로 옮긴다. 글자가 그려지는 자리는 그대로다.
const BASELINE_ROUNDING = 0.5;

function isOnBaseline(node: FigmaNode, root: FigmaNode): boolean {
  return drawnNodes(root).some(({ counterAxisAlignItems, children }) => counterAxisAlignItems === 'BASELINE' && children?.includes(node));
}

/** 안에 든 레이어 중 눈에 보이고 자리를 비교할 수 있는 가장 바깥 것들 */
function visibleInside(node: FigmaNode, layers: Map<string, Layer>, mapping: Mapping): Placed[] {
  return (node.children ?? []).filter(isDrawn).flatMap((child) => {
    const { skip } = entryOf(mapping, child.id);
    if (typeof skip === 'string' || Object.keys(skip ?? {}).some((path) => /^(box|gap)\b/.test(path))) return [];
    const { match } = layers.get(child.id)!;
    return match?.placed && !match.isInvisible ? [match.placed] : visibleInside(child, layers, mapping);
  });
}

/**
 * 칠이 없는 상자는 어디까지인지 보이지 않고, 같은 화면도 상자를 나누는 방법은 여러 가지다.
 * 그래서 요소의 상자 대신, 안에 보이는 것들이 시안에서 벗어난 만큼 시안의 상자를 옮긴 자리로 본다.
 */
function placeByContents({ node, design }: Placed, contents: Placed[]): Placed {
  const edges = (of: 'design' | 'rendered') => ({
    left: Math.min(...contents.map((item) => item[of].x)),
    top: Math.min(...contents.map((item) => item[of].y)),
    right: Math.max(...contents.map((item) => item[of].x + item[of].width)),
    bottom: Math.max(...contents.map((item) => item[of].y + item[of].height)),
  });
  const wanted = edges('design');
  const actual = edges('rendered');
  const left = actual.left - wanted.left;
  const top = actual.top - wanted.top;
  const rendered = {
    x: design.x + left,
    y: design.y + top,
    width: design.width + actual.right - wanted.right - left,
    height: design.height + actual.bottom - wanted.bottom - top,
  };
  const outermost = contents.filter(({ design: { y, height } }) => y === wanted.top || y + height === wanted.bottom);
  return { node, design, rendered, error: Math.max(...outermost.map(({ error }) => error)), hidesWidth: true, isHolder: true };
}

/** 요소마다 연결된 CSS 상자 레이어를 바깥쪽부터 모은다. */
function groupBoxes(root: FigmaNode, matches: Map<string, Match>): Map<number, FigmaNode[]> {
  const groups = new Map<number, FigmaNode[]>();
  for (const node of drawnNodes(root)) {
    const { elements = [] } = matches.get(node.id) ?? {};
    const [element] = elements;
    if (!element || elements.length !== 1 || !toStyleSpec(node, root).radius) continue;
    groups.set(element.key, [...(groups.get(element.key) ?? []), node]);
  }
  return groups;
}

const PAINTS = ['radius', 'fill', 'border', 'shadow'] as const;

/**
 * 시안에서 겹친 상자들이 화면에서 요소 하나면, 칠이 있는 가장 안쪽 레이어에서 합쳐 비교한다.
 * 다른 레이어에서 비교할 칠이면 true를 돌려준다.
 */
function mergePaints(node: FigmaNode, design: StyleSpec, boxes: FigmaNode[], root: FigmaNode): boolean {
  const painted = boxes
    .map((box) => ({ box, spec: toStyleSpec(box, root) }))
    .filter(({ box, spec }) => isVisibleContent(box, spec));
  const owner = painted.at(-1);
  if (!owner || boxes.length < 2 || !design.radius) return false;
  if (owner.box !== node) {
    dropPaints(design);
    return true;
  }
  design.fill ??= painted.findLast(({ spec }) => spec.fill)?.spec.fill;
  design.border ??= painted.findLast(({ spec }) => spec.border)?.spec.border;
  design.shadow ??= painted.findLast(({ spec }) => spec.shadow)?.spec.shadow;
  return false;
}

function dropPaints(spec: StyleSpec) {
  for (const key of PAINTS) spec[key] = undefined;
  const isPaint = (path: string) => /^(radius|fill|border|shadow|outline)\b/.test(path);
  const keep = (reasons: Record<string, string> = {}) => Object.fromEntries(Object.entries(reasons).filter(([path]) => !isPaint(path)));
  spec.unsupported = keep(spec.unsupported);
  spec.excluded = keep(spec.excluded);
}

function isUnpainted({ background, hasBackgroundImage, border, shadow, outline }: Measured): boolean {
  return !background && !hasBackgroundImage && !outline && Object.keys(border).length === 0 && shadow.length === 0;
}

/**
 * 연결되지 않은 바깥 도형을 요소의 테두리로 그린 작은 아이콘인지.
 * 상자가 크면 1px 선이 그림에서 차지하는 비율이 너무 작아 그림 비교로는 놓친다.
 */
function isDrawnByCss(node: FigmaNode, matches: Map<string, Match>, { box }: Measured): boolean {
  const outer = node.absoluteBoundingBox;
  if (!outer || Math.max(box.width, box.height) * PIXEL_RATIO >= 1) return false;
  return drawnNodes(node).some((shape) => {
    const inner = shape.absoluteBoundingBox;
    if (shape === node || !inner || !isGraphic(shape) || matches.get(shape.id)?.elements.length === 1) return false;
    const inset = Math.max(1, shape.strokeWeight ?? 0);
    return (
      Math.abs(inner.x - outer.x) <= inset &&
      Math.abs(inner.y - outer.y) <= inset &&
      Math.abs(inner.x + inner.width - outer.x - outer.width) <= inset &&
      Math.abs(inner.y + inner.height - outer.y - outer.height) <= inset
    );
  });
}

/** 그림으로 비교한 도형을 시안 상자에 없던 칠이라고 다시 알리지 않는다. */
function dropDrawnPaints(design: StyleSpec, rendered: StyleSpec, { outline, backdrop }: Measured) {
  if (!design.radius) return;
  if (!design.fill) rendered.fill = undefined;
  // outline은 상자 바깥에 그려져 그림 비교에 들어가지 않는다.
  if (!design.border && !outline) rendered.border = undefined;
  const fill = design.fill?.background;
  const hidesCorners = !design.border && (!fill || (backdrop && isSameColor(fill, backdrop)));
  if (hidesCorners && Object.values(design.radius).every((value) => value === 0)) design.radius = rendered.radius = undefined;
}

/** 배치용 상자의 여백은 어느 요소에 넣어도 똑같이 보인다. 시안 상자에 여백이 없고 화면 여백을 빼야 크기가 맞으면 안쪽 자리로 비교한다. */
function matchPadding(node: FigmaNode, design: StyleSpec, rendered: StyleSpec, { box, padding }: Measured) {
  const { width: wantedWidth, height: wantedHeight } = design.box ?? {};
  if (wantedWidth === undefined || wantedHeight === undefined) return;
  const fits = (value: number, wanted: number) => Math.abs(value - wanted) <= DEFAULT_TOLERANCE.geometry;
  const width = box.width - padding.left - padding.right;
  const height = box.height - padding.top - padding.bottom;
  if (!node.paddingLeft && !node.paddingRight && !fits(box.width, wantedWidth) && fits(width, wantedWidth)) {
    rendered.box = { ...rendered.box, x: box.x + padding.left, width };
  }
  if (!node.paddingTop && !node.paddingBottom && !fits(box.height, wantedHeight) && fits(height, wantedHeight)) {
    rendered.box = { ...rendered.box, y: box.y + padding.top, height };
  }
}

/** 칠이 없는 상자의 모서리는 안쪽 상자나 이미지를 잘라낼 때만 보인다. */
function excludeHiddenRadius(node: FigmaNode, design: StyleSpec, rendered: StyleSpec, { clips }: Measured, root: FigmaNode) {
  const corners = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'] as const;
  if (corners.every((corner) => design.radius?.[corner] === rendered.radius?.[corner])) return;
  const inner = drawnNodes(node).filter((child) => child !== node && child.type !== 'TEXT');
  const isClipping = node.clipsContent !== false || clips;
  if (isClipping && inner.some((child) => isVisibleContent(child, toStyleSpec(child, root)))) return;
  design.excluded = { ...design.excluded, radius: '칠이 없는 상자라 모서리가 보이지 않음' };
}

// 위치의 허용 오차와 더하면 1px이 된다.
const HUG_TEXT_SHIFT = 1 - DEFAULT_TOLERANCE.geometry;

/**
 * 피그마는 글자 폭을 정수로 올리므로, 같은 줄에서 그 뒤에 놓인 레이어는 화면보다 조금 밀려 있다.
 * 줄의 오른쪽 끝에 맞춰지는 레이어는 글자 폭이 달라도 밀리지 않는다.
 */
function followsHugText(node: FigmaNode, ancestor: FigmaNode): boolean {
  const inFlow = (ancestor.children ?? []).filter((child) => isDrawn(child) && child.layoutPositioning !== 'ABSOLUTE');
  const index = inFlow.findIndex((child) => drawnNodes(child).includes(node));
  const holder = inFlow[index];
  if (!holder) return false;
  const before = inFlow.slice(0, index);
  const isPinnedRight =
    ['SPACE_BETWEEN', 'MAX'].includes(ancestor.primaryAxisAlignItems ?? '') || before.some((child) => child.layoutSizingHorizontal === 'FILL');
  if (ancestor.layoutMode === 'HORIZONTAL' && !isPinnedRight && before.some((child) => toStyleSpec(child, ancestor).hugsText)) return true;
  return holder !== node && followsHugText(node, holder);
}

function excludePictures(node: FigmaNode, design: StyleSpec) {
  if (!isPicture(node)) return;
  const { unsupported = {} } = design;
  design.excluded = {};
  for (const path of ['radius', 'fill', 'fill.background', 'border', 'typography.color']) {
    const reason = unsupported[path];
    if (reason === undefined) continue;
    design.excluded[path] = `이미지나 그라데이션은 비교하지 않음(${reason})`;
    delete unsupported[path];
  }
}

/** 칠이 없는 상자의 크기는 안에 든 것으로 비교했거나 디자이너가 고정한 값이 아니면, 달라도 실패로 치지 않는다. */
function excludeInvisibleSize(node: FigmaNode, design: StyleSpec, rendered: StyleSpec, isHolder: boolean) {
  const sizings = { width: node.layoutSizingHorizontal, height: node.layoutSizingVertical };
  for (const key of ['width', 'height'] as const) {
    const wanted = design.box?.[key];
    const actual = rendered.box?.[key];
    if (!isHolder && sizings[key] !== 'HUG' && sizings[key] !== 'FILL') continue;
    const limit = key === 'width' && design.hugsText ? DEFAULT_TOLERANCE.hugTextWidth : DEFAULT_TOLERANCE.geometry;
    if (wanted === undefined || actual === undefined || Math.abs(wanted - actual) <= limit) continue;
    const px = (value: number) => `${Math.round(value * 100) / 100}px`;
    const reason = isHolder ? '보이지 않는 상자라 안에 보이는 것의 위치로 비교함' : '보이지 않는 상자이고 시안에서 크기를 고정하지 않음';
    design.excluded = {
      ...design.excluded,
      [`box.${key}`]: `${reason}(시안 ${px(wanted)}, 화면 ${px(actual)})`,
    };
  }
}

/** 한 줄 글자는 행간이 달라도 같은 자리에 보일 수 있으므로, 행간이 다르면 줄의 가운데가 놓인 위치로 비교한다. */
function centerLine(node: FigmaNode, design: StyleSpec, rendered: StyleSpec, { lines }: Measured): boolean {
  const wanted = design.typography?.lineHeight;
  const actual = rendered.typography?.lineHeight;
  if (wanted !== undefined && actual !== undefined && Math.abs(wanted - actual) <= DEFAULT_TOLERANCE.style) return false;
  const { height } = design.box ?? {};
  const { y, height: renderedHeight } = rendered.box ?? {};
  if (height === undefined || y === undefined || renderedHeight === undefined) return false;
  if (!hasLineHeight(node) || !isSingleLine(node) || lines !== 1) return false;
  rendered.box = { ...rendered.box, y: y + (renderedHeight - height) / 2, height };
  const describe = (value: number | undefined) => (value === undefined ? '자동' : `${Math.round(value * 100) / 100}px`);
  const reason = `한 줄이라 글자가 놓인 위치로 비교함(시안 ${describe(wanted)}, 화면 ${describe(actual)}). 주변 간격이나 높이가 틀리면 행간부터 확인`;
  design.excluded = { ...design.excluded, 'typography.lineHeight': reason };
  return true;
}

/** 내용이 매번 바뀌는 글자일 수도 있어서 실패로 치지 않는다. */
function textFinding({ characters = '' }: FigmaNode, { content }: Measured): Finding {
  const normalize = (value: string) => value.replace(/\s+/g, '').toLowerCase();
  if (normalize(characters) === normalize(content)) return { path: 'text', status: 'pass' };
  const shorten = (value: string) => JSON.stringify(value.replace(/\s+/g, ' ').trim().slice(0, 40));
  return {
    path: 'text',
    status: 'unchecked',
    reason: `글자가 시안과 다름. 다른 요소에 연결하지 않았는지 확인해야 함(시안 ${shorten(characters)}, 화면 ${shorten(content)})`,
  };
}

/** 글꼴을 바꾸면 글자 폭도 달라지므로, 그 폭에 맞춰 늘어나는 상자의 폭은 비교하지 않는다. */
function applySubstitutes(node: FigmaNode, design: StyleSpec, substitutes: Record<string, string>) {
  const substituteOf = ({ style }: FigmaNode) => substitutes[style?.fontFamily ?? ''];
  const substitute = substituteOf(node);
  if (design.typography && substitute) design.typography.fontFamily = substitute;

  const replaced = design.hugsText && drawnNodes(node).find((text) => isHugText(text) && substituteOf(text));
  if (!replaced) return;
  const reason = `글꼴을 ${replaced.style?.fontFamily}에서 ${substituteOf(replaced)}(으)로 바꿔 글자 폭이 달라짐`;
  design.excluded = { ...design.excluded, 'box.width': reason };
}

function isVisibleContent(node: FigmaNode, { fill, border, shadow, unsupported = {} }: StyleSpec): boolean {
  if (node.type === 'TEXT' || isPicture(node)) return true;
  if ('radius' in unsupported) return false;
  return Boolean(fill || border || shadow) || 'fill.background' in unsupported || 'border' in unsupported;
}

function toRenderedSpec(
  node: FigmaNode,
  design: StyleSpec,
  element: Measured,
  fonts: UsedFont[],
  line: LineFit,
): StyleSpec {
  const { box, text, shadow, background, backdrop, hasBackgroundImage, opacity } = element;
  const unsupported: Record<string, string> = {};
  const spec: StyleSpec = { box, opacity, unsupported };

  if (node.type === 'TEXT') {
    if (text) {
      const across = placeAcross(node, design, element, text, line);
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
    if (line.isShared) return spec;
  } else if (design.radius) {
    const [topLeft, topRight, bottomRight, bottomLeft] = element.radius.map(([horizontal]) => horizontal);
    spec.radius = matchPill(design, { topLeft, topRight, bottomRight, bottomLeft }, box);
    if (element.radius.some(([horizontal, vertical]) => Math.abs(horizontal - vertical) > 0.01)) {
      unsupported.radius = '타원 모서리';
    }
  }

  // 배경이 투명해도 뒤에 같은 색이 비치면 똑같이 보인다.
  const wanted = design.fill?.background;
  const showsBackdrop = !background && !hasBackgroundImage && wanted && backdrop && isSameColor(wanted, backdrop);
  spec.fill = { background: showsBackdrop ? backdrop : background };
  if (hasBackgroundImage) unsupported['fill.background'] = '배경 이미지나 그라데이션';
  readLines(design, element, spec, unsupported);
  if (design.fill && !design.border && isFilledByBorder(element)) {
    spec.fill = { background: Object.values(element.border)[0]?.color };
    spec.border = undefined;
  }
  spec.shadow = shadow;
  return spec;
}

/** <hr>처럼 한 가지 색의 테두리로만 채워진 요소인지. 같은 색을 칠한 상자와 똑같이 보인다. */
function isFilledByBorder({ box, border, borderStyles, background, hasBackgroundImage }: Measured): boolean {
  const { top, right, bottom, left } = border;
  const [first, ...rest] = Object.values(border);
  if (!first || background || hasBackgroundImage || borderStyles.some((style) => style !== 'solid')) return false;
  const isCovered = (size: number, start?: BorderSide, end?: BorderSide) => (start?.width ?? 0) + (end?.width ?? 0) >= size;
  return rest.every(({ color }) => isSameColor(color, first.color)) && (isCovered(box.height, top, bottom) || isCovered(box.width, left, right));
}

interface LineFit {
  /** 글자가 상자와 한 요소인지 */
  isShared: boolean;
  /** 글자 칸의 폭을 요소에서 알 수 없는지 */
  hugsLine: boolean;
  /** 글자 칸의 폭이 눈에 보이지 않는지 */
  hidesWidth: boolean;
}

/** 줄바꿈되거나 잘리지 않은 한 줄 글자인지. 글자가 같은 자리에 있으면 글자 칸의 폭은 달라도 똑같이 보인다. */
function isWholeLine(node: FigmaNode, { box, padding, text, lines, clips }: Measured): boolean {
  if (node.type !== 'TEXT' || !text || lines !== 1 || !isSingleLine(node)) return false;
  return !clips || text.x + text.width <= box.x + box.width - padding.right;
}

/** 한 줄 글자를 담은 요소가 글자만큼만 넓은지. 부모가 자리를 정해 주면 글자 칸이 시안보다 좁아도 똑같이 보인다. */
function shrinksToLine(node: FigmaNode, design: StyleSpec, { box, text, lines }: Measured): boolean {
  if (node.type !== 'TEXT' || design.hugsText || !text || lines !== 1 || !isSingleLine(node)) return false;
  return Math.abs(box.width - text.width) <= 1 && box.width < (design.box?.width ?? 0);
}

/**
 * 글자가 놓인 가로 위치. 폭이 정해진 글자 칸은 시안의 정렬대로 글자를 놓았을 때 칸이 있을 자리로 바꾼다.
 * 글자 칸의 폭을 알 수 없거나 눈에 보이지 않으면 시안의 폭을 쓴다.
 */
function placeAcross(
  node: FigmaNode,
  design: StyleSpec,
  { box, padding, clips }: Measured,
  text: Rect,
  { hugsLine, hidesWidth }: LineFit,
): Pick<Rect, 'x' | 'width'> {
  if (design.hugsText) return text;
  const width = (hidesWidth && design.box?.width) || box.width;
  // 말줄임으로 잘린 글자도 폭은 잘리기 전 값으로 재진다.
  const end = clips ? Math.min(text.x + text.width, box.x + box.width - padding.right) : text.x + text.width;
  const shift = { CENTER: 0.5, RIGHT: 1 }[node.style?.textAlignHorizontal ?? ''] ?? 0;
  const x = text.x + (end - text.x - width) * shift;
  // 시안의 글자 칸이 글자에 딱 맞으면 다음 레이어까지의 간격도 글자 끝에서 잰다.
  const isSnug = hugsLine && Math.abs(text.width - width) <= DEFAULT_TOLERANCE.hugTextWidth;
  return { x, width: isSnug ? text.width : width };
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
  design.box = { ...current.design };
  rendered.box = { ...current.rendered };
  if (!ancestor) {
    for (const spec of [design, rendered]) spec.box = { ...spec.box, x: undefined, y: undefined };
    return undefined;
  }

  const isRow = parent?.layoutMode === 'HORIZONTAL';
  const isStack = isRow || parent?.layoutMode === 'VERTICAL';
  // 양끝 정렬의 간격은 글자 폭에 따라 달라지므로 위치로 비교한다.
  const isSpaced = previous && isStack && parent?.layoutWrap !== 'WRAP' && parent?.primaryAxisAlignItems !== 'SPACE_BETWEEN';
  const flow = isSpaced ? (isRow ? 'x' : 'y') : undefined;

  for (const axis of ['x', 'y'] as const) {
    const before = axis === flow ? previous : undefined;
    // 앞 레이어의 끝이 보이지 않으면 어디에 맞춰 놓였는지 알 수 없으므로, 앞 레이어의 이동량과도 견준다.
    const isLoose = before && (before.isHolder || (axis === 'x' && before.hidesWidth));
    const isStacked = axis === 'y' && parent?.layoutMode === 'VERTICAL' && (parent.children ?? []).filter(isDrawn).length > 1;
    const isFlexible = !isStacked && (!before || isLoose) && (current.isHolder || (axis === 'x' && design.hugsText));
    const own = shiftOf(current, axis);
    const base = shiftOf(before ?? ancestor, axis);
    const bases = before ? (isLoose ? [base.end, base.start] : [base.end]) : [base.start];
    const inside = current.isHolder ? bases.filter((base) => (base - own.start) * (base - own.end) <= 0) : [];
    const [shift, from] = closest(isFlexible ? [own.start, (own.start + own.end) / 2, own.end, ...inside] : [own.start], bases);
    const size = axis === 'x' ? 'width' : 'height';
    if (before) {
      design.gap = current.design[axis] - before.design[axis] - before.design[size];
      rendered.gap = design.gap + shift - from;
      design.box[axis] = rendered.box[axis] = undefined;
    } else {
      design.box[axis] = current.design[axis] - ancestor.design[axis];
      rendered.box[axis] = design.box[axis]! + shift - from;
    }
    if (current.isHolder) {
      // 안에 든 것은 여기서 고른 이동량을 기준으로 재야, 묶음에서 넘어간 차이가 안에서 드러난다.
      current.rendered = { ...current.rendered, [axis]: current.design[axis] + shift, [size]: current.design[size] + own.end - shift };
    }
  }
  return flow ? `${ancestor.node.name}, 간격은 ${previous!.node.name}부터` : ancestor.node.name;
}

/** 시안에서 벗어난 px. 시작은 왼쪽이나 위, 끝은 오른쪽이나 아래 가장자리다. */
function shiftOf({ design, rendered }: Placed, axis: 'x' | 'y'): { start: number; end: number } {
  const size = axis === 'x' ? 'width' : 'height';
  const start = rendered[axis] - design[axis];
  return { start, end: start + rendered[size] - design[size] };
}

/** 글자 폭이 조금 다르면 가운데나 오른쪽 정렬에서 왼쪽 끝이 밀린다. 어느 쪽에 맞춘 것인지 알 수 없으므로 차이가 가장 작은 쌍을 고른다. */
function closest(shifts: number[], bases: number[]): [number, number] {
  const pairs = shifts.flatMap((shift) => bases.map((base): [number, number] => [shift, base]));
  return pairs.reduce((best, pair) => (Math.abs(pair[0] - pair[1]) < Math.abs(best[0] - best[1]) ? pair : best));
}

function heightRounding(node: FigmaNode, parent: FigmaNode | undefined): number {
  if (node.layoutSizingVertical !== 'FILL' || parent?.layoutMode !== 'VERTICAL') return textRounding(node);
  // 남는 높이를 채우는 상자는 형제들의 반올림만큼 달라진다.
  return (parent.children ?? []).reduce((sum, child) => sum + textRounding(child), 0);
}
