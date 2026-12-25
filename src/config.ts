import { readFile } from 'node:fs/promises';

import { z } from 'zod';

export const CONFIG_PATH = 'pxlint.config.json';
/** 받은 시안을 저장하는 폴더 */
export const DIR = 'pxlint';

export const snapshotInput = z
  .string()
  .describe('저장된 시안 JSON의 경로. 예: pxlint/<파일>.json. 없으면 design_script와 save_design으로 저장한다');

/** 설정 파일의 항목 하나이자 MCP check 도구의 입력 */
export const checkInput = z.strictObject({
  url: z.url().describe('화면 주소. 예: http://localhost:3000'),
  snapshot: snapshotInput,
  viewport: z
    .strictObject({ width: z.int().positive(), height: z.int().positive() })
    .optional()
    .describe('브라우저 크기. 기본값은 시안 크기이고, 시안이 화면의 일부면 전체 화면 크기를 넣는다'),
  map: z.string().optional().describe('레이어 ID와 셀렉터를 짝지은 JSON 파일의 경로'),
  fonts: z
    .record(z.string(), z.string())
    .optional()
    .describe('사용자가 일부러 바꿔 쓰는 글꼴. 예: {"Noto Sans KR": "Pretendard"}'),
  hover: z.string().optional().describe('마우스를 올린 모습으로 볼 레이어 ID. 시안에 hover 모습이 그려져 있을 때 쓴다'),
  focus: z.string().optional().describe('키보드로 선택한 모습으로 볼 레이어 ID. 시안에 focus 모습이 그려져 있을 때 쓴다'),
});
export type CheckInput = z.infer<typeof checkInput>;

export async function loadConfig(path: string): Promise<CheckInput[]> {
  const parsed = z.array(checkInput).min(1).safeParse(JSON.parse(await readFile(path, 'utf8')));
  if (!parsed.success) throw new Error(`${path}의 형식이 맞지 않습니다\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
