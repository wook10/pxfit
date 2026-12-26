import type { Page } from 'playwright';

import { isDrawn, isVisible, type FigmaNode } from './figma.ts';
import type { Rect } from './measure.ts';

interface LinkNode {
  id: string;
  box: Rect;
  /** 글자 레이어에만 있다. */
  text?: string;
  isPainted: boolean;
  children: LinkNode[];
}

interface LinkOptions {
  /** 직접 연결한 레이어 ID → 셀렉터. 바꾸지 않고 다른 레이어를 찾는 기준으로 쓴다. */
  selectors: Record<string, string>;
  /** 안쪽까지 연결하지 않을 레이어 ID */
  skipped: Set<string>;
  /** 시안의 폭이 브라우저 폭과 같은지 */
  isFullPage: boolean;
}

/**
 * 연결하지 않은 레이어를 화면에서 찾아 레이어 ID → 셀렉터로 돌려준다.
 * 글자가 같은 요소를 먼저 찾고, 그 글자를 감싼 상자는 크기로, 글자 없는 도형은 자리로 찾는다.
 * 잘못 연결하면 틀린 값을 알려주게 되므로, 하나로 정할 수 없는 레이어는 연결하지 않는다.
 */
export async function linkLayers(page: Page, root: FigmaNode, options: LinkOptions): Promise<Record<string, string>> {
  const tree = toLinkNode(root, root, options.skipped);
  if (!tree) return {};
  for (const [id, selector] of Object.entries(options.selectors)) {
    await page.locator(selector).evaluateAll((elements, id) => {
      const store = globalThis as typeof globalThis & { __pxlintLinks?: Map<string, Element[]> };
      (store.__pxlintLinks ??= new Map()).set(id, elements);
    }, id);
  }
  return page.evaluate(linkInPage, { tree, isFullPage: options.isFullPage });
}

function toLinkNode(node: FigmaNode, root: FigmaNode, skipped: Set<string>): LinkNode | undefined {
  const { id, type, characters, absoluteBoundingBox: box, children = [] } = node;
  const origin = root.absoluteBoundingBox;
  if (!isDrawn(node) || skipped.has(id) || !box || !origin) return undefined;
  return {
    id,
    box: { ...box, x: box.x - origin.x, y: box.y - origin.y },
    text: type === 'TEXT' ? characters : undefined,
    isPainted: isVisible(node),
    children: children.flatMap((child) => toLinkNode(child, root, skipped) ?? []),
  };
}

// 브라우저 안에서 실행되므로 이 함수 밖의 값은 쓸 수 없다.
function linkInPage({ tree, isFullPage }: { tree: LinkNode; isFullPage: boolean }): Record<string, string> {
  const store = globalThis as typeof globalThis & { __pxlintLinks?: Map<string, Element[]> };
  const given = new Map(store.__pxlintLinks);
  for (const element of document.querySelectorAll('[data-figma-id]')) {
    for (const id of element.getAttribute('data-figma-id')!.split(/\s+/)) {
      if (!store.__pxlintLinks?.has(id)) given.set(id, [...(given.get(id) ?? []), element]);
    }
  }

  const rectOf = (element: Element): Rect => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: x + scrollX, y: y + scrollY, width, height };
  };
  const elements = [...document.body.querySelectorAll('*')].filter((element) => {
    const { width, height } = rectOf(element);
    // 화면 낭독기용 글자는 가로세로 1px인 상자에 숨겨 둔다. 구분선은 한쪽만 1px이다.
    return width > 0 && height > 0 && (width > 1 || height > 1) && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  });
  const normalize = (text: string) => text.replace(/\s+/g, '').toLowerCase();
  const textOf = (element: Element): string => {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return normalize(element.value || element.placeholder);
    const hasOwnText = [...element.childNodes].some(({ nodeType, textContent }) => nodeType === Node.TEXT_NODE && textContent?.trim());
    return hasOwnText ? normalize(element.textContent ?? '') : '';
  };
  const elementsByText = Map.groupBy(elements.filter(textOf), textOf);

  const parents = new Map<LinkNode, LinkNode>();
  const nodes: LinkNode[] = [];
  const collect = (node: LinkNode) => {
    nodes.push(node);
    for (const child of node.children) {
      parents.set(child, node);
      collect(child);
    }
  };
  collect(tree);
  const textsIn = (node: LinkNode): LinkNode[] => (node.text === undefined ? node.children.flatMap(textsIn) : [node]);

  const links = new Map<LinkNode, Element>();
  const isGiven = ({ id }: LinkNode) => given.has(id);
  for (const node of nodes) {
    const [element, ...others] = given.get(node.id) ?? [];
    if (element && others.length === 0) links.set(node, element);
  }

  const isPainted = (element: Element) => {
    const { backgroundColor, backgroundImage, boxShadow, borderTopWidth, borderBottomWidth } = getComputedStyle(element);
    const hasBorder = parseFloat(borderTopWidth) + parseFloat(borderBottomWidth) > 0;
    return !/^rgba\(.*, 0\)$/.test(backgroundColor) || backgroundImage !== 'none' || boxShadow !== 'none' || hasBorder;
  };

  /** 상자에 든 글자를 모두 담고 다른 글자는 담지 않은 요소 중 크기가 가장 비슷한 것 */
  const findBox = (node: LinkNode): Element | undefined => {
    const texts = textsIn(node);
    const inside = texts.flatMap((text) => links.get(text) ?? []);
    const [first] = inside;
    if (!first) return undefined;
    const outside = nodes.flatMap((other) => (other.text !== undefined && !texts.includes(other) && links.get(other)) || []);
    let best: { element: Element; cost: number } | undefined;
    for (let element: Element | null = first; element; element = element.parentElement) {
      if (element === document.documentElement && node !== tree) break;
      if (!inside.every((text) => element!.contains(text))) continue;
      if (outside.some((text) => element!.contains(text))) break;
      const { width, height } = rectOf(element);
      const cost = Math.abs(width - node.box.width) + Math.abs(height - node.box.height) + (isPainted(element) === node.isPainted ? 0 : 60);
      if (!best || cost < best.cost) best = { element, cost };
    }
    // 글자를 절반도 찾지 못했으면 다른 상자일 수 있으므로 크기가 거의 같아야 한다.
    const limit = inside.length < texts.length / 2 ? 16 : Math.max(60, (node.box.width + node.box.height) * 0.35);
    return best && best.cost < limit ? best.element : undefined;
  };

  const linkBoxes = () => {
    for (const node of nodes) {
      if (node === tree || node.text !== undefined || isGiven(node)) continue;
      const element = findBox(node);
      if (element) links.set(node, element);
      else links.delete(node);
    }
  };

  /** 같은 글자가 시안과 화면에 같은 수만큼 있는 가장 좁은 상자 안에서만 짝짓는다. */
  const linkTexts = (canRepeat: boolean): boolean => {
    const used = new Set(nodes.flatMap((node) => (node.text === undefined ? [] : (given.get(node.id) ?? links.get(node) ?? []))));
    let hasLinked = false;
    for (const node of nodes) {
      if (node.text === undefined || links.has(node) || isGiven(node)) continue;
      const wanted = normalize(node.text);
      for (let scope = parents.get(node); scope; scope = parents.get(scope)) {
        const area = scope === tree ? (links.get(tree) ?? document.documentElement) : links.get(scope);
        if (!area) continue;
        const same = textsIn(scope).filter((text) => !links.has(text) && !isGiven(text) && normalize(text.text!) === wanted);
        const found = (elementsByText.get(wanted) ?? []).filter((element) => area.contains(element) && !used.has(element));
        if (found.length === 0) break;
        if (same.length !== found.length || (same.length > 1 && !canRepeat)) continue;
        const byPlace = (a: Rect, b: Rect) => (Math.abs(a.y - b.y) > Math.min(a.height, b.height) / 2 ? a.y - b.y : a.x - b.x);
        same.sort((a, b) => byPlace(a.box, b.box));
        found.sort((a, b) => byPlace(rectOf(a), rectOf(b)));
        same.forEach((text, i) => {
          links.set(text, found[i]!);
          used.add(found[i]!);
        });
        hasLinked = true;
        break;
      }
    }
    return hasLinked;
  };
  // 하나뿐인 글자로 상자를 찾으면, 여러 번 나오는 글자도 그 상자 안에서는 하나로 정해질 수 있다.
  for (let canRepeat = false; ; ) {
    const hasLinked = linkTexts(canRepeat);
    if (hasLinked) linkBoxes();
    if (!hasLinked && canRepeat) break;
    canRepeat = !hasLinked;
  }

  // 글자가 하나도 맞지 않으면 다른 화면일 수 있으므로 전체를 연결하지 않는다.
  if (!isGiven(tree) && links.size > 0) {
    const element = findBox(tree) ?? (isFullPage ? document.documentElement : undefined);
    if (element) links.set(tree, element);
  }

  const taken = new Set([...links.values(), ...nodes.flatMap(({ id }) => given.get(id) ?? [])]);
  const linkShapes = (node: LinkNode, anchor: LinkNode) => {
    const container = links.get(anchor);
    if (container && !links.has(node) && !isGiven(node) && node.text === undefined && textsIn(node).length === 0) {
      const from = rectOf(container);
      const near = elements
        .filter((element) => container !== element && container.contains(element) && !taken.has(element))
        .filter((element) => !element.textContent?.trim() && !element.parentElement?.closest('svg'))
        .map((element) => {
          const { x, y, width, height } = rectOf(element);
          const distance =
            Math.abs(x - from.x - (node.box.x - anchor.box.x)) +
            Math.abs(y - from.y - (node.box.y - anchor.box.y)) +
            Math.abs(width - node.box.width) +
            Math.abs(height - node.box.height);
          return { element, distance: distance + (isPainted(element) === node.isPainted ? 0 : 1) };
        })
        .sort((a, b) => a.distance - b.distance);
      const [best, next] = near;
      const isClear = !next || next.distance - best!.distance >= 4 || best!.element.contains(next.element) || next.element.contains(best!.element);
      if (best && best.distance < 16 && isClear) {
        links.set(node, best.element);
        taken.add(best.element);
      }
    }
    // 글자를 하나도 찾지 못한 상자는 화면에 없을 수 있다. 그 자리에 온 다른 상자의 도형을 연결하지 않는다.
    const texts = textsIn(node);
    if (texts.length > 0 && !links.has(node) && !texts.some((text) => links.has(text))) return;
    for (const child of node.children) linkShapes(child, links.has(node) ? node : anchor);
  };
  linkShapes(tree, tree);

  const pathOf = (element: Element): string => {
    const steps: string[] = [];
    for (let node = element; node !== document.documentElement; node = node.parentElement!) {
      steps.unshift(node === document.body ? 'body' : `${CSS.escape(node.localName)}:nth-child(${[...node.parentElement!.children].indexOf(node) + 1})`);
    }
    return steps.join(' > ') || 'html';
  };
  return Object.fromEntries([...links].filter(([node]) => !isGiven(node)).map(([{ id }, element]) => [id, pathOf(element)]));
}
