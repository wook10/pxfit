#!/usr/bin/env node
import { existsSync } from 'node:fs';

import { pull, writeSpecs } from './snapshot.ts';

const DIR = 'pxfit';
const USAGE = `사용법:
  pxfit pull "<피그마 링크>"   시안을 ${DIR}/에 JSON으로 저장 (FIGMA_TOKEN 환경 변수 필요)
  pxfit spec                  저장된 시안으로 수치 명세 생성`;

const [command, link] = process.argv.slice(2);
const token = process.env.FIGMA_TOKEN;

if (command === 'pull' && link) {
  if (token) console.log(await pull(link, token, DIR));
  else fail('FIGMA_TOKEN 환경 변수에 피그마 토큰을 넣어 주세요');
} else if (command === 'spec') {
  const paths = existsSync(DIR) ? await writeSpecs(DIR) : [];
  if (paths.length > 0) console.log(paths.join('\n'));
  else fail(`${DIR}/에 저장된 시안이 없습니다. 먼저 pull을 실행하세요`);
} else {
  fail(USAGE);
}

function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}
