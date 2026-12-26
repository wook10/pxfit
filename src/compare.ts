import { flattenSpec, isRGBA, type Leaf, type RGBA, type StyleSpec } from './spec.ts';

/** unchecked는 비교하지 못해 직접 봐야 하는 값, note는 이유가 있어 비교하지 않은 값이다. */
export type Status = 'pass' | 'fail' | 'unchecked' | 'note';

export interface Tolerance {
  /** 글자, 모서리, 테두리, 그림자. 계산상 반올림만 허용한다. */
  style: number;
  /** 위치, 크기, 간격 */
  geometry: number;
  hugTextWidth: number;
}

export const DEFAULT_TOLERANCE: Tolerance = { style: 0.01, geometry: 0.5, hugTextWidth: 2 };

// 0–1 실수를 0–255 정수로 바꿀 때 생기는 오차까지만 허용한다.
const CHANNEL_ROUNDING = 0.5;
const ALPHA_ROUNDING = 0.005;

export interface Finding {
  path: string;
  status: Status;
  design?: Leaf;
  rendered?: Leaf;
  /** rendered − design. 숫자끼리 비교했을 때만 있다. */
  delta?: number;
  reason?: string;
}

export interface CompareResult {
  /** 실제로 비교한 값이 하나도 없으면 pass가 아니라 unchecked다. */
  status: Status;
  counts: Record<Status, number>;
  findings: Finding[];
}

export function compareSpecs(
  design: StyleSpec,
  rendered: StyleSpec,
  tolerance: Partial<Tolerance> = {},
): CompareResult {
  const limits = { ...DEFAULT_TOLERANCE, ...tolerance };
  const designLeaves = flattenSpec(design);
  const renderedLeaves = flattenSpec(rendered);
  const excluded = Object.entries(design.excluded ?? {});
  const unsupported = Object.entries({ ...rendered.unsupported, ...design.unsupported }).filter(([path]) => !isUnder(path, excluded));

  const findings: Finding[] = [
    ...excluded.map(([path, reason]): Finding => ({ path, status: 'note', reason })),
    ...unsupported.map(([path, reason]): Finding => ({ path, status: 'unchecked', reason })),
  ];
  for (const path of new Set([...designLeaves.keys(), ...renderedLeaves.keys()])) {
    if (isUnder(path, excluded) || isUnder(path, unsupported)) continue;
    const limit = limitFor(path, design.hugsText ?? false, limits) + (design.slack?.[path] ?? 0);
    findings.push({ path, ...compareLeaf(path, designLeaves.get(path), renderedLeaves.get(path), limit) });
  }

  const counts = { pass: 0, fail: 0, unchecked: 0, note: 0 };
  for (const { status } of findings) counts[status]++;
  const status = counts.fail > 0 ? 'fail' : counts.pass > 0 ? 'pass' : 'unchecked';
  return { status, counts, findings };
}

function isUnder(path: string, entries: [string, string][]): boolean {
  return entries.some(([parent]) => path === parent || path.startsWith(`${parent}.`));
}

function limitFor(path: string, hugsText: boolean, limits: Tolerance): number {
  if (path === 'opacity') return ALPHA_ROUNDING;
  if (path === 'box.width' && hugsText) return limits.hugTextWidth;
  return /^(box|padding|gap)\b/.test(path) ? limits.geometry : limits.style;
}

function compareLeaf(
  path: string,
  design: Leaf | undefined,
  rendered: Leaf | undefined,
  limit: number,
): Omit<Finding, 'path'> {
  if (design === undefined) {
    return /^(fill|border|shadow)\b/.test(path)
      ? { status: 'fail', rendered, reason: '시안에 없는데 화면에 있음' }
      : { status: 'unchecked', rendered, reason: '시안에 값이 없음' };
  }
  if (rendered === undefined) return { status: 'fail', design, reason: '시안에 있는데 화면에 없음' };

  if (typeof design === 'number' && typeof rendered === 'number') {
    const delta = round(rendered - design);
    return { status: passIf(Math.abs(delta) <= limit), design, rendered, delta };
  }
  if (isRGBA(design) && isRGBA(rendered)) {
    return { status: passIf(isSameColor(design, rendered)), design, rendered };
  }
  if (typeof design === 'string' && typeof rendered === 'string') {
    return { status: passIf(design.toLowerCase() === rendered.toLowerCase()), design, rendered };
  }
  return { status: passIf(design === rendered), design, rendered };
}

function passIf(matches: boolean): Status {
  return matches ? 'pass' : 'fail';
}

export function isSameColor(a: RGBA, b: RGBA): boolean {
  return (
    Math.abs(a.r - b.r) <= CHANNEL_ROUNDING &&
    Math.abs(a.g - b.g) <= CHANNEL_ROUNDING &&
    Math.abs(a.b - b.b) <= CHANNEL_ROUNDING &&
    round(Math.abs(a.a - b.a)) <= ALPHA_ROUNDING
  );
}

// 10.6 - 10.1 같은 부동소수점 오차가 허용 오차 경계에서 판정을 뒤집지 않게 한다.
function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
