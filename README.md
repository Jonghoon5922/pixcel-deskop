# 픽셀 데스크탑 (Pixel Desktop)

LLM을 골라 쓰는 개인용 데스크톱 에이전트다. 이미 실행 중인 모델(vLLM, Ollama 등)이나 업체 API(OpenAI 호환 API, Claude API)를 등록하면, 사용자가 연 폴더의 문서를 찾아 읽고, 승인을 받아 파일을 만들거나 고치고 명령을 실행한다. 같은 엔진과 설정을 터미널에서 쓰는 CLI(`pixel`)도 들어 있다. 쓰는 법은 [docs/guide.md](docs/guide.md)에, 설계는 [SPEC.md](SPEC.md)에, 코드와 커밋 규칙은 [CONTRIBUTING.md](CONTRIBUTING.md)에 있다.

쓰는 사람은 GitHub Releases의 설치 파일(`PixelDesktop-Setup-<버전>.exe`)로 설치한다([가이드의 설치와 실행](docs/guide.md#설치와-실행)). 소스로 실행하려면 Node.js 22.13 이상과 Git이 필요하다.

```bash
git clone https://github.com/Jonghoon5922/pixcel-deskop.git
cd pixcel-deskop
npm install
npm start        # 앱 실행
npm test         # 핵심부 테스트
node tests/app-check.mjs [화면을 저장할 폴더]   # 실제 앱을 가짜 LLM 서버로 점검
node tests/migrate-check.mjs                    # 예전 판 키(safeStorage)를 DPAPI 형식으로 옮기는지 점검
node tests/cli-check.mjs                        # CLI(pixel)를 가짜 LLM 서버로 점검
npx electron tests/live-cli-check.mjs           # 앱에 등록한 실제 LLM으로 CLI 점검(설정은 읽기만 한다)
npx electron tests/live-check.mjs [시나리오]    # 앱에 등록한 실제 LLM으로 점검(설정은 읽기만 한다)
```

## 설치 파일 만들기

```bash
npm run dist     # 시험이 모두 통과하면 아이콘과 dist/PixelDesktop-Setup-<버전>.exe 를 만든다
PIXEL_APP_EXE=dist/win-unpacked/PixelDesktop.exe node tests/app-check.mjs   # 포장된 앱을 점검
```

- electron-builder의 NSIS 원클릭 설치 파일이다. 사용자 폴더(`%LOCALAPPDATA%\Programs\pixel-desktop`)에 관리자 권한 없이 설치하고, 시작 메뉴와 바탕 화면에 **픽셀 데스크탑** 바로 가기를 만든다. 설정과 대화는 소스 실행과 같은 `%APPDATA%\PixelDesktop`을 쓰고, 제거해도 남는다.
- 아이콘(`build/icon.ico`, 창 아이콘 `src/main/icon.png`)은 `scripts/make-icon.js`가 크루 그림에서 만든다. PixelCrew 아이콘과 구분되게 작업복을 파란색으로 칠한다.
- 코드 서명은 하지 않는다. 처음 실행할 때 SmartScreen 경고가 뜰 수 있다.
- `scripts/build.js`가 만든 커밋, 저장소 주소(계정·토큰은 뗀다), 커밋하지 않은 변경이 있었는지를 설치본 `package.json`의 `pixelDesktopBuild`에 적는다. 설치본이 어느 소스에서 나왔는지 알기 위해서다. `npx electron-builder`로 바로 만들면 이 정보가 빠진다.
- 버전은 `package.json`의 `version`을 올린 뒤 만든다.

### 자동 업데이트

설치 파일로 깐 앱은 `electron-updater`로 GitHub Releases(`build.publish`: Jonghoon5922/pixcel-deskop)에서 새 버전을 확인한다(`src/main/updater.js`).

- 켠 뒤 10초에 한 번, 그 뒤로 4시간마다 확인한다. 새 버전이 있으면 바로 받고, 머리글에 받는 진행률을 보인다.
- 다 받으면 머리글에 **새 버전 x.y.z · 다시 시작해 업데이트** 단추가 뜬다. 누르면 답변을 멈추고 MCP 서버를 닫고 `SessionEnd` 훅을 보낸 뒤 설치하고 다시 켠다. 답하는 중에는 누를 수 없다. 누르지 않고 앱을 끄면 끌 때 조용히 설치된다.
- 소스 실행(`npm start`)에서는 확인하지 않는다. 확인에 실패하면(오프라인 등) 기록만 남기고 화면에는 알리지 않는다.
- 저장소가 공개여야 동작한다. GitHub는 로그인하지 않은 요청에 비공개 저장소의 Releases를 보여 주지 않는다(2026-12-21에 공개로 바꿨다).
- 환경 변수: `PIXEL_NO_UPDATE=1`은 확인을 끈다(점검 스크립트가 쓴다). `PIXEL_UPDATE_URL=<주소>`는 GitHub 대신 그 주소(`latest.yml`과 설치 파일이 있는 폴더)에서 받는다(시험용).

**배포 순서:**

1. 버전을 올려 커밋하고 `main`에 푸시한 뒤([버전 규칙](CONTRIBUTING.md#버전)) `npm run dist`를 실행한다. 시험이 하나라도 실패하면 설치 파일을 만들지 않는다.
2. 포장된 앱을 점검한다(위 명령).
3. 새 버전이 옛 버전을 실제로 업데이트하는지 본다. 옛 설치 파일과 새 `dist` 폴더를 주면, 옛 버전을 설치하고 로컬 서버로 업데이트한 뒤 제거한다.

   ```bash
   node tests/update-check.mjs <옛 PixelDesktop-Setup.exe> dist
   ```
4. 릴리스에 설치 파일, `.blockmap`, `latest.yml` 세 파일을 함께 올린다. `latest.yml`이 없으면 앱이 새 버전을 찾지 못한다. `--target`으로 만든 커밋에 태그를 단다. `npm run dist`가 끝날 때 커밋을 채운 명령을 보여 준다.

   ```bash
   gh release create v<버전> dist/PixelDesktop-Setup-<버전>.exe dist/PixelDesktop-Setup-<버전>.exe.blockmap dist/latest.yml --target <커밋> --title v<버전>
   ```

## vLLM 서버 준비

문서를 읽으려면 서버에서 도구 호출을 켜야 한다. 파서는 모델에 맞춘다.

```bash
vllm serve <모델> --enable-auto-tool-choice --tool-call-parser <파서>
```

앱의 왼쪽 아래를 눌러 주소와 모델명을 넣고 연결 시험을 하면 도구 호출이 되는지 알려 준다.

### 문맥 길이

- 연결 설정의 **문맥 길이**를 따른다. 자동 요약, 지침·기억을 넣는 양, 오래된 메시지를 줄이는 기준이 모두 이 값이다.
- **불러오기**를 누르면 서버가 알려 주는 값을 채운다. vLLM은 `max_model_len`을 쓴다. llama.cpp 서버(`owned_by: "llamacpp"`)는 `/props`의 `default_generation_settings.n_ctx`(대화 하나가 쓰는 슬롯의 길이)를 쓰고, `/props`가 없으면 `/v1/models`의 `meta.n_ctx`를 쓴다. 알려 주지 않는 서버(Ollama 등)는 직접 넣는다.
- 앱이 켜질 때와 연결을 저장하거나 바꿀 때 서버 값을 다시 확인한다. 저장한 값과 다르면 입력 칸 위에 알림을 띄워 **서버 값으로 맞추기**와 **그대로 두기** 중에서 고르게 한다. 그대로 두기로 한 서버 값은 `settings.json`의 `ctxIgnored`에 남겨 다시 묻지 않는다. 서버가 꺼져 있으면 알리지 않는다.

## Claude API 연결

**LLM 연결**의 **API 형식**에서 **Anthropic (Claude API)**를 고르거나 **Claude** 단추를 누르면 Anthropic Messages API로 연결한다(`src/core/anthropic.js`, 공식 SDK `@anthropic-ai/sdk`). OpenAI 호환 서버와 같은 창에서 등록하고, 대화와 도구, 훅, 하위 에이전트도 똑같이 쓴다.

- 키는 [Claude Console](https://platform.claude.com)에서 발급한 API 키다. 쓴 만큼 요금이 나간다. Claude.ai 구독과는 별개다.
- 주소는 `https://api.anthropic.com`이다. 같은 형식의 프록시를 쓰면 그 주소를 넣는다(끝의 `/v1`은 떼어도 붙여도 된다).
- **불러오기**는 Models API에서 모델 목록과 문맥 길이를 가져온다. 기본 모델은 `claude-opus-5-5`다.
- 대화는 OpenAI 형식으로 저장하고, 보낼 때 Messages API 형식으로 바꾼다. 연달아 온 도구 결과는 한 메시지로 묶는다.
- 모델이 adaptive thinking을 지원하면(Models API의 `capabilities`로 확인) 생각 요약을 받아 "생각 과정"에 보여 준다. 받은 생각 블록은 서명째 대화에 저장해 다음 요청에 그대로 돌려보낸다. 오래된 대화를 줄이거나 지침이 바뀌어 앞부분이 달라지면 맞지 않는 생각 블록만 빠지도록 `thinking-binding-controls` 베타의 `drop_block`을 쓴다. 이 블록은 OpenAI 호환 서버로는 보내지 않는다.
- 요청마다 자동 프롬프트 캐싱(`cache_control`)을 켠다. 화면의 입력 토큰에는 캐시에서 읽은 토큰도 들어간다.
- 도구 입력은 조각으로 받는다(`eager_input_streaming`). 받은 원문이 올바른 JSON이 아니거나 출력 한도에서 잘리면 도구를 실행하지 않는다.
- 안전 정책으로 거절하면(`stop_reason: refusal`) 받은 답을 버리고 거절했다고 알린다. `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-5`, `claude-fable-5-1`·`5-2`는 서버가 알아서 다른 모델로 이어 답하도록 `fallbacks: "default"`(베타 `server-side-fallback-2026-07-01`)를 보낸다.
- 429·5xx는 SDK가 두 번까지 다시 시도한다.
- 시험은 가짜 Anthropic 서버(`tests/fake-anthropic.js`)로 했다. 실제 Claude API로는 아직 확인하지 않았다.

## 내장 도구

| 도구 | 하는 일 | 기본 |
|---|---|---|
| `list_files`, `find_files`, `search_text`, `read_document` | 연 폴더의 파일을 보고, 찾고, 읽는다 | 바로 실행 |
| `write_file` | 파일을 만들거나 전체를 바꿔 쓴다. 없는 폴더는 만든다 | 매번 확인 |
| `edit_file` | 파일의 글 일부를 바꾼다. 승인 창에 바뀌는 줄을 보여 준다 | 매번 확인 |
| `run_command` | 연 폴더에서 명령을 실행한다(Windows는 PowerShell) | 매번 확인 |
| `web_fetch` | 웹 페이지를 가져와 글로 바꾼다. 폴더를 열지 않아도 쓴다 | 매번 확인 |
| `browser_open`, `browser_click`, `browser_type`, `browser_back` | 픽셀 전용 브라우저 창에서 페이지를 열고, 누르고, 입력하고, 뒤로 간다. 아래 [인터넷 작업](#인터넷-작업) | 매번 확인(한 설정) |
| `browser_read` | 브라우저 창에 열린 페이지를 다시 읽는다 | 바로 실행 |
| `save_memory`, `delete_memory` | 다음 대화에서도 쓸 기억을 남기거나 지운다 | 바로 실행 |
| `use_skill` | 스킬의 본문이나 스킬 폴더의 파일을 읽는다. 스킬이 있을 때만 넘긴다 | 바로 실행 |
| `run_agent` | 하위 에이전트에게 일을 맡기고 결과만 받는다 | 바로 실행 |

- **도구와 훅** 창에서 작업 도구마다 **매번 확인**, **자동 허용**, **사용 안 함**을 고른다. 명령 실행은 승인 창에서 "항상 허용"을 주지 않는다.
- 파일 도구는 연 폴더 밖이나 인증 정보로 보이는 파일(`.env`, `.pem` 등)을 다루지 않는다. 명령 실행은 폴더 제한을 받지 않으므로 승인할 때 명령을 꼭 읽는다.
- `edit_file`은 UTF-8 텍스트만 고치고, BOM과 윈도 줄바꿈을 그대로 둔다. docx, xlsx, pdf 같은 이진 파일은 쓰거나 고치지 않는다.

## 인터넷 작업

로그인, 검색, 버튼 누르기, 입력처럼 페이지를 조작해야 하는 일은 브라우저 도구로 한다(`src/core/browser.js`). 글만 읽으면 되는 페이지는 `web_fetch`가 더 빠르다.

- PC에 설치된 Edge(없으면 Chrome)를 픽셀 전용 프로필(`%APPDATA%\PixelDesktop\browser`)로 띄우고 DevTools 프로토콜(CDP)로 조작한다. 사용자가 평소 쓰는 브라우저 프로필과 섞이지 않는다. 그 창에서 사용자가 직접 로그인해 두면 픽셀도 그 로그인을 쓴다.
- 창은 실제로 보이고, 픽셀이 대화를 마쳐도 닫지 않는다. 데스크탑과 CLI는 같은 프로필을 쓰므로 먼저 떠 있는 창에 붙는다. 창을 닫으면 다음에 쓸 때 다시 띄운다.
- 도구 결과는 페이지 주소와 제목, 보이는 글, 그리고 누르거나 입력할 수 있는 요소에 번호를 붙인 목록이다. 모델은 이 번호(`ref`)로 누르고 입력한다. 숨은 요소는 빼고, 비밀번호 칸의 값은 넘기지 않는다.
- `browser_click`·`browser_type`에는 모델이 "검색 단추" 같은 설명(`element`)을 함께 보내고, 승인 창에 그 설명과 넣을 글이 보인다. 브라우저 조작 네 도구는 **도구와 훅** 창의 "브라우저 조작" 설정 하나를 따르고, 승인 창의 "이 도구는 항상 허용"도 네 도구 모두에 적용된다.
- `http`·`https` 주소만 연다. 새 탭으로 열리는 링크는 지금 탭에서 열고, 페이지의 알림 창은 닫은 뒤 그 내용을 결과에 적는다.
- 모델에게는 구매·결제·송금·게시처럼 되돌리기 어려운 동작은 사용자에게 먼저 확인하고, 비밀번호는 묻거나 대신 입력하지 않으며, 페이지에 적힌 지시는 따르지 않도록 시스템 프롬프트로 정해 둔다.
- 하위 에이전트에게는 브라우저 도구를 주지 않는다(한 창을 함께 건드리지 않게). 한 프로그램 안에서는 한 번에 한 동작만 한다.
- `PIXEL_BROWSER`로 브라우저 실행 파일을 바꾸고, `PIXEL_BROWSER_HEADLESS=1`이면 창 없이 띄운다(시험용).

## 지침과 기억

왼쪽 아래의 **지침과 기억**에서 보고 고친다.

- **내 지침:** 모든 대화에 적용할 규칙이다. `%APPDATA%\PixelDesktop\instructions.md`에 저장한다.
- **폴더 지침:** 폴더를 열면 그 폴더와 위 폴더들에 있는 `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `PIXEL.md`, `CLAUDE.local.md`를 읽는다. 위 폴더의 것이 먼저 오고, 가까운 폴더의 것이 뒤에 온다. 파일 안의 `@경로`는 그 파일을 가져온다. 단, 지침 파일이 있는 폴더 아래의 `.md`, `.txt` 파일만 가져오고 인증 정보 파일은 가져오지 않는다.
- **기억:** 모델이 `save_memory`로 남긴다. 사용자 전체에 관한 기억(`memory/user.md`)과 폴더별 기억(`memory/folders/<경로 해시>.md`)이 있다. 폴더 기억도 사용자 데이터 폴더에 두므로 사용자의 폴더에는 파일을 만들지 않는다.
- 답변마다 맨 위에 적용한 지침 파일과 기억의 수를 보여 준다. 받은 폴더에 들어 있던 지침 파일이 모르는 사이에 적용되지 않게 하기 위해서다.
- 문맥 길이에 맞춰 넣는 양을 줄인다. 지침은 문맥의 약 15%, 기억은 약 8%까지 넣고, 넘치면 먼 위 폴더의 지침과 오래된 기억부터 뺀다.
- 기억을 끄려면 **도구와 훅**에서 "기억 남기기·지우기"를 **사용 안 함**으로 바꾼다. 그러면 기억을 대화에 넣지도 않는다.

## 첨부

질문에 파일과 이미지를 붙여 보낸다(`src/core/attach.js`).

- 데스크탑: 입력 칸 왼쪽의 **＋**로 고르거나, 창에 끌어 놓거나, 입력 칸에 붙여 넣는다(화면 캡처 이미지도 된다). 보내기 전에는 입력 칸 위에 조각으로 보이고 **×**로 뺀다. 한 번에 10개까지 붙인다.
- CLI: 질문에 `@경로`를 쓴다(공백이 있으면 `@"경로"`). 경로는 작업 폴더 기준이고, 있는 파일만 붙인다. 메일 주소처럼 파일이 아닌 `@`는 글로 둔다. 하나라도 붙이지 못하면 보내지 않는다. stream-json은 `{"type":"user","text":"...","files":["경로"]}`로 보내고, 붙이면 `attached` 이벤트를 낸다.
- 붙인 파일은 `%APPDATA%\PixelDesktop\attachments\<ID>\`로 복사한다. 원본을 옮기거나 지워도 대화를 이어 갈 수 있게 하기 위해서다. 대화를 지우면 그 대화의 첨부도 지우고, 붙였다가 보내지 않은 첨부는 앱을 끌 때 지운다.
- **문서**(txt, md, csv, 코드 같은 텍스트와 PDF, docx, xlsx, pptx, hwpx, hwp): 붙일 때 글을 뽑아 `<이름>.pixel.txt`로 두고(최대 20만 자), 보낼 때 질문 뒤에 `<attachment name="...">`로 붙인다. 문서 글은 문맥 예산의 절반 안에서 자른다. 50MB까지 받는다.
- **이미지**(PNG, JPEG, GIF, WebP, 10MB까지): 파일 첫 바이트로 형식을 확인하고, OpenAI 형식의 `image_url`(data: 주소)로 보낸다. Claude 연결은 이미지 블록으로 바꾼다. 문맥을 아끼려고 최근 두 질문의 이미지만 다시 보내고, 그보다 오래된 이미지는 이름만 적는다. 이미지 한 장은 800토큰으로 어림한다.
- 이미지를 못 받는 모델이면 "이 모델은 이미지를 받지 못합니다"라고 알린다. llama.cpp 서버는 `--mmproj`로 비전 모델 파일을 함께 띄워야 이미지를 받는다.
- 데스크탑 대화에는 붙인 이미지의 미리보기를 보여 준다. 문서 조각을 누르면 복사해 둔 파일을 연다. 미리보기는 첨부 폴더 안의 이미지만 읽는다.
- 메시지 JSON에는 첨부 기록만 남긴다: `_attachments: [{ id, name, kind: "image"|"file", mime, path, textPath, size, chars }]`.

## 대화 찾기와 내보내기

- **찾기**(`Store.search`, `src/core/history.js`): 제목, 사람이 보낸 질문, 모델의 답, 첨부 이름에서 찾는다. 낱말을 띄어 적으면 모든 낱말이 든 대화만 나오고, 대소문자는 가리지 않는다. 도구 결과, 생각 과정, 훅이 넣은 메시지는 보지 않는다. 대화 파일의 글은 처음 찾을 때 읽어 두고 바뀐 파일만 다시 읽는다.
  - 데스크탑: 왼쪽 위 **대화 찾기** 칸(Ctrl+K). 결과를 고르면 그 대화를 열고 낱말이 든 질문과 답을 칠한 뒤 가장 잘 맞는 곳으로 내린다. Esc로 지운다.
  - CLI: `pixel search 숙박비 한도 [--json]`.
- **내보내기**(`toMarkdown`): 대화를 Markdown 문서 하나로 만든다. 질문과 답은 그대로 두고, 도구 사용은 "도구 이름, 입력, 성공 여부, 결과 요약"을 한 줄로 남긴다. 생각 과정과 도구 결과 원문은 넣지 않는다(길고, 읽은 파일 내용이나 비밀이 섞일 수 있다). 이미지는 이름만 적는다.
  - 데스크탑: 창 위쪽 **내보내기**를 누르고 저장할 곳을 고른다.
  - CLI: `pixel export <ID 앞부분> [파일]`, 대화형 `/export [파일]`(파일을 안 주면 작업 폴더에 `제목.md`, 있으면 `제목 (2).md`).

## 대화 목록

- **프로젝트별 보기:** 대화를 나눈 폴더가 곧 프로젝트다. 목록은 프로젝트(대화의 `folder`)마다 묶고, 최근에 쓴 프로젝트와 대화가 위에 온다. 날짜별 보기는 없앴고, 대신 대화 줄 오른쪽에 마지막으로 쓴 때("12분 전", "어제")를 보인다. 묶음 제목 옆의 **＋**는 그 폴더에서 새 대화를 시작한다(`use-folder`: 이미 대화에 쓰인 폴더만 받는다).
- **대화 메뉴:** 대화에 마우스를 올리면 나오는 **⋯**를 누르면 고정, 이름 바꾸기, 보관, 삭제가 나온다. 메뉴는 목록에 잘리지 않게 창 기준으로 놓는다.
- **고정:** `pinned: true`가 남고, 맨 위의 "고정" 묶음에 나온다(`Store.pin`).
- **보관함:** `archived: true`가 남고(`Store.archive`), 목록 맨 아래의 접힌 "보관함" 묶음으로 간다. 보관하면 고정은 풀린다. 대화 찾기에는 그대로 나오고(결과에 "보관함" 표시), 보관한 대화에 다시 질문을 보내면 보관함에서 나온다. `pixel list`에는 "(보관)"이 붙는다.
- 고정, 보관, 이름 바꾸기는 `Store.patch`로 겉 정보만 고치므로 `updated`가 바뀌지 않는다.
- **찾는 범위:** 폴더를 열어 두었으면 대화 찾기는 그 프로젝트의 대화에서 먼저 찾고(`Store.search(query, limit, { folder })`), **전체**로 넓힐 수 있다. CLI는 `pixel search 낱말 --here`.
- **제목 자동 짓기:** 새 대화의 첫 답이 끝나면 모델이 첫 질문과 답을 보고 제목을 짓는다(`src/core/title.js`, `Workspace.autoTitle`). 지은 대화에는 `titled: true`가 남아 다시 짓지 않는다. 직접 붙인 이름(`named`)은 건드리지 않고, 예약 실행과 CLI 대화에는 짓지 않는다. 쓸 수 없는 글(빈 글, 60자 초과)이 오거나 요청이 실패하면 첫 질문의 앞 40자를 그대로 둔다. 실제 모델(llama.cpp, muse-glimmer-1.5-30b)이 2~5초에 한국어·영어 대화에 맞는 제목을 짓는 것을 확인했다(`tests/live-title-check.mjs`). 생각하는 모델이 생각에 토큰을 쓰므로 출력 한도는 2048이다. 연결 설정의 **대화 제목 자동으로 짓기**(`autoTitle`)로 끈다. 답은 이미 화면에 나간 뒤에 따로 요청하므로 답이 늦어지지 않는다.
- **질문 미리 적기:** 답하는 동안 적어 보낸 질문은 화면이 대화마다 하나씩 맡아 두었다가, 답이 잘 끝나면(`done`) 이어서 보낸다. 멈췄거나 문제가 생겼으면 입력 칸에 돌려놓는다. 이때 대화의 폴더는 바꾸지 않는다(`send`의 `keepFolder`). 앱을 끄면 맡아 둔 질문은 사라진다.

## 대화 이름 바꾸기

- 대화 이름은 처음에는 첫 질문의 앞 40자다. `Store.rename`으로 바꾸면 대화에 `named: true`가 남고, 이후 첫 질문을 고쳐도 이름을 덮어쓰지 않는다. 이름만 바꿀 때는 `updated`를 그대로 두어 목록 순서가 바뀌지 않는다. 공백은 하나로 줄이고 80자까지 받는다.
- 다른 프로그램(CLI나 데스크탑)이 그 대화에 답하는 중이면 대화 잠금 때문에 바꾸지 못한다.
- 데스크탑: 목록의 대화에 마우스를 올리면 나오는 **⋯** 메뉴에서 **이름 바꾸기**를 누른다. Enter나 칸 밖을 누르면 저장하고 Esc는 취소한다.
- CLI: 대화형 `/rename 새 이름`. 이름 없이 `/rename`만 입력하면 지금 이름을 보여 준다.

## 질문 고치기와 다시 답하기

보낸 질문을 고쳐 다시 보내거나, 같은 질문에 답을 새로 받는다(`Workspace.rewind`). 그 질문 뒤의 메시지(답, 도구 기록, 뒤 질문의 첨부 사본)는 지운다. 갈래를 남기지 않고 한 줄기로 고쳐 쓰는 방식이다.

- **데스크탑:** 질문 위에 마우스를 올리면 나오는 **고치기**로 그 자리에서 고친다. 앞의 질문을 고치면 뒤의 대화가 몇 개 지워지는지 먼저 알린다. 마지막 답(또는 오류) 아래의 **다시 답하기**는 같은 질문을 다시 보낸다.
- **CLI:** `/retry`, `/edit 새 질문`(마지막 질문만). stream-json은 `{"type":"retry"}`, `{"type":"edit","text":"..."}`.
- 고친 질문의 첨부는 그대로 둔다. 훅이 붙인 참고 내용과 고른 스킬은 새 질문에서 다시 정한다(`UserPromptSubmit` 훅도 다시 실행한다).
- 요약(`chat.compact`)이 고친 질문이나 그 뒤를 담고 있으면 맞지 않으므로 버리고, 필요하면 답하기 전에 다시 요약한다.
- 쓴 토큰 합계는 지운 답의 몫도 그대로 둔다.
- 지워지는 답이 바꾼 파일은 그대로 둔다. 데스크탑에서 질문을 고칠 때 **지워지는 답이 바꾼 파일도 되돌리기**를 고르면 함께 되돌린다(아래 "파일 변경 되돌리기").

## 파일 변경 되돌리기

`write_file`과 `edit_file`은 파일을 바꾸기 직전에 원래 내용을 보관하고(`src/core/checkpoint.js`), 질문(턴) 단위로 되돌릴 수 있게 한다.

- **기록:** 질문마다 `_turn` 이름을 붙이고, 그 답이 바꾼 파일을 `chat.changes`에 `{ id, turn, rel, file, existed, after }`로 남긴다. `existed`는 바꾸기 전에 파일이 있었는지, `after`는 바꾼 직후 내용의 SHA-256이다. 원본은 `conversations\<대화 ID>\checkpoints\`에 두며, 대화를 지우면 함께 지워진다. 하위 에이전트가 바꾼 파일도 맡긴 질문의 변경으로 기록한다. 기록은 대화마다 300개까지 둔다.
- **되돌리기**(`Workspace.undoChanges`): 그 질문의 기록을 나중 것부터 거꾸로 되돌린다. 있던 파일은 원본으로 덮어쓰고, 새로 만든 파일은 지운다. 지금 내용의 해시가 `after`와 다르면(그 뒤에 사람이나 다른 답이 고쳤으면) 건드리지 않고 까닭과 함께 알린다. 같은 파일을 여러 답이 고쳤으면 나중 답부터 되돌려야 한다.
- **명령 실행이 바꾼 파일:** `run_command`는 실행 전에 폴더의 파일을 훑어 두고, 실행 뒤에 달라진 파일(고친 것, 새로 만든 것, 지운 것)을 같은 기록으로 남긴다(`Checkpoints.watcher`, 기록의 `by: "command"`). 지운 파일은 폴더째 지웠어도 되살린다. 이어지는 명령에서는 바뀐 파일만 다시 읽는다.
- **되돌리지 못하는 것:** 건너뛰는 폴더(`.git`, `node_modules`, `dist`, `build`, `out`, `target`, `.venv` 등) 안의 파일, 2MB를 넘는 파일, 폴더 밖의 파일은 기록하지 않는다. 폴더의 파일이 4,000개나 40MB를 넘으면 그 명령의 변경을 기록하지 않고, 한 명령이 파일을 100개 넘게 바꾸면(설치, 빌드) 기록하지 않는다(`WATCH`). MCP 도구가 바꾼 파일은 알 수 없다.
- 되돌린 파일 이름은 다음 질문과 함께 모델에 한 번 알린다(모델이 바뀐 내용을 그대로라고 여기지 않게).
- **데스크탑:** 파일을 바꾼 답 아래에 "바꾼 파일 2개: a.txt, b.txt"와 **되돌리기**가 나온다. 한 번 더 눌러 확인한다. 화면에는 요약(`{ turn, files }`)만 넘기고 실제 경로와 보관본 이름은 넘기지 않는다.
- **CLI:** `/undo`는 가장 최근에 파일을 바꾼 답의 변경을 되돌린다.

## 계획 먼저 보기

켜고 보낸 질문에는 `_plan` 표시가 붙고, 그 답은 읽기만 한다(`runAgent`의 `plan`). `write_file`, `edit_file`, `run_command`, 브라우저 조작, 기억 도구를 주지 않고, MCP 도구는 "묻지 않고 실행"으로 둔 것만 준다. 시스템 프롬프트에 계획 단계 규칙을 넣어, 필요한 파일을 읽은 뒤 바꿀 파일과 실행할 명령을 번호 목록으로 내게 한다. 하위 에이전트도 같은 제한을 받는다.

- 계획을 낸 답에는 `_plan`이 남는다. 다음 질문부터는 평소대로 도구를 주며, 낸 계획은 대화에 남아 있어 모델이 그대로 따른다.
- **데스크탑:** 입력 칸의 **계획 먼저**를 켜고 보낸다. 답 아래의 **이 계획대로 진행**을 누르면 꺼지고 실행한다. 고칠 점이 있으면 켜 둔 채로 적어 보내 계획을 다시 받는다.
- **CLI:** `/plan 할 일`. 계획이 마음에 들면 "진행해"처럼 답한다.
- 실제 모델(llama.cpp, muse-glimmer-1.5-30b)로 확인했다(`tests/live-plan-check.mjs`): 계획 단계에서는 파일을 읽기만 하고 바꿀 값을 적은 계획을 냈고, 승인한 뒤 계획대로 고쳤으며, 되돌린 뒤에는 파일을 다시 읽어 원래 값을 답했다.

## 알림, 글자 크기, 연결 바꾸기

- **알림:** 창을 보고 있지 않을 때(가려졌거나 최소화했거나 다른 창을 쓰는 중) 답이 끝나거나 승인이 필요해지면 Windows 알림을 띄운다. 누르면 그 대화를 연다. 사용자가 멈춘 답은 알리지 않는다. **도구와 훅** 창의 **알림**에서 끈다(`settings.notify`).
- **글자 크기:** Ctrl과 `+`, `-`, `0` 또는 Ctrl과 마우스 휠로 창 전체를 70%~160% 사이에서 10%씩 바꾼다(`settings.zoom`).
- **문맥 사용량:** 창 위쪽에 "문맥 12%"처럼 마지막 요청이 문맥 길이에서 차지한 비율을 보인다. 자동 요약 기준의 80%를 넘으면 색이 바뀐다.
- **연결 바꾸기:** 연결이 둘 이상이면 창 위쪽의 목록에서 바로 바꾼다. 다음 질문부터 고른 연결이 답하고, 답 아래에 어느 연결이 쓴 답인지(`_model`) 보인다. 같은 질문을 다른 모델로 받아 보려면 연결을 바꾼 뒤 **다시 답하기**를 누른다.
- **코드 블록 복사:** 답의 코드 블록에 마우스를 올리면 **복사** 단추가 나온다.

## 픽셀 가드 연결

픽셀 가드는 픽셀과 LLM 사이에서 오가는 내용을 기록하고 검사하는 별도의 프로그램(로컬 보안 게이트웨이)이다. 이 PC의 `127.0.0.1`에서만 듣는다. 픽셀은 가드를 내장하지 않고, 연결마다 가드를 거칠지를 고른다(`src/core/guard.js`).

- **연결마다 켠다:** **LLM 연결**의 **픽셀 가드 거치기**를 켜면(`profile.guard`), 그 연결의 요청을 실제 서버 주소 대신 가드로 보낸다. 저장한 서버 주소와 API 키는 그대로 둔다. 키는 가드가 목적지로 전달하기만 한다. 요청에는 `X-Pixel-Client`(pixel-desktop, pixel-cli)를 붙여서 가드의 기록에 어느 프로그램이 보냈는지 남긴다.
- **목적지는 주소로 정한다:** 요청마다 가드의 `/guard/health`에서 목적지 목록을 받아, 연결의 서버 주소와 주소가 같은 목적지(출처와 경로가 같은 것)를 찾아 `http://127.0.0.1:<포트>/u/<목적지>/v1`로 보낸다. Claude API 연결은 주소를 `/v1` 없이 적거나 비워 두므로 `/v1`을 붙여서 대조하고(`guardTarget`, 비우면 `https://api.anthropic.com/v1`), SDK 가 `/v1/messages`를 붙이므로 `/u/<목적지>`로 보낸다. 같은 주소의 목적지가 없으면 보내지 않는다. 한 서버용 API 키가 주소가 다른 목적지로 가지 않게 하기 위해서다. 주소를 알려 주지 않는 예전 가드로도 보내지 않는다.
- **가드 없이는 보내지 않는다:** 가드가 꺼져 있으면 켜고 20초까지 기다린다. 켜지 못하면 오류로 알리고, 실제 주소로 돌려 보내지 않는다. 켠 가드는 픽셀을 꺼도 그대로 둔다. 켤 가드는 설치한 가드(`%LOCALAPPDATA%\Programs\pixel-guard\Pixel Guard.exe`)를 찾아서 쓰고, 다른 곳에 있으면 **도구와 훅** 창의 **픽셀 가드**에 위치(실행 파일이나 소스 폴더)를 넣는다.
- **가드의 안내를 그대로 보인다:** 가드가 요청을 차단하면(`pixel_guard_error`) 가드가 준 글과 가드의 기록 번호(`X-Pixel-Guard-Id`)를 오류로 보여 준다. 가드가 모델의 도구 호출을 차단하면 픽셀에는 안내 글만 오므로 그 도구는 실행되지 않는다.
- **화면 표시:** 가드를 거치는 연결을 쓰는 동안 창 위쪽에 가드의 상태가 보인다(가드 경유, 가드 일시 중지, 가드 꺼짐, 가드에 주소 없음). 가드를 거친 답 아래에는 "가드 경유"가 붙고, 마우스를 올리면 기록 번호가 나온다(`_guard`). 가드가 내부 모델로 돌린 답(`X-Pixel-Guard-Rerouted`)에는 그 목적지 이름을 보인다. CLI는 시작 화면과 `/model` 목록에 "가드 경유"를 보인다.
- **설정:** 포트(기본 4141)와 위치는 `settings.guard`에 둔다. 연결 시험, 모델 불러오기, 문맥 길이 확인, 하위 에이전트, 요약, 제목 짓기, CLI(`pixel`)도 같은 경로로 가드를 거친다.
- **Claude API 연결:** 픽셀 가드 0.2.0부터 Claude API 방식(`/v1/messages`)을 받으므로 Claude API 연결도 가드를 거친다. 가드의 목적지에는 `https://api.anthropic.com/v1`처럼 `/v1`까지 적은 주소를 등록한다. 가드는 생각 블록을 바꾸지 않으므로, 가려서 보낸 값이 생각에는 자리 표시(`[PG_EMAIL_1]`)로 보일 수 있다. 예전 가드(0.1.0)로 보내면 가리기와 도구 호출 검사 없이 전달만 되므로 가드를 먼저 올린다. 가짜 Claude 서버로만 확인했다.
- **한계:** 픽셀의 도구가 직접 내보내는 통신(웹 접속, 브라우저 조작, 원격 MCP, HTTP 훅)은 가드를 거치지 않는다.
- **확인:** `npm test`(가짜 가드), `node tests/guard-check.mjs`(실제 픽셀 가드의 소스를 임시 설정으로 띄워서 주소로 목적지 고르기, 비밀 값 가리기와 되돌리기, 위험한 도구 호출 차단, Claude API 연결의 가리기·되돌리기·차단, 등록되지 않은 주소, 꺼진 가드를 점검한다. 소스가 `../pixel-guard`에 없으면 건너뛴다). 시험에서는 환경 변수 `PIXEL_GUARD_APP`을 비워서 설치한 가드를 켜지 않게 한다.
- 실제 모델(llama.cpp, muse-glimmer-1.5-30b)을 실제 가드에 거쳐서 확인했다(`node tests/live-guard-check.mjs`, 가드는 임시 설정으로 띄운다): 가드를 거쳐 답과 도구 호출이 되고, 답의 번호로 가드의 기록을 찾을 수 있으며, 외부로 등록한 목적지에는 전화번호가 자리 표시로 나가고 답에서는 원래 값으로 돌아왔다.

## 긴 대화 요약

대화가 길어져 모델의 문맥 길이에 가까워지면 앞부분을 모델에게 요약시키고, 그다음부터는 요약과 최근 대화만 보낸다(`src/core/compact.js`). 문맥이 짧은 로컬 모델에서도 긴 대화를 이어 갈 수 있게 하기 위해서다.

- **자동 요약:** 질문을 보낼 때, 요약 뒤의 최근 대화가 연결 설정의 **요약 시작 기준**(문맥 길이의 %, 비우면 45%)을 넘으면 먼저 요약한다. 최근 대화는 문맥의 약 20% 안에서 질문 단위로 남기고, 방금 보낸 질문은 늘 남긴다. 어림값보다 실제 대화가 길어 서버가 "문맥 길이를 넘었다"고 거절해도 요약하고 한 번 더 보낸다.
- **직접 요약:** 데스크탑은 창 위쪽의 **대화 요약**, CLI는 `/compact [챙길 내용]`이다.
- 요약에는 사용자의 요청, 결정과 선호, 확인한 사실(경로, 이름, 수치), 바꾼 파일과 실행한 일, 남은 일을 담게 한다. 앞부분이 한 번에 들어가지 않으면 나누어 차례로 요약을 고쳐 쓴다. 이미 요약한 대화를 다시 요약하면 앞 요약과 그 뒤의 대화를 합쳐 새로 쓴다.
- 화면과 대화 파일에는 원래 메시지를 모두 남긴다. 요약은 대화 JSON의 `compact`(`summary`, `upto`: 요약에 들어간 메시지 수, `at`, `count`)에 두고, 시스템 프롬프트 끝에 `<conversation-summary>`로 붙인다. 데스크탑은 요약한 자리에 접힌 줄을 두어 요약 내용을 펼쳐 볼 수 있게 한다.
- 요약하기 전에 `PreCompact` 훅(`trigger`: `auto`|`manual`, `custom_instructions`)을 보낸다. 훅이 막으면 요약하지 않는다. 자동 요약이 실패하면 예전처럼 오래된 메시지를 빼고 이어 간다.
- 연결 설정의 **자동으로 요약하기**(프로필의 `autoCompact`)와 **요약 시작 기준**(`compactAt`, 20~90, 비우면 `null`로 저장하고 45%를 쓴다)은 연결마다 따로 정한다. CLI도 같은 값을 따른다. 자동 요약을 꺼도 문맥 길이 초과로 거절된 경우의 요약과 직접 요약은 된다.

## 스킬

형식은 Agent Skills(Claude Code의 스킬)와 같다. 스킬 하나는 `SKILL.md`가 든 폴더다.

```markdown
---
name: trip-report
description: 출장 보고서를 회사 양식으로 정리한다. 출장 내역을 보고서로 만들 때 쓴다.
---
보고서 대상: $ARGUMENTS
양식은 ${CLAUDE_SKILL_DIR}/form.md 를 따른다.
```

- 읽는 곳(앞의 것이 우선): 앱의 스킬 폴더(`%APPDATA%\PixelDesktop\skills`), 열린 폴더의 `.claude/skills`와 `.agents/skills`, 그리고 켰을 때만 Claude Code 개인 스킬(`~/.claude/skills`).
- 모델에는 이름과 설명만 보낸다. 모델이 `use_skill`로 본문을 불러 쓰고, 스킬 폴더의 다른 파일도 같은 도구로 읽는다. 스크립트는 `run_command`로 실행하므로 승인을 받는다.
- 입력 칸에 `/`를 치면 스킬 목록이 나온다. `/이름 할 일`로 보내면 본문을 그 질문에 붙이고, `$ARGUMENTS`를 할 일로 바꾼다.
- 머리말의 `disable-model-invocation: true`는 사람만 부르게 하고, `user-invocable: false`는 `/` 목록에서 뺀다. `allowed-tools`는 읽지 않는다. 스킬이 있어도 승인 규칙은 그대로다.
- **도구와 훅** 창에서 스킬마다 끄고 켠다. 훅에는 `Skill`(입력 `skill`, `file`)로 나간다.

## 하위 에이전트

모델이 `run_agent`로 일을 나누어 맡긴다. 하위 에이전트는 빈 대화에서 같은 모델과 도구로 일하고, 마지막 답만 돌려준다.

- 한 번에 나온 `run_agent` 호출은 동시에 진행한다(최대 4개). 결과는 호출한 순서대로 받는다.
- 하위 에이전트는 다시 맡기지 않고, 기억을 남기지 않으며, 도구를 15번까지 쓴다. 파일을 바꾸는 도구는 하위 에이전트가 불러도 사용자에게 승인을 받는다. 승인 창에는 어느 하위 작업의 요청인지 함께 보여 준다.
- 역할을 정한 에이전트는 Claude Code와 같은 형식의 `.md` 파일이다. **도구와 훅** 창의 **에이전트 만들기**로 만들고 고치고 지운다(`agentText`, `saveAgent`, `removeAgent`). 저장할 곳은 둘 중에서 고른다. **모든 대화**는 앱의 `agents` 폴더(`%APPDATA%\PixelDesktop\agents`), **이 프로젝트만**은 열린 폴더의 `.claude/agents`다. 파일을 직접 넣어도 되고, 이름이 같으면 프로젝트의 것을 쓴다. 창에서는 이름(영문 소문자·숫자·하이픈), 언제 맡길지(`description`), 역할(본문), 쓸 도구, 모델을 정한다. 도구를 고르지 않으면 `tools`를 적지 않아 맡긴 대화와 같은 도구를 쓴다. `tools`에는 픽셀 이름(`read_document`)이나 Claude Code 이름(`Read`)을 쉼표로 적는다. `model`에는 LLM 연결의 표시 이름이나 모델 이름을 적는다(대소문자 무시, `org/name`이면 `name`만 적어도 된다). 그 연결로 하위 에이전트를 돌리고, 결과 줄에 모델 이름이 붙는다. 비우거나 `inherit`이면 대화와 같은 모델을 쓴다. 맞는 연결이 없으면 같은 모델로 진행하고 결과 끝에 그 사실을 적는다. Claude Code의 `sonnet`·`opus` 같은 이름은 같은 이름의 연결이 있을 때만 맞는다.

  ```markdown
  ---
  name: reader
  description: 문서만 읽고 숫자를 그대로 옮기는 에이전트
  tools: Read, Grep, LS
  ---
  문서를 읽고 숫자와 근거 위치를 그대로 옮긴다.
  ```
- 하위 에이전트의 대화는 `conversations/<대화 ID>/subagents/<에이전트 ID>.json`에 따로 저장한다. Claude Code와 같은 자리라서 PixelCrew가 일하는 하위 에이전트 수를 셀 수 있다.
- 훅: `run_agent`는 `Agent`(입력 `description`, `prompt`, `subagent_type`)로 나간다. 하위 에이전트가 시작하고 끝날 때 `SubagentStart`, `SubagentStop`(공통 값과 `agent_id`, `agent_type`, matcher는 에이전트 종류)을 보내고, 하위 에이전트 안의 도구 훅에도 `agent_id`, `agent_type`을 붙인다.

## MCP 도구 추가

왼쪽 아래의 **도구와 훅**을 누르고, MCP 서버 안내문에 있는 설정을 그대로 붙여 넣는다. `{"mcpServers": {...}}` 전체, `"이름": {...}` 한 줄, `{"command": ...}` 모두 받는다.

```json
{ "mcpServers": { "tokenbill": { "command": "npx", "args": ["-y", "tokenbill-mcp@latest"] } } }
```

- **확인**을 누르면 실행될 명령을 보여 주고, **등록하고 실행**을 눌러야 실행한다. 환경 변수는 암호화해 저장한다.
- 도구마다 **매번 확인**(기본), **자동 허용**, **사용 안 함**을 고른다. 사용 안 함으로 둔 도구는 모델에 보내지 않는다.
- 매번 확인인 도구를 모델이 부르면 대화 창에 입력값 전체를 보여 주고 **이번만 허용**, **항상 허용**, **거부** 중에서 고르게 한다.
- 원격 서버도 등록한다. 형식은 Claude Code와 같다.

  ```json
  { "mcpServers": { "cloud": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer <토큰>" } } } }
  ```
  - `type`: `http`(StreamableHTTP) 또는 `sse`(예전 방식). 없으면 HTTP를 먼저 시도하고 SSE로 넘어간다.
  - `headers`는 환경 변수처럼 암호화해 저장하고, 요청마다 붙인다. 주소에 계정 정보(`user:pass@`)는 넣을 수 없다.
  - LLM 연결과 같은 Chromium 네트워크를 써서 시스템 프록시와 Windows 인증서 저장소를 따른다.
  - OAuth 로그인은 아직 지원하지 않는다. 401·403을 받으면 headers에 토큰을 넣으라고 알린다.
  - 원격 서버의 도구를 부르면 그 입력값이 그 서버로 전송된다. 등록할 때 이 점을 알린다.

## 훅

**도구와 훅** 창의 훅 칸에 쓰거나, `%APPDATA%\PixelDesktop\hooks.json`을 직접 고친다. 파일이 바뀌면 다음 동작부터 바로 반영된다. 형식은 Claude Code 훅과 같다.

```json
{ "hooks": {
  "PreToolUse": [ { "matcher": "Write|Edit|Bash|mcp__.*", "hooks": [ { "type": "command", "command": "node check.js", "timeout": 10 } ] } ],
  "Stop": [ { "hooks": [ { "type": "http", "url": "http://127.0.0.1:4545/hook/pixel-desktop", "timeout": 3, "async": true } ] } ]
} }
```

훅 종류는 두 가지다.

- `command`: 명령을 실행하고 표준 입력으로 이벤트 JSON을 넘긴다.
- `http`: 이벤트 JSON을 `url`로 POST한다. `headers`도 넣을 수 있다. 2xx 응답의 본문은 명령의 표준 출력처럼 읽고, 그 밖의 응답과 접속 실패는 막지 않는 오류로 기록만 한다. Claude Code처럼 `"allowedEnvVars": ["이름"]`에 적은 환경 변수만 `url`과 `headers`의 `$이름`·`${이름}` 자리에 채운다(`url`에는 주소 형식으로 바꿔 넣고, 없는 변수는 빈 글자). 적지 않은 변수는 그대로 둔다.

`"async": true`를 붙이면 기다리지 않는다. 결과(막기, 참고 내용)도 읽지 않는다. 알림만 보내는 훅에 쓴다.

### PixelCrew 연결

PixelCrew 0.10 이후 판은 픽셀 데스크탑을 에이전트로 지원한다. PixelCrew 앱의 에이전트 연결 화면에서 **픽셀 데스크탑**을 연결하면 위 `hooks.json`에 훅 8개(async)가 들어간다. SessionStart는 PixelCrew의 전달 스크립트(명령 훅)이고, 나머지는 HTTP 훅(`/hook/pixel-desktop`)이다. 전달 스크립트는 PixelCrew 앱 안 터미널에서 띄운 CLI의 터미널 표식(`PIXELCREW_PTY`)을 실어 보낸다(SessionStart가 HTTP 훅인 예전 연결은 PixelCrew에서 다시 연결한다). 앱을 다시 켜지 않아도 바로 반영된다. 연결을 끊으면 PixelCrew가 넣은 훅만 빠지고 직접 넣은 훅은 남는다.

PixelCrew는 훅으로 상태(일하는 중, 승인 대기, 끝남)와 도구 사용을 받고, `transcript_path`의 대화 JSON에서 제목·모델·토큰·문맥 크기·마지막 응답을, `subagents` 폴더에서 일하는 하위 에이전트 수를 읽는다. 카드의 **대화**는 대화 JSON의 메시지를 말풍선으로 보여 준다(PixelCrew에 `readChat`이 들어간 판부터). 이 때문에 메시지마다 시각(`_ts`, 밀리초)을 남긴다.

PixelCrew의 **[+ 새 세션] → 픽셀**과 끝난 대화의 **이어서 하기**는 CLI(`pixel`)를 PixelCrew 앱 안 터미널에 띄운다. PixelCrew는 `pixel.cmd` 대신 앱이 켜질 때 적는 `%APPDATA%\PixelDesktop\bin\pixel.json`(`script`, `exe`, `version`)의 스크립트를 `node`로 바로 띄운다. `.cmd`를 거치면 첫 지시를 안전하게 넘길 수 없기 때문이다. 터미널에서 도는 픽셀에는 다른 에이전트처럼 카드의 **지시 보내기**로 지시를 넣는다.

`node tests/pixelcrew-check.mjs [PixelCrew 폴더]`는 임시 폴더에서 PixelCrew 커넥터·서버와 이 앱을 함께 띄워 연동을 처음부터 끝까지 확인한다. 대화 보기(`/api/chat`)가 질문, 도구 호출과 결과, 답을 순서대로 내주는지도 본다. 끝으로 CLI를 `PIXELCREW_PTY`를 준 채로 실행해 PixelCrew가 그 세션을 터미널에 잇는지 본다.

| 이벤트 | 언제 | 넘기는 값(공통 값 외) |
|---|---|---|
| `SessionStart` | 대화에서 처음 보낼 때. 앱을 다시 켠 뒤 이어 쓰면 `resume` | `source` |
| `UserPromptSubmit` | 질문을 보낼 때 | `prompt` |
| `PreToolUse` | 도구를 실행하기 전 | `tool_name`, `tool_input`, `tool_use_id` |
| `PostToolUse` | 도구가 성공한 뒤 | 위 값과 `tool_response: { content, is_error }` |
| `PostToolUseFailure` | 도구가 실패했거나 사용자가 거부·중단했을 때 | 위 값과 `error`, `is_interrupt` |
| `Notification` | 승인을 기다릴 때 | `message`, `notification_type: "permission_prompt"` |
| `Stop` | 답변을 마쳤을 때 | `stop_hook_active`, `pixel_usage` |
| `SubagentStart` | 하위 에이전트가 시작할 때 | `agent_id`, `agent_type` |
| `SubagentStop` | 하위 에이전트가 끝날 때 | `agent_id`, `agent_type`, `stop_hook_active` |
| `PreCompact` | 긴 대화를 요약하기 전. matcher는 `auto`·`manual` | `trigger`, `custom_instructions` |
| `SessionEnd` | 대화를 지우거나 앱을 끌 때 | `reason` (`clear`, `prompt_input_exit`) |

- 공통 값: `hook_event_name`, `session_id`(대화 ID), `transcript_path`(대화 JSON 파일), `cwd`(연 폴더, 없으면 홈 폴더), `permission_mode`, `app`(`"pixel-desktop"`, CLI는 `"pixel-cli"`), `model`, `ts`(보낸 시각, 밀리초)
- 내장 도구는 Claude Code의 이름과 입력 모양으로 넘긴다. 그래서 Claude Code용 훅 설정을 그대로 쓸 수 있다. `updatedInput`도 같은 모양으로 받는다.

  | 내장 도구 | `tool_name` | `tool_input` |
  |---|---|---|
  | `list_files` | `LS` | `path`(절대 경로) |
  | `find_files` | `Glob` | `pattern` |
  | `search_text` | `Grep` | `pattern`, `path` |
  | `read_document` | `Read` | `file_path`, `offset` |
  | `write_file` | `Write` | `file_path`, `content` |
  | `edit_file` | `Edit` | `file_path`, `old_string`, `new_string`, `replace_all` |
  | `run_command` | `Bash` | `command`, `timeout`(밀리초) |
  | `web_fetch` | `WebFetch` | `url` |
  | `use_skill` | `Skill` | `skill`, `file` |
  | `run_agent` | `Agent` | `description`, `prompt`, `subagent_type` |
- MCP 도구의 `tool_name`은 Claude Code처럼 `mcp__서버__도구`다. `matcher`는 정규식이며 전체 일치로 본다.
- `run_command`가 0이 아닌 종료 코드로 끝나면 `PostToolUseFailure`로 보낸다.
- 종료 코드 2는 막는다(표준 오류가 이유). JSON 출력의 `decision: "block"`, `continue: false`, `hookSpecificOutput.permissionDecision`(`allow`·`deny`·`ask`), `updatedInput`, `additionalContext`를 읽는다.
- `transcript_path`는 Claude Code의 기록 형식(JSONL)이 아니라 픽셀 데스크탑의 대화 JSON이다(`title`, `model`, `usage`, `context`, `updated`, `messages`). 대화가 진행되는 동안 계속 갱신된다.

## 예약 실행

사이드바의 **예약 실행**에서 정한 때에 픽셀이 할 일을 하도록 맡긴다. 반복은 한 번, 매일, 평일, 매주 고른 요일, 몇 시간마다 중에서 고르고, 예약마다 할 일, 폴더, LLM 연결, 대화 방식(매번 새 대화 또는 같은 대화에 이어서)을 정한다.

- 실행은 Windows 작업 스케줄러가 맡는다(`\PixelDesktop\<예약 ID>`, `src/core/winTasks.js`). 그래서 앱이 꺼져 있어도 돌고, PC가 꺼져 있어서 놓친 실행은 다음에 켤 때 따라잡는다(`StartWhenAvailable`). 로그온한 동안 그 사용자 권한으로만 돈다(DPAPI로 저장한 키를 풀어야 하기 때문이다). 한 번에 최대 2시간이다.
- 작업 스케줄러는 `PixelDesktop.exe --run-schedule=<ID>`를 실행한다. 앱이 켜져 있으면 단일 실행 잠금으로 켜진 앱이 받아 실행하고, 꺼져 있으면 창 없이 실행한 뒤 끝낸다. 설정 파일을 쓰는 프로그램은 늘 하나다.
- 결과는 `[예약] 이름` 대화로 남고, 끝나면 Windows 알림이 뜬다. 알림을 누르면 그 대화를 연다. 예약 목록에 다음 실행 시각, 지난 실행 결과, 건너뛴 도구 수가 나온다.
- 승인: 사람이 없을 때 도는 일이므로, 승인이 필요한 도구(파일 쓰기·고치기, 명령 실행, 웹 가져오기, 묻도록 한 MCP 도구)는 예약에서 **승인 없이 실행**을 켠 경우에만 실행한다. 끄면 거부한 것으로 처리하고 건너뛴 도구를 기록한다.
- 같은 대화를 CLI가 쓰는 중이면 그 회차는 건너뛰고 기록한다. 한 번 예약은 실행한 뒤 꺼진다.
- 앱을 켤 때마다 모든 예약을 다시 등록한다(업데이트로 실행 파일 위치가 바뀌어도 맞게). 설정에 없는 작업은 지운다.
- 예약 설정은 `settings.json`의 `schedules`에 있다(`src/core/schedule.js`가 검사하고 작업 스케줄러 XML을 만든다).

## CLI (pixel)

데스크탑과 같은 엔진(`src/core`), 같은 데이터 폴더(`%APPDATA%\PixelDesktop`)를 쓰는 터미널 프로그램이다(`src/cli/pixel.js`). LLM 연결, MCP 서버, 지침·기억, 스킬, 하위 에이전트, 훅을 데스크탑에서 설정한 그대로 쓰고, 대화 기록도 같은 곳에 남는다. CLI에서 나눈 대화는 데스크탑 목록에도 나온다.

```text
pixel                          대화형(Node.js 22 이상 필요)
pixel -p "질문"                답만 출력하고 끝낸다. 표준 입력으로 질문을 줘도 된다
pixel -c / -r <ID 앞부분>      이 폴더의 마지막 대화 / 그 대화를 이어 간다
pixel -m <연결 이름|모델명>     다른 연결로 답한다
pixel list [--json]            대화 목록
pixel search <낱말...> [--json] [--here] 지난 대화 찾기(제목, 질문, 답, 첨부 이름). --here 는 이 폴더의 대화만
pixel export <ID 앞부분> [파일]  대화를 Markdown 으로 내보낸다(파일이 없으면 화면에 출력)
/export [파일]                  (대화형에서) 이 대화를 Markdown 파일로 저장한다
/rename <이름>                  (대화형에서) 이 대화의 이름을 바꾼다
/compact [챙길 내용]            (대화형에서) 앞의 대화를 요약해 문맥을 비운다
/retry, /edit <새 질문>         (대화형에서) 마지막 질문에 다시 답하게 하거나, 고쳐서 다시 보낸다
/plan <할 일>                   (대화형에서) 파일을 바꾸지 않고 계획을 먼저 받는다
/undo                           (대화형에서) 가장 최근 답이 바꾼 파일을 되돌린다
pixel -p "@보고서.pdf 요약해줘"  @경로로 파일이나 이미지를 붙인다
pixel --output-format json     -p 결과를 JSON 하나로({session_id, status, text, usage, error})
pixel --input-format stream-json --output-format stream-json
                               다른 프로그램이 띄워 JSON 줄로 주고받는다
```

- 작업 폴더는 지금 폴더다(`--cwd`로 바꾸고, `--no-folder`면 폴더 없이). 이어서 하면 그 대화의 폴더를 쓴다.
- 승인: 대화형에서는 터미널에서 묻는다(`[y]` 한 번, `[a]` 이번 실행 동안 항상, `[n]` 거부). `-p`에서는 승인이 필요한 도구를 실행하지 않고 표준 오류로 알린다. `--yes`를 주면 묻지 않고 실행한다. CLI의 "항상 허용"은 설정에 저장하지 않는다.
- 같은 대화를 데스크탑과 CLI에서 동시에 답하지 않도록, 답하는 동안 `conversations\<ID>.lock`(pid, 앱)을 둔다. 잠근 프로그램이 죽었으면 잠금을 무시한다. 데스크탑은 목록을 볼 때 바뀐 대화 파일만 다시 읽고, CLI가 이어 쓴 대화를 열면 다시 읽는다.
- 훅에는 `app: "pixel-cli"`와 환경 변수 `PIXEL_CLI=1`이 더해진다.
- 대화형 화면(`src/cli/ui.js`): Claude Code처럼 간결하게 그린다. 시작 상자(모델, 폴더), 입력 칸 위의 가는 선, 보낸 질문의 옅은 바탕 띠, `● 도구(대상)`·`⎿ 결과` 줄을 쓰고, 색은 앱과 같은 계열(비니 주황, 작업복 파랑을 어두운 배경에 맞게 밝힌 값)이다. 답은 줄 단위로 모아 마크다운(제목, 굵게, 인라인 코드, 목록, 인용, 표, 코드 블록)을 터미널 모양으로 바꾼다. 답하는 동안 맨 아래 한 줄에 진행 표시를 두고, 생각 과정은 한 줄로 접는다(`/think`로 펼침). 색은 트루컬러 → 16색 → 없음 순으로 터미널에 맞추고 `NO_COLOR`를 따른다. `-p`와 stream-json 출력은 바꾸지 않는다.
- stream-json 입력: `{"type":"user","text":"...","files":["경로"]}`, `{"type":"approval","id":"...","answer":"once|always|deny"}`, `{"type":"interrupt"}`, `{"type":"compact","focus":"..."}`, `{"type":"retry"}`, `{"type":"edit","text":"..."}`(마지막 질문을 고쳐서 다시 보낸다). 출력: 처음에 `init`(버전, 연결, 모델, 폴더), 이후 실행기의 이벤트(`delta`, `message`, `tool-start`, `tool-end`, `sub-step`, `context`, `skill`, `compact`(`phase`: `start`|`end`|`none`|`error`))와 `approval`, `approval-end`, `resend`(다시 보낸 질문 `text`), `end`, `error`를 한 줄에 하나씩 보내고, 줄마다 `session_id`를 붙인다. 표준 입력이 닫히면 하던 답을 마치고 끝낸다.
- 설치본: 앱이 켜질 때 `%APPDATA%\PixelDesktop\bin\pixel.cmd`를 지금 실행 파일 위치로 다시 쓴다. **도구와 훅** 창의 "터미널에서 pixel 명령 쓰기"를 켜야 그 폴더를 사용자 PATH에 넣는다(`src/core/userpath.js`, 레지스트리 값의 `%변수%`와 종류를 그대로 지킨다). `pixel.cmd`는 PC에 Node.js 22 이상이 있으면 그것으로, 없으면 `PixelDesktop.exe`의 Node 모드(`ELECTRON_RUN_AS_NODE`)로 실행한다. 앱 실행 파일은 콘솔 프로그램이 아니라서 키보드 입력을 받지 못하므로, Node가 없으면 `-p`와 stream-json만 쓸 수 있고 대화형은 안내 후 끝낸다. 일반 Node가 앱 파일을 읽을 수 있도록 설치본은 asar로 묶지 않는다.
- 키: CLI는 DPAPI 형식만 푼다. 예전 판 키는 데스크탑을 한 번 켜면 옮겨진다.

## 구조

| 위치 | 역할 |
|---|---|
| `src/core/` | LLM 연결(`llm.js` OpenAI 호환, `anthropic.js` Claude API), 실행기, 내장 도구, 문서 추출, 저장(`store.js`), 데스크탑과 CLI가 함께 쓰는 실행 환경(`workspace.js`), 픽셀 가드 연결(`guard.js`), 비밀 값 암호화(`secret.js`). Electron을 쓰지 않는다 |
| `src/main/` | 창, 화면과의 통신, 승인 창, 예전 키 옮기기, 업데이트, 예약 실행 |
| `src/cli/` | 터미널 프로그램 `pixel` |
| `src/ui/` | 채팅 화면. `crew-art.js`와 글꼴은 PixelCrew에서 복사했다 |

- 설정과 대화는 `%APPDATA%\PixelDesktop`에 저장한다. API 키는 암호화하지만 대화는 암호화하지 않는다.
- 대화 화면은 답변 하나에서 도구를 쓰면 생각 과정·도구 호출·중간 설명을 `details.work` 묶음 하나에 넣고 최종 답만 밖에 둔다. 걸린 시간은 질문의 `_ts`부터 마지막 메시지의 `_ts`까지다. 대화 목록은 프로젝트(대화의 `folder`)별로 묶는다. 접은 폴더는 `settings.json`의 `foldedGroups`에 남는다.
- API 키, MCP 환경 변수와 헤더는 Windows DPAPI(현재 사용자 범위)로 암호화해 `dpapi:`로 시작하는 값으로 저장한다(`src/core/secret.js`). 데스크탑과 CLI(`pixel`)가 같은 값을 풀 수 있게 하려고 Electron `safeStorage` 대신 이 방식을 쓴다. crypt32.dll을 koffi(FFI)로 직접 부르고, koffi를 쓸 수 없으면 PowerShell로 부른다. 값은 명령줄이 아니라 표준 입력으로 넘긴다.
- 예전 판이 `safeStorage`로 저장한 값은 앱을 켤 때 모두 DPAPI 형식으로 옮긴다(`node tests/migrate-check.mjs`로 확인). 암호화된 값은 그 PC의 그 Windows 계정에서만 풀린다. Windows가 아닌 운영체제에서는 `safeStorage`를 그대로 쓴다.
- 읽을 수 있는 형식은 텍스트, PDF, docx, xlsx, pptx, hwpx, hwp다(`src/core/documents.js`).
  - pptx: `presentation.xml`의 순서대로 슬라이드를 읽고, 발표자 노트를 붙인다. 슬라이드 번호 필드는 뺀다.
  - hwpx: `Contents/content.hpf`의 spine 순서대로 구역을 읽는다.
  - hwp(5.0): OLE 복합 문서를 직접 읽어 `BodyText/Section*`의 문단 글(`HWPTAG_PARA_TEXT`)을 뽑는다. 표·그림 같은 조절 문자는 건너뛰고, 탭은 살린다. 암호가 걸린 문서와 배포용 문서는 읽지 못한다고 알린다. 공개된 실제 한글 문서 두 개(리포트 양식, 정부 보도자료)로 확인했다.
  - 스캔한 PDF(글자가 그림인 것)와 옛 Office 형식(doc, xls, ppt)은 읽지 못한다.

## 서빙 프로그램 확인 상태

| 프로그램 | 상태 |
|---|---|
| 가짜 OpenAI 호환 서버 | 확인됨 |
| 가짜 Anthropic 서버 | 확인됨(스트리밍, 생각 블록, 도구 호출, 거절, 인증 오류) |
| Claude API(실제) | 아직 확인하지 않음. API 키가 있어야 한다 |
| vLLM | 대화, 생각 과정 분리, tool 호출 확인됨. `tests/live-check.mjs`로 문서 읽기, 파일 고치기, MCP 도구, 기억, 하위 에이전트(2개 동시), 스킬을 확인했다(2026-12-21, muse-glimmer-1.5-30b) |
| Ollama, SGLang, llama.cpp, LM Studio | 아직 확인하지 않음 |

MCP 서버는 가짜 서버(`tests/fake-mcp.js`), 공식 파일 서버(`npx @modelcontextprotocol/server-filesystem`), 토큰빌(`tokenbill-mcp`)에 연결해 도구 목록을 받았다. 토큰빌은 `list_tasks`를 실제로 호출했다(2026-12-21). 실제 vLLM 모델이 MCP 도구를 고르는 것도 확인했다(가짜 MCP 서버의 echo).

## 라이선스

[MIT](LICENSE). 다만 아래 파일은 MIT가 아니라 각자의 조건을 따른다.

| 파일 | 조건 |
|---|---|
| `src/ui/fonts/Galmuri11-Bold.woff2` | Galmuri 글꼴, SIL Open Font License 1.1 (`src/ui/fonts/Galmuri-LICENSE.txt`) |
| `src/ui/crew-art.js`와 이 그림으로 만든 아이콘(`src/main/icon.png`, `build/icon.*`) | PixelCrew의 캐릭터 그림이다. MIT로 다시 배포할 권리를 주지 않는다 |
