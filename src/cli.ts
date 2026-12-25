#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { check, type Mapping } from './check.ts';
import { renderReport } from './report.ts';
import { pull, writeSpecs, type Snapshot } from './snapshot.ts';

const DIR = 'pxfit';
const USAGE = `사용법:
  pxfit pull "<피그마 링크>"          시안을 ${DIR}/에 JSON으로 저장 (FIGMA_TOKEN 환경 변수 필요)
  pxfit spec                         저장된 시안으로 수치 명세 생성
  pxfit check <화면 주소> <시안.json>  화면을 재서 시안과 비교, 다르면 실패
    --viewport 1920x1080             브라우저 크기 (기본값: 시안 크기)
    --map <매핑.json>                 레이어 ID와 셀렉터를 짝지은 파일`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { viewport: { type: 'string' }, map: { type: 'string' } },
});
const [command, target, snapshotPath] = positionals;
const token = process.env.FIGMA_TOKEN;

if (command === 'pull' && target) {
  if (token) console.log(await pull(target, token, DIR));
  else fail('FIGMA_TOKEN 환경 변수에 피그마 토큰을 넣어 주세요');
} else if (command === 'spec') {
  const paths = existsSync(DIR) ? await writeSpecs(DIR) : [];
  if (paths.length > 0) console.log(paths.join('\n'));
  else fail(`${DIR}/에 저장된 시안이 없습니다. 먼저 pull을 실행하세요`);
} else if (command === 'check' && target && snapshotPath) {
  const { document } = JSON.parse(await readFile(snapshotPath, 'utf8')) as Snapshot;
  const mapping = values.map ? (JSON.parse(await readFile(values.map, 'utf8')) as Mapping) : {};
  const viewport = parseViewport(values.viewport) ?? document.absoluteBoundingBox;
  if (!viewport) throw new Error('시안 크기를 알 수 없습니다. --viewport로 정해 주세요');
  const size = { width: Math.round(viewport.width), height: Math.round(viewport.height) };
  const result = await check({ url: target, document, viewport: size, mapping });
  console.log(renderReport(result));
  if (result.counts.fail > 0) process.exitCode = 1;
} else {
  fail(USAGE);
}

function parseViewport(value: string | undefined): { width: number; height: number } | undefined {
  if (value === undefined) return undefined;
  const [, width, height] = /^(\d+)x(\d+)$/.exec(value) ?? [];
  if (!width || !height) throw new Error(`--viewport는 1920x1080처럼 적어 주세요: ${value}`);
  return { width: Number(width), height: Number(height) };
}

function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}
