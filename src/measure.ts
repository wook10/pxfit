import type { CDPSession, Locator, Page } from 'playwright';

import type { BorderSide, RGBA, Shadow } from './spec.ts';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 화면에서 잰 요소 하나. 위치는 페이지 왼쪽 위에서 잰다. */
export interface Measured {
  /** 셀렉터가 달라도 같은 요소면 같은 번호 */
  key: number;
  box: Rect;
  /** 글자가 실제로 차지한 영역. 높이는 행간까지 넣는다. */
  text?: Rect;
  /** 글자가 그려진 줄 수 */
  lines: number;
  /** 요소에 담긴 글자 */
  content: string;
  /** text의 세로 위치가 틀릴 수 있는 px. 크롬은 글자 사각형을 정수 위치에 맞춘다. */
  textError: number;
  /** 조상까지 곱한 값 */
  opacity: number;
  /** 모서리마다 [가로, 세로] 반지름 */
  radius: [number, number][];
  background?: RGBA;
  /** 요소 뒤로 비치는 불투명한 배경색 */
  backdrop?: RGBA;
  hasBackgroundImage: boolean;
  /** 상자 밖으로 나간 내용을 잘라내는지 */
  clips: boolean;
  padding: { top: number; right: number; bottom: number; left: number };
  border: { top?: BorderSide; right?: BorderSide; bottom?: BorderSide; left?: BorderSide };
  borderStyles: string[];
  /** offset은 상자 끝에서 바깥으로 떨어진 거리 */
  outline?: BorderSide & { style: string; offset: number };
  shadow: Shadow[];
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight?: number;
  letterSpacing: number;
  color: RGBA;
}

export interface UsedFont {
  familyName: string;
  isCustomFont: boolean;
}

/** 페이지가 다 그려지고 움직임이 끝날 때까지 기다린다. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const QUIET_MS = 500;
    const DEADLINE_MS = 10_000;
    await new Promise<void>((resolve) => {
      let quiet = setTimeout(finish, QUIET_MS);
      const deadline = setTimeout(finish, DEADLINE_MS);
      const observer = new MutationObserver(() => {
        clearTimeout(quiet);
        quiet = setTimeout(finish, QUIET_MS);
      });
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      function finish() {
        observer.disconnect();
        clearTimeout(quiet);
        clearTimeout(deadline);
        resolve();
      }
    });
    await document.fonts.ready;
    for (const animation of document.getAnimations()) {
      if (animation.effect?.getComputedTiming().endTime === Infinity) animation.cancel();
      else animation.finish();
    }
  });
}

/** 글자 레이어와 연결된 요소를 기억해 둔다. 이 요소를 감싼 글자를 잴 때는 안쪽 글자를 뺀다. */
export async function markTexts(page: Page, selectors: string[]): Promise<void> {
  for (const selector of selectors) {
    await page.locator(selector).evaluateAll((elements) => {
      const store = globalThis as typeof globalThis & { __pxlintTexts?: Set<Element> };
      store.__pxlintTexts ??= new Set();
      for (const element of elements) store.__pxlintTexts.add(element);
    });
  }
}

/** 셀렉터에 맞는 요소를 모두 잰다. */
export function measure(page: Page, selector: string): Promise<Measured[]> {
  return page.locator(selector).evaluateAll(measureInPage);
}

/** 요소의 글자를 그리는 데 실제로 쓰인 글꼴. CSS에 적힌 이름이 아니라 대체 글꼴까지 드러난다. */
export async function usedFonts(page: Page, cdp: CDPSession, selector: string): Promise<UsedFont[]> {
  const nodeId = await nodeIdOf(cdp, page.locator(selector));
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  return fonts;
}

/**
 * 마우스를 올리거나 키보드로 선택한 모습을 cdp 세션이 열려 있는 동안 고정한다.
 * 실제로도 조상까지 :hover와 :focus-within이 되므로 함께 고정한다.
 */
export async function forceStates(page: Page, cdp: CDPSession, states: { hover?: string; focus?: string }): Promise<void> {
  const classes = new Map<number, string[]>();
  const add = async (locator: Locator, ...names: string[]) => {
    for (const element of await locator.all()) {
      const nodeId = await nodeIdOf(cdp, element);
      classes.set(nodeId, [...(classes.get(nodeId) ?? []), ...names]);
    }
  };
  const withAncestors = (selector: string) => page.locator(selector).locator('xpath=ancestor-or-self::*');
  if (states.hover) await add(withAncestors(states.hover), 'hover');
  if (states.focus) {
    await add(withAncestors(states.focus), 'focus-within');
    await add(page.locator(states.focus), 'focus', 'focus-visible');
  }
  for (const [nodeId, forcedPseudoClasses] of classes) {
    await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
  }
}

async function nodeIdOf(cdp: CDPSession, locator: Locator): Promise<number> {
  await locator.evaluate((element) => Object.assign(globalThis, { __pxlintElement: element }));
  const { result } = await cdp.send('Runtime.evaluate', { expression: 'globalThis.__pxlintElement' });
  if (!result.objectId) throw new Error(`요소를 찾을 수 없습니다: ${locator}`);
  const { nodeId } = await cdp.send('DOM.requestNode', { objectId: result.objectId });
  return nodeId;
}

// 브라우저 안에서 실행되므로 이 함수 밖의 값은 쓸 수 없다.
function measureInPage(elements: Element[]): Measured[] {
  const store = globalThis as typeof globalThis & { __pxlintMeasured?: Element[]; __pxlintTexts?: Set<Element> };
  const measured = (store.__pxlintMeasured ??= []);
  const linkedTexts = store.__pxlintTexts ?? new Set<Element>();
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;

  const toColor = (css: string): RGBA => {
    const rgb = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(css);
    if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: Number(rgb[4] ?? 1) };
    // oklch() 같은 색은 캔버스로 바꾼다. 반투명하게 칠하면 색이 뭉개지므로 투명도는 따로 읽는다.
    const alpha = / \/ ([\d.]+)\)$/.exec(css);
    context.fillStyle = css.replace(/ \/ [\d.]+\)$/, ')');
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a: Number(alpha?.[1] ?? 1) };
  };

  const toRect = (left: number, top: number, right: number, bottom: number): Rect => ({
    x: left + scrollX,
    y: top + scrollY,
    width: right - left,
    height: bottom - top,
  });

  const textNodesOf = (element: Element): Node[] => {
    const nodes: Node[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      let inner = walker.currentNode.parentElement;
      while (inner && inner !== element && !linkedTexts.has(inner)) inner = inner.parentElement;
      if (inner === element) nodes.push(walker.currentNode);
    }
    return nodes;
  };

  /** 입력칸의 글자는 문서에 없어 Range로 잴 수 없으므로, 칸의 안쪽과 글꼴로 자리를 구한다. */
  const measureField = (field: HTMLInputElement, content: string, style: CSSStyleDeclaration): Rect | undefined => {
    const fieldStyle = getComputedStyle(field);
    const { textAlign, direction, lineHeight: declared } = fieldStyle;
    const inset = (side: 'Left' | 'Top' | 'Bottom') => parseFloat(fieldStyle[`padding${side}`]) + parseFloat(fieldStyle[`border${side}Width`]);
    if (!content || direction !== 'ltr' || !['start', 'left'].includes(textAlign)) return undefined;
    const rect = field.getBoundingClientRect();
    const left = rect.left + inset('Left');
    const top = rect.top + inset('Top');
    const height = rect.height - inset('Top') - inset('Bottom');
    const lineHeight = declared === 'normal' ? height : parseFloat(declared);
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    context.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
    const width = context.measureText(content).width - (parseFloat(style.letterSpacing) || 0);
    const y = top + (height - lineHeight) / 2;
    return toRect(left, y, left + width, y + lineHeight);
  };

  const measureText = (element: Element, lineHeight: number | undefined, letterSpacing: number): { rect: Rect; lines: number } | undefined => {
    const rects: DOMRect[] = [];
    for (const node of textNodesOf(element)) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      rects.push(...[...range.getClientRects()].filter(({ width }) => width > 0));
    }
    const [first] = rects;
    if (!first) return undefined;
    // 글자 사각형에는 행간이 빠져 있어 위아래로 반씩 더한다.
    const leading = lineHeight === undefined ? 0 : (lineHeight - first.height) / 2;
    const rect = toRect(
      Math.min(...rects.map(({ left }) => left)),
      Math.min(...rects.map(({ top }) => top)) - leading,
      // CSS 자간은 마지막 글자 뒤에도 붙지만 피그마 글자 폭에는 없다.
      Math.max(...rects.map(({ right }) => right)) - letterSpacing,
      Math.max(...rects.map(({ bottom }) => bottom)) + leading,
    );
    // 한 줄 안에서도 글자 크기가 섞이면 위치가 조금씩 다르므로, 가운데가 반 줄 넘게 떨어져야 다른 줄로 센다.
    const centers = rects.map(({ top, bottom }) => (top + bottom) / 2).sort((a, b) => a - b);
    const lines = 1 + centers.filter((center, i) => i > 0 && center - centers[i - 1]! > first.height / 2).length;
    return { rect, lines };
  };

  /** 요소의 글자 줄만 담은 상자의 세로 범위. 다른 것도 담겨 있으면 undefined다. */
  const lineBox = (element: Element, text: Rect): Pick<Rect, 'y' | 'height'> | undefined => {
    let block = element;
    while (getComputedStyle(block).display === 'inline' && block.parentElement) block = block.parentElement;
    const style = getComputedStyle(block);
    const rect = block.getBoundingClientRect();
    const inset = (side: 'top' | 'bottom') =>
      parseFloat(style.getPropertyValue(`padding-${side}`)) + parseFloat(style.getPropertyValue(`border-${side}-width`));
    const y = rect.top + scrollY + inset('top');
    const height = rect.height - inset('top') - inset('bottom');
    return Math.abs(y - text.y) <= 1 && Math.abs(height - text.height) <= 1 ? { y, height } : undefined;
  };

  const backdropOf = (element: Element): RGBA | undefined => {
    const rect = element.getBoundingClientRect();
    const isCanvas = (node: Element) => node === document.documentElement || node === document.body;
    // html이 투명하면 body의 배경이 화면 전체에 깔린다.
    for (let node = element === document.documentElement ? document.body : element.parentElement; node; node = node.parentElement) {
      const { backgroundColor, backgroundImage } = getComputedStyle(node);
      if (backgroundImage !== 'none') return undefined;
      const color = toColor(backgroundColor);
      if (color.a === 0) continue;
      const { left, top, right, bottom } = node.getBoundingClientRect();
      const isBehind = isCanvas(node) || (left <= rect.left && top <= rect.top && right >= rect.right && bottom >= rect.bottom);
      return color.a === 1 && isBehind ? color : undefined;
    }
    return getComputedStyle(document.documentElement).colorScheme.includes('dark') ? undefined : { r: 255, g: 255, b: 255, a: 1 };
  };

  const toShadows = (css: string): Shadow[] =>
    css === 'none'
      ? []
      : css
          .split(/,\s*(?![^(]*\))/)
          .map((part) => {
            const color = /^[a-z-]+\([^)]*\)/.exec(part)?.[0] ?? '';
            const [x = 0, y = 0, blur = 0, spread = 0] = part.slice(color.length).match(/-?[\d.]+(?=px)/g)?.map(Number) ?? [];
            return { x, y, blur, spread, color: toColor(color), inset: part.endsWith('inset') };
          })
          .filter(({ color }) => color.a > 0);

  return elements.map((element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const box = toRect(rect.left, rect.top, rect.right, rect.bottom);

    let opacity = style.visibility === 'visible' ? 1 : 0;
    for (let node: Element | null = element; node; node = node.parentElement) {
      opacity *= Number(getComputedStyle(node).opacity);
    }

    const border: Measured['border'] = {};
    const borderStyles: string[] = [];
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      const width = parseFloat(style.getPropertyValue(`border-${side}-width`));
      const color = toColor(style.getPropertyValue(`border-${side}-color`));
      if (width === 0 || color.a === 0) continue;
      border[side] = { width, color };
      borderStyles.push(style.getPropertyValue(`border-${side}-style`));
    }

    const outlineWidth = style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth);
    const outlineColor = toColor(style.outlineColor);

    const toRadius = (css: string): [number, number] => {
      const [horizontal = '0', vertical = horizontal] = css.split(' ');
      const px = (value: string, size: number) => (value.endsWith('%') ? (parseFloat(value) / 100) * size : parseFloat(value));
      return [px(horizontal, box.width), px(vertical, box.height)];
    };

    const background = toColor(style.backgroundColor);
    const field = element instanceof HTMLInputElement && /^(text|search|email|tel|url|number)$/.test(element.type) ? element : undefined;
    const textStyle = field && !field.value ? getComputedStyle(field, '::placeholder') : style;
    const content = field ? field.value || field.placeholder : textNodesOf(element).map(({ textContent }) => textContent).join('');
    // 크롬은 안내 글자의 행간을 늘 normal로 알려주므로 입력칸의 값을 쓴다.
    const lineHeight = style.lineHeight === 'normal' ? undefined : parseFloat(style.lineHeight);
    const letterSpacing = textStyle.letterSpacing === 'normal' ? 0 : parseFloat(textStyle.letterSpacing);
    const fieldText = field && measureField(field, content, textStyle);
    const { rect: text, lines = 0 } = fieldText ? { rect: fieldText, lines: 1 } : (measureText(element, lineHeight, letterSpacing) ?? {});
    const line = text && !field && lineBox(element, text);
    if (!measured.includes(element)) measured.push(element);
    return {
      key: measured.indexOf(element),
      box,
      lines,
      content,
      text: text && { ...text, ...line },
      textError: text && !line && !field ? 0.5 : 0,
      opacity,
      radius: [
        style.borderTopLeftRadius,
        style.borderTopRightRadius,
        style.borderBottomRightRadius,
        style.borderBottomLeftRadius,
      ].map(toRadius),
      background: background.a > 0 ? background : undefined,
      backdrop: backdropOf(element),
      hasBackgroundImage: style.backgroundImage !== 'none',
      clips: style.overflowX !== 'visible',
      padding: {
        top: parseFloat(style.paddingTop),
        right: parseFloat(style.paddingRight),
        bottom: parseFloat(style.paddingBottom),
        left: parseFloat(style.paddingLeft),
      },
      border,
      borderStyles,
      outline:
        outlineWidth > 0 && outlineColor.a > 0
          ? { width: outlineWidth, color: outlineColor, style: style.outlineStyle, offset: parseFloat(style.outlineOffset) }
          : undefined,
      shadow: toShadows(style.boxShadow),
      fontFamily: textStyle.fontFamily,
      fontSize: parseFloat(textStyle.fontSize),
      fontWeight: Number(textStyle.fontWeight),
      lineHeight,
      letterSpacing,
      color: toColor(textStyle.color),
    };
  });
}
