import type { CheckResult } from './check.ts';
import type { Finding } from './compare.ts';
import { formatColor, isRGBA, type Leaf } from './spec.ts';

export function renderReport({ counts, layers, unmapped, unmappedOther }: CheckResult): string {
  const lines: string[] = [];

  const brokenFonts = layers.flatMap(({ name, findings }) =>
    findings.filter(({ path, status }) => path === 'typography.fontFamily' && status === 'fail').map((finding) => ({ name, ...finding })),
  );
  if (brokenFonts.length > 0) {
    lines.push('폰트부터 확인하세요. 글꼴이 다르면 글자 폭과 줄바꿈도 함께 틀어집니다.');
    for (const { name, design, rendered } of brokenFonts) lines.push(`  ${name}: 시안 ${design}, 화면 ${rendered}`);
    lines.push('');
  }

  for (const { id, name, origin, findings } of layers) {
    const failed = findings.filter(({ status }) => status === 'fail');
    if (failed.length === 0) continue;
    lines.push(`실패  ${name} (${id})`);
    for (const finding of failed) lines.push(`  ${describe(finding, origin)}`);
  }

  const unchecked = layers.flatMap(({ id, name, findings }) =>
    findings.filter(({ status }) => status === 'unchecked').map(({ path, reason }) => `  ${name} (${id}) ${path}: ${reason}`),
  );
  if (unchecked.length > 0) lines.push('미검사', ...unchecked);

  if (unmapped.length > 0) {
    lines.push('연결 안 됨 (검사하지 않음)', ...unmapped.map(({ id, name }) => `  ${name} (${id})`));
  }

  lines.push(
    `${counts.fail > 0 ? '실패' : '통과'}: 통과 ${counts.pass}, 실패 ${counts.fail}, 미검사 ${counts.unchecked}, ` +
      `연결 안 된 레이어 ${unmapped.length} (그 밖의 도형과 빈 묶음 ${unmappedOther})`,
  );
  return lines.join('\n');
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
