import { verdictOf, type CheckResult, type Verdict } from './check.ts';
import type { Finding, Status } from './compare.ts';
import { formatColor, isRGBA, type Leaf } from './spec.ts';

export const VERDICTS: Record<Verdict, string> = { pass: '통과', review: '확인 필요', fail: '실패' };

export function renderReport(result: CheckResult): string {
  const { counts, layers, unmapped, unmappedOther } = result;
  const lines: string[] = [];

  const brokenFonts = layers.flatMap(({ name, findings }) =>
    findings.filter(({ path, status }) => path === 'typography.fontFamily' && status === 'fail').map((finding) => ({ name, ...finding })),
  );
  if (brokenFonts.length > 0) {
    lines.push('폰트부터 확인하세요. 글꼴이 다르면 글자 폭과 줄바꿈도 함께 틀어집니다.');
    for (const { name, design, rendered } of brokenFonts) lines.push(`  ${name}: 시안 ${design}, 화면 ${rendered}`);
    lines.push('');
  }

  for (const { id, name, selector, isAutoLinked, origin, findings } of layers) {
    const failed = findings.filter(({ status }) => status === 'fail');
    if (failed.length === 0) continue;
    lines.push(`실패  ${name} (${id})${isAutoLinked ? ` [자동 연결: ${selector}]` : ''}`);
    for (const finding of failed) lines.push(`  ${describe(finding, origin)}`);
  }

  const list = (title: string, wanted: Status) => {
    const found = layers.flatMap(({ id, name, findings }) =>
      findings.filter(({ status }) => status === wanted).map(({ path, reason }) => `  ${name} (${id}) ${path}: ${reason}`),
    );
    if (found.length > 0) lines.push(title, ...found);
  };
  list('참고 (이유가 있어 비교하지 않음)', 'note');
  list('미검사 (직접 확인해야 함)', 'unchecked');

  if (unmapped.length > 0) {
    lines.push('연결 안 됨 (직접 확인해야 함)', ...unmapped.map(({ id, name }) => `  ${name} (${id})`));
  }

  lines.push(
    `${VERDICTS[verdictOf(result)]}: 통과 ${counts.pass}, 실패 ${counts.fail}, 미검사 ${counts.unchecked}, 참고 ${counts.note}, ` +
      `자동 연결 ${countAutoLinked(result)}, 연결 안 된 레이어 ${unmapped.length} (빈 묶음 ${unmappedOther})`,
  );
  return lines.join('\n');
}

export function countAutoLinked({ layers }: CheckResult): number {
  return layers.filter(({ isAutoLinked }) => isAutoLinked).length;
}

function describe({ path, design, rendered, delta, reason }: Finding, origin: string | undefined): string {
  if (reason) {
    const value = design ?? rendered;
    return `${path}: ${reason}${value === undefined ? '' : ` (${format(value)})`}`;
  }
  const difference = delta === undefined ? '' : ` (${delta > 0 ? '+' : ''}${format(delta)})`;
  const from = origin && ['box.x', 'box.y', 'gap'].includes(path) ? ` [기준: ${origin}]` : '';
  return `${path}: 시안 ${format(design)}, 화면 ${format(rendered)}${difference}${from}`;
}

export function format(value: Leaf | undefined): string {
  if (isRGBA(value)) return formatColor(value);
  return typeof value === 'number' ? String(Math.round(value * 100) / 100) : String(value);
}
