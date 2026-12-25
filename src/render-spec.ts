import { isDrawn, toStyleSpec, type FigmaNode, type Sizing } from './figma.ts';
import type { Snapshot } from './snapshot.ts';
import { formatColor, type StyleSpec } from './spec.ts';

const SIZING: Record<Sizing, string> = { FIXED: '고정', HUG: '내용 맞춤', FILL: '채움' };
const ALIGN: Record<string, string> = { CENTER: '가운데', MAX: '끝', SPACE_BETWEEN: '양끝', BASELINE: '기준선' };

export function renderSpec({ fileKey, nodeId, lastModified, document }: Snapshot): string {
  const lines: string[] = [];
  const walk = (node: FigmaNode, depth: number) => {
    if (!isDrawn(node)) return;
    const indent = '  '.repeat(depth);
    lines.push(`${indent}- **${oneLine(node.name)}** \`${node.id}\` ${node.type}`);
    for (const detail of describe(node, toStyleSpec(node, document))) lines.push(`${indent}  - ${detail}`);
    // 합쳐진 도형의 조각은 따로 그려지지 않는다.
    if (node.type !== 'BOOLEAN_OPERATION') for (const child of node.children ?? []) walk(child, depth + 1);
  };
  walk(document, 0);

  return [
    `# ${oneLine(document.name)}`,
    '',
    `피그마 파일 \`${fileKey}\`, 레이어 \`${nodeId}\`, 마지막 수정 ${lastModified}`,
    '',
    '위치는 이 프레임의 왼쪽 위에서 잰 값이고, 크기에는 테두리가 들어간다.',
    '',
    ...lines,
    '',
  ].join('\n');
}

function describe(node: FigmaNode, spec: StyleSpec): string[] {
  const { box, radius, fill, border, typography, shadow, opacity, unsupported = {} } = spec;
  const details: string[] = [];

  if (box) {
    details.push(`위치: ${num(box.x)}, ${num(box.y)}`);
    details.push(
      `크기: ${num(box.width)}${sizing(node.layoutSizingHorizontal)} × ${num(box.height)}${sizing(node.layoutSizingVertical)}`,
    );
  }
  const layout = describeLayout(node);
  if (layout) details.push(`배치: ${layout}`);
  if (node.characters !== undefined) details.push(`내용: ${JSON.stringify(node.characters)}`);
  if (typography) {
    const { fontFamily, fontSize, fontWeight, lineHeight, letterSpacing, color } = typography;
    details.push(
      `글자: ${fontFamily} ${fontWeight}, ${num(fontSize)}px, 행간 ${lineHeight === undefined ? '자동' : `${num(lineHeight)}px`}, 자간 ${num(letterSpacing)}px`,
    );
    if (color) details.push(`글자색: ${formatColor(color)}`);
  }
  if (fill?.background) details.push(`배경: ${formatColor(fill.background)}`);
  const sides = Object.entries({ 위: border?.top, 오른쪽: border?.right, 아래: border?.bottom, 왼쪽: border?.left })
    .flatMap(([name, side]) => (side ? [`${name} ${num(side.width)}px ${formatColor(side.color)}`] : []));
  if (sides.length > 0) details.push(`테두리: ${sides.join(', ')}`);
  if (radius && Object.values(radius).some((value) => value !== 0)) {
    details.push(`모서리(왼쪽 위부터 시계 방향): ${Object.values(radius).map((value) => `${num(value)}px`).join(' ')}`);
  }
  for (const { inset, x, y, blur, spread, color } of shadow ?? []) {
    details.push(`그림자: ${inset ? 'inset ' : ''}${[x, y, blur, spread].map((v) => `${num(v)}px`).join(' ')} ${formatColor(color)}`);
  }
  if (opacity !== 1) details.push(`투명도: ${num(opacity)}`);
  for (const [reason, entries] of Object.entries(Object.groupBy(Object.entries(unsupported), ([, reason]) => reason))) {
    details.push(`미검사 ${entries?.map(([path]) => path).join(', ')}: ${reason}`);
  }
  return details;
}

function describeLayout(node: FigmaNode): string | undefined {
  if (!node.layoutMode || node.layoutMode === 'NONE') return undefined;
  const padding = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft];
  const parts = [{ HORIZONTAL: '가로', VERTICAL: '세로', GRID: '그리드' }[node.layoutMode]];
  if (node.layoutMode !== 'GRID') {
    const main = node.primaryAxisAlignItems ?? 'MIN';
    const cross = node.counterAxisAlignItems ?? 'MIN';
    // 양끝 정렬이면 피그마가 itemSpacing을 무시하므로 적지 않는다.
    if (main !== 'SPACE_BETWEEN') parts.push(`간격 ${num(node.itemSpacing ?? 0)}px`);
    if (node.layoutWrap === 'WRAP') parts.push(`줄바꿈, 줄 간격 ${num(node.counterAxisSpacing ?? 0)}px`);
    if (main !== 'MIN') parts.push(`주축 ${ALIGN[main] ?? main}`);
    if (cross !== 'MIN') parts.push(`교차축 ${ALIGN[cross] ?? cross}`);
  }
  parts.push(`안쪽 여백(위부터 시계 방향) ${padding.map((value) => `${num(value ?? 0)}px`).join(' ')}`);
  return parts.join(', ');
}

function sizing(value: Sizing | undefined): string {
  return value ? `(${SIZING[value]})` : '';
}

/** 소수 둘째 자리 반올림은 비교 허용 오차(0.01) 안에 든다. */
function num(value: number | undefined): string {
  return value === undefined ? '알 수 없음' : String(Math.round(value * 100) / 100);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
