# 픽셀 데스크탑 (Pixel Desktop)

LLM을 골라 쓰는 개인용 데스크톱 에이전트다. 이미 실행 중인 모델(vLLM, Ollama 등)이나 업체 API를 등록하면, 사용자가 연 폴더의 문서를 찾아 읽고 답한다. 설계는 [SPEC.md](SPEC.md)에 있다.

```bash
npm install
npm start        # 앱 실행
npm test         # 핵심부 테스트
node tests/app-check.mjs [화면을 저장할 폴더]   # 실제 앱을 가짜 LLM 서버로 점검
```

## vLLM 서버 준비

문서를 읽으려면 서버에서 도구 호출을 켜야 한다. 파서는 모델에 맞춘다.

```bash
vllm serve <모델> --enable-auto-tool-choice --tool-call-parser <파서>
```

앱의 왼쪽 아래를 눌러 주소와 모델명을 넣고 연결 시험을 하면 도구 호출이 되는지 알려 준다.

## 구조

| 위치 | 역할 |
|---|---|
| `src/core/` | LLM 연결, 실행기, 내장 도구, 문서 추출. Electron을 쓰지 않는다 |
| `src/main/` | 창, 저장, API 키 암호화, 화면과의 통신 |
| `src/ui/` | 채팅 화면. `crew-art.js`와 글꼴은 PixelCrew에서 복사했다 |

- 설정과 대화는 `%APPDATA%\PixelDesktop`에 저장한다. API 키는 암호화하지만 대화는 암호화하지 않는다.
- 읽을 수 있는 형식은 텍스트, PDF, docx, xlsx다. 스캔한 PDF와 hwp, pptx는 읽지 못한다.

## 서빙 프로그램 확인 상태

| 프로그램 | 상태 |
|---|---|
| 가짜 OpenAI 호환 서버 | 확인됨 |
| vLLM | 대화, 생각 과정 분리, tool 호출(폴더 보기) 확인됨(2026-12-21). 문서 읽기는 아직 확인하지 않음 |
| Ollama, SGLang, llama.cpp, LM Studio | 아직 확인하지 않음 |
