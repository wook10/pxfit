#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs, stripVTControlCharacters } from 'node:util';

import { checkFiles } from './check.ts';
import { CONFIG_PATH, DIR, loadConfig, type CheckInput } from './config.ts';
import { countVerdicts, renderHtml, type Screen, verdictOfScreen } from './html-report.ts';
import { serveMcp } from './mcp.ts';
import { renderReport } from './report.ts';
import { NO_TOKEN, pull, readToken, writeSpecs } from './snapshot.ts';

const USAGE = `사용법:
  pxlint pull "<피그마 링크>"          시안을 ${DIR}/에 JSON으로 저장 (.env나 환경 변수에 FIGMA_TOKEN 필요)
  pxlint spec                         저장된 시안으로 수치 명세 생성
  pxlint check <화면 주소> <시안.json>  화면을 재서 시안과 비교, 다르면 실패
    --viewport 1920x1080             브라우저 크기 (기본값: 시안 크기)
    --map <매핑.json>                 레이어 ID와 셀렉터를 짝지은 파일
    --font "시안 글꼴=화면 글꼴"         일부러 바꿔 쓰는 글꼴 (여러 번 쓸 수 있음)
    --hover <레이어 ID>               마우스를 올린 모습으로 비교
    --focus <레이어 ID>               키보드로 선택한 모습으로 비교
  pxlint check                       ${CONFIG_PATH}에 적은 화면을 모두 비교
    --report <파일.html>              결과를 HTML로도 저장 (두 방식 모두 가능)
  pxlint mcp                         AI가 쓰는 MCP 서버 실행 (stdio)`;

process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
  // 직접 던진 오류는 이유만 보여주고, TypeError 같은 프로그램 오류는 고칠 수 있게 위치까지 남긴다.
  if (error.code?.startsWith('ERR_PARSE_ARGS')) console.error(`${error.message}\n\n${USAGE}`);
  else console.error(error.constructor === Error ? error.message : error);
  process.exit(1);
});

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    viewport: { type: 'string' },
    map: { type: 'string' },
    font: { type: 'string', multiple: true },
    hover: { type: 'string' },
    focus: { type: 'string' },
    report: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target, snapshotPath] = positionals;

if (values.help) {
  console.log(USAGE);
} else if (command === 'pull' && target) {
  const token = await readToken();
  if (token) console.log(await pull(target, token, DIR));
  else fail(NO_TOKEN);
} else if (command === 'spec') {
  const paths = existsSync(DIR) ? await writeSpecs(DIR) : [];
  if (paths.length > 0) console.log(paths.join('\n'));
  else fail(`${DIR}/에 저장된 시안이 없습니다. 먼저 pull을 실행하세요`);
} else if (command === 'check' && target && snapshotPath) {
  const screen = {
    url: target,
    snapshot: snapshotPath,
    map: values.map,
    viewport: parseViewport(values.viewport),
    fonts: parseFonts(values.font),
    hover: values.hover,
    focus: values.focus,
  };
  const result = await checkFiles(screen);
  console.log(renderReport(result));
  await saveReport([{ url: target, details: detailsOf(screen), outcome: result }]);
  if (result.counts.fail > 0) process.exitCode = 1;
} else if (command === 'check' && !target && Object.keys(values).every((name) => name === 'report')) {
  if (existsSync(CONFIG_PATH)) await checkAll();
  else fail(`${CONFIG_PATH}이 없습니다. 검사할 화면을 적거나 주소와 시안을 직접 넣어 주세요\n\n${USAGE}`);
} else if (command === 'mcp') {
  serveMcp();
} else {
  fail(USAGE);
}

async function checkAll() {
  const screens: Screen[] = [];
  for (const input of await loadConfig(CONFIG_PATH)) {
    const { url } = input;
    const details = detailsOf(input);
    console.log(`■ ${url} (${details})`);
    try {
      const outcome = await checkFiles(input);
      console.log(renderReport(outcome));
      screens.push({ url, details, outcome });
    } catch (error) {
      // 한 화면을 열지 못해도 나머지 화면의 결과는 보여준다.
      const outcome = stripVTControlCharacters(error instanceof Error ? error.message : String(error)).trim();
      console.log(`실패: 검사하지 못함. ${outcome}`);
      screens.push({ url, details, outcome });
    }
    console.log('');
  }
  await saveReport(screens);
  console.log(`전체 화면 ${screens.length}개: ${countVerdicts(screens)}`);
  if (screens.some((screen) => verdictOfScreen(screen) === 'fail')) process.exitCode = 1;
}

function detailsOf({ snapshot, viewport, hover, focus }: CheckInput): string {
  const size = viewport && `${viewport.width}x${viewport.height}`;
  return [snapshot, size, hover && `hover ${hover}`, focus && `focus ${focus}`].filter(Boolean).join(', ');
}

async function saveReport(screens: Screen[]) {
  if (!values.report) return;
  await mkdir(dirname(values.report), { recursive: true });
  await writeFile(values.report, renderHtml(screens));
  console.log(`리포트: ${values.report}`);
}

function parseViewport(value: string | undefined): { width: number; height: number } | undefined {
  if (value === undefined) return undefined;
  const [, width, height] = /^(\d+)x(\d+)$/.exec(value) ?? [];
  if (!width || !height) throw new Error(`--viewport는 1920x1080처럼 적어 주세요: ${value}`);
  return { width: Number(width), height: Number(height) };
}

function parseFonts(values: string[] = []): Record<string, string> {
  return Object.fromEntries(
    values.map((value) => {
      const [, from, to] = /^\s*([^=]*[^=\s])\s*=\s*([^=]*[^=\s])\s*$/.exec(value) ?? [];
      if (!from || !to) throw new Error(`--font는 "Noto Sans KR=Pretendard"처럼 적어 주세요: ${value}`);
      return [from, to];
    }),
  );
}

function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}
