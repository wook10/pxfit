# pxlint

피그마 시안의 값과 브라우저에 실제로 그려진 값을 요소별로 비교하고, 다르면 실패하는 명령줄 도구입니다.

## 설치

Node.js 22.18 이상이 필요합니다. 화면을 만드는 프로젝트에 설치합니다.

```sh
npm install --save-dev @wook10-dev/pxlint
npx playwright install chromium
```

아래 예시의 `pxlint`는 `npx pxlint`로 실행합니다.

## 사용법

### 1. 시안 저장

피그마에서 `file_content:read` 권한이 있는 토큰을 만들어, 명령을 실행할 폴더의 `.env`에 한 번 적어 둡니다. 토큰이 레포에 올라가지 않게 `.env`를 `.gitignore`에 꼭 넣으세요.

```
FIGMA_TOKEN=<토큰>
```

`FIGMA_TOKEN` 환경 변수가 있으면 그것을 먼저 씁니다. 이제 비교할 프레임의 링크로 실행합니다.

```sh
pxlint pull "<피그마 링크>"
```

실행한 폴더의 `pxlint/`에 시안이 JSON으로 저장됩니다. 아이콘, 이미지, 그라데이션이 있으면 시안 전체를 그린 PNG도 함께 저장합니다. 공개 레포라면 이 폴더를 `.gitignore`에 넣으세요.

### 2. 수치 명세 만들기

```sh
pxlint spec
```

저장된 시안마다 크기, 간격, 글자, 색과 레이어 ID를 적은 마크다운 파일이 생깁니다.

### 3. 화면 요소와 레이어 연결

글자, 크기, 자리가 맞는 요소는 `check`가 스스로 찾아 연결하므로 대부분은 할 일이 없습니다. 자동으로 연결한 레이어가 틀리면 결과에 `[자동 연결: 셀렉터]`가 붙습니다.

화면의 글자가 시안과 다르거나 같은 글자가 여러 번 나와 하나로 정할 수 없으면 `연결 안 됨`으로 남깁니다. 이런 레이어나 자동으로 잘못 연결된 레이어는 명세에 나온 레이어 ID를 요소에 넣어 직접 연결합니다. 직접 연결한 것이 항상 우선합니다. 한 요소가 상자와 글자를 겸하면 ID를 띄어쓰기로 함께 적습니다.

```html
<aside data-figma-id="1:2">
  <button data-figma-id="1:3 1:4">저장</button>
</aside>
```

ID를 넣을 수 없거나 같은 요소가 반복되면 매핑 파일을 씁니다. 셀렉터는 Playwright 문법이고, `skip`에는 비교하지 않을 값과 이유를 적고, 이유만 적으면 그 레이어를 안쪽까지 통째로 뺍니다. 매핑 파일은 `pxlint/` 밖에 두세요.

```json
{
  "1:2": "aside:visible",
  "1:5": ".item >> nth=0",
  "1:6": { "selector": ".item >> nth=1", "skip": { "box.height": "실제 내용이 더 김" } },
  "1:7": { "skip": "아직 만들지 않음" }
}
```

### 4. 비교

```sh
pxlint check http://localhost:3000 pxlint/<시안>.json --viewport 1920x1080 --map map.json
```

`--viewport`의 기본값은 시안 크기이고, `--map`은 매핑 파일을 쓸 때만 넣습니다. 다른 값이 하나라도 있으면 종료 코드 1로 끝납니다.

시안과 다른 글꼴을 일부러 쓴다면 `--font`로 알려줍니다. 여러 번 쓸 수 있습니다.

```sh
pxlint check http://localhost:3000 pxlint/<시안>.json --font "Noto Sans KR=Pretendard"
```

화면이 지정한 글꼴로 그려졌는지 확인하고, 글꼴에 따라 달라지는 글자 폭은 비교하지 않습니다.

### 5. PC와 모바일을 한 번에 비교

시안마다 저장하고, 프로젝트 폴더에 `pxlint.config.json`을 만듭니다. `snapshot`은 저장된 시안이고 `viewport`, `map`, `fonts`는 필요할 때만 적습니다. 파일 경로는 명령을 실행하는 폴더가 기준입니다.

```json
[
  { "url": "http://localhost:3000", "snapshot": "pxlint/<PC 시안>.json", "viewport": { "width": 1920, "height": 1080 } },
  { "url": "http://localhost:3000", "snapshot": "pxlint/<모바일 시안>.json", "fonts": { "Noto Sans KR": "Pretendard" } }
]
```

```sh
pxlint check
```

같은 요소를 두 시안에서 함께 쓰면 ID를 띄어쓰기로 적습니다. 화면이 하나라도 실패하면 종료 코드 1로 끝납니다.

```html
<header data-figma-id="1:2 5:6">
```

### 6. hover와 focus 비교

hover나 focus 모습을 그린 시안을 따로 `pull`로 저장하고, 그 모습으로 볼 요소의 레이어 ID를 적습니다. ID는 그 시안에 있는 것이어야 합니다.

```sh
pxlint check http://localhost:3000 pxlint/<hover 시안>.json --hover 1:3
pxlint check http://localhost:3000 pxlint/<focus 시안>.json --focus 1:3
```

설정 파일에는 `"hover": "1:3"`처럼 적습니다. 실제로 마우스를 올리지 않고 CSS의 `:hover`, `:focus`, `:focus-visible` 모습을 고정해서 재며, 조상 요소의 `:hover`와 `:focus-within`도 함께 적용합니다.

포커스 링처럼 `outline`으로 그린 선은 테두리로 비교합니다. 테두리와 `outline`을 함께 쓰면 `outline`은 미검사로 남깁니다.

### 7. 아이콘 비교

아이콘은 `pull`로 저장한 시안 그림과 픽셀 단위로 비교하고, 1%보다 많이 다르면 `pixels` 실패로 알려줍니다. 따로 켤 필요는 없습니다.

- 안쪽 도형까지 연결하지 않아도 됩니다. 도형을 담은 요소만 연결하면 그 자리에서 비교합니다. 단, 글자가 함께 든 요소는 비교하지 않으니 아이콘만 담은 요소를 연결하세요.
- 글자는 피그마와 브라우저가 다르게 그리므로 글자가 있는 자리는 뺍니다.
- 그림이 없는 시안은 미검사로 나옵니다. `pull`을 다시 실행하면 그림이 저장됩니다.
- 이미지와 그라데이션은 비교하지 않고 결과에 `참고`로 남깁니다. 위치와 크기, 모서리는 비교합니다.

### 8. HTML 리포트

`--report`를 붙이면 결과를 HTML 파일 하나로도 저장합니다. 시안과 화면 그림 위에 틀린 곳을 번호로 표시하고, 틀린 아이콘과 그림은 확대해서 나란히 보여줍니다.

```sh
pxlint check --report pxlint/report.html
```

리포트에는 시안과 화면 그림이 들어 있으니, 공개 레포에 올라가지 않는 곳에 저장하세요.

### 9. CI에서 자동 실행

PR을 올릴 때마다 화면을 만드는 프로젝트의 GitHub Actions에서 비교할 수 있습니다. 비공개 레포라면 `pxlint/` 폴더를 함께 커밋하고 아래에서 시안을 가져오는 단계와 `if`를 빼면 됩니다.

공개 레포라면 시안만 담은 비공개 레포를 따로 둡니다. 피그마에서 매번 받으면 호출 제한에 걸리기 쉽습니다.

1. 비공개 레포를 만들고, `pxlint/` 폴더의 시안 파일(`.json`, `.png`)을 그 레포의 맨 위에 올립니다. 프로젝트에서는 `pxlint/`를 `.gitignore`에 넣어 둡니다.
2. `ssh-keygen -t ed25519 -f pxlint-key -N ""`로 키를 만듭니다. `pxlint-key.pub`은 비공개 레포의 Deploy keys에 쓰기 권한 없이 등록합니다.
3. `pxlint-key`의 내용은 프로젝트 레포의 Actions 시크릿 `PXLINT_DESIGN_KEY`에 넣고, 두 파일을 지웁니다.
4. 프로젝트에 `pxlint.config.json`과 `.github/workflows/pxlint.yml`을 추가합니다.

```yaml
name: pxlint

on: pull_request

permissions:
  contents: read

jobs:
  check:
    # 포크에서 올린 PR에는 시크릿이 전달되지 않는다.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - uses: actions/checkout@v7
        with:
          repository: <계정>/<시안 레포>
          ssh-key: ${{ secrets.PXLINT_DESIGN_KEY }}
          path: pxlint
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      - run: npm run build
      - name: 화면을 띄우고 비교
        run: |
          npm start &
          curl --silent --fail --output /dev/null --retry 30 --retry-delay 1 --retry-connrefused http://localhost:3000
          npx pxlint check
```

빌드와 실행 명령, 주소는 프로젝트에 맞게 바꿉니다. 피그마가 바뀌면 `pull`로 다시 받아 시안 레포에 올립니다.

공개 레포의 실행 기록은 누구나 볼 수 있고, 틀린 레이어의 이름과 값이 거기에 남습니다. 시안 그림이 든 HTML 리포트는 CI에서 업로드하지 마세요.

## AI와 함께 쓰기

MCP 서버를 연결하면 AI가 시안 수치를 읽고, 화면을 검사해 고칠 값의 목록을 받고, 고친 뒤 다시 검사할 수 있습니다. Claude Code라면 화면을 만드는 프로젝트 폴더에서 한 번 실행합니다.

```sh
claude mcp add pxlint -- node node_modules/@wook10-dev/pxlint/dist/cli.js mcp
```

다른 도구에서는 `node node_modules/@wook10-dev/pxlint/dist/cli.js mcp`를 stdio 방식의 MCP 서버로 등록합니다.

프로젝트 폴더의 `.env`에 [피그마 토큰](#1-시안-저장)을 적어 두면 AI가 시안을 받는 것부터 비교까지 합니다. 토큰은 AI와의 대화에 붙여넣지 마세요. 개발 서버를 켜고 이렇게 요청합니다.

> pxlint로 http://localhost:3000 을 <피그마 링크> 시안과 비교하고, 통과할 때까지 고쳐줘

시안은 처음 한 번 저장하고, 피그마에서 시안이 바뀌면 다시 받아 달라고 하세요.

토큰을 쓰지 않으려면 피그마의 공식 MCP 서버를 같은 AI에 연결하고, 토큰 없이 저장해 달라고 하세요. 이렇게 저장한 시안에서는 행간이 "자동"인 글자의 행간을 알 수 없어 미검사로 남깁니다.

| 도구 | 하는 일 |
| --- | --- |
| `pull` | 토큰으로 시안을 받아 `pxlint/`에 저장함 |
| `design_script` | 토큰 없이 피그마 MCP로 시안을 읽는 코드와 순서를 알려줌 |
| `save_design` | 피그마 MCP로 읽은 시안을 `pxlint/`에 저장함 |
| `spec` | 저장된 시안의 수치와 레이어 ID를 돌려줌 |
| `check` | 화면을 시안과 비교하고 고칠 셀렉터, CSS 속성, 시안 값과 화면 값을 돌려줌 |

## 결과 읽기

| 표시 | 뜻 |
| --- | --- |
| 실패 | 시안과 화면의 값이 다르거나 한쪽에만 있음 |
| 미검사 | 흐림 효과처럼 비교할 수 없는 값. 연결한 글자의 내용이 시안과 달라 연결이 의심될 때도 나옴 |
| 자동 연결 | 직접 연결하지 않아서 화면에서 찾아 비교한 레이어. 셀렉터의 요소가 그 레이어가 맞는지 확인하세요 |
| 연결 안 됨 | 직접 연결하지 않았고 화면에서도 찾지 못한 레이어 |
| 참고 | 이미지, 그라데이션, `skip`, `--font`처럼 이유가 있어 비교하지 않은 값 |

실패가 없어도 미검사나 연결 안 된 레이어가 있으면 `통과`가 아니라 `확인 필요`로 나옵니다. 종료 코드는 0입니다. 직접 보고 괜찮으면 매핑 파일의 `skip`에 이유를 적으세요. 매번 바뀌는 글자는 `"text": "이유"`로 적습니다.

한 줄 글자는 행간이 달라도 글자가 놓인 위치가 같으면 통과하고, 행간은 참고로 남깁니다. 시안에서 겹친 상자를 요소 하나에 연결하면 배경과 테두리를 합쳐서 비교합니다.

칠이 없는 배치용 상자는 눈에 보이지 않으므로, 상자 대신 안에 보이는 레이어들이 놓인 위치로 비교합니다. 크기가 다르면 참고로 남깁니다. 안에 연결된 레이어가 없으면 상자의 위치를 비교하고, 폭과 높이는 피그마에서 고정(Fixed)했을 때만 비교합니다. 한 줄 글자의 칸 폭도 보이지 않으므로 글자가 놓인 위치로 비교합니다. 보이지 않는 모서리도 참고로 남깁니다.

배경이 투명한 요소는 뒤에 비치는 색이 시안과 같으면 통과합니다. CSS로 그린 아이콘은 그림으로 비교하고, 시안에 없는 테두리나 모서리를 따로 실패로 치지 않습니다.

위치·크기·간격은 0.5px, 내용에 맞춰 늘어나는 글자 폭은 2px까지 허용합니다. 피그마가 글자 폭을 정수로 올리므로, 그런 글자 뒤에 놓인 레이어의 가로 위치는 1px까지 허용합니다. 나머지는 반올림 오차만 허용합니다.

## 아직 안 되는 것

- 안쪽 그림자로 그린 선은 테두리와 똑같이 보여도 실패로 나옵니다.
- 자바스크립트로 바꾸는 hover·focus 모습(마우스를 올리면 나타나는 메뉴 등)은 볼 수 없습니다.
- 로그인이 필요한 화면은 열 수 없습니다.
- 그림 비교는 선 굵기가 0.5px쯤 다르거나 색이 아주 조금 다른 것은 놓칠 수 있습니다.

## 개발

```sh
npm install
npm run typecheck
npm test
```
