# 여행 노트 사진 콜라주 (PWA)

사진을 같은 크기로 맞춰 콜라주로 배치하고 PDF/JPG/PNG로 내보내는 웹앱입니다.
빌드 과정이나 외부 라이브러리가 없고, 정적 파일만으로 동작합니다.

## 실행
```bash
cd travel-collage
python3 -m http.server 8000   # → http://localhost:8000
```
휴대폰에 앱으로 설치(PWA)하려면 **HTTPS**로 배포해야 합니다. GitHub Pages, Netlify, Vercel, Cloudflare Pages에
이 폴더를 그대로 올리면 됩니다.
- 안드로이드 크롬: 시작 화면의 “홈 화면에 앱으로 설치하기”
- 아이폰 사파리: 공유 버튼 → “홈 화면에 추가”

파일을 수정해서 다시 배포할 때는 `sw.js`의 `VERSION`을 올려주세요. 그래야 설치된 앱도 새 버전을 받습니다.

## 구조
| 파일 | 역할 |
|---|---|
| `js/layout.js` | 용지·여백·간격으로 몇 장이 어디에 들어가는지 계산 |
| `js/render.js` | 사진 확대·이동·회전 수식 (화면과 인쇄가 같은 수식을 사용) |
| `js/pdf.js` | 라이브러리 없이 PDF 생성 (페이지마다 JPEG 한 장, 실제 cm 크기) |
| `js/storage.js` | IndexedDB에 작업 저장 → 앱을 닫아도 이어서 편집 |
| `js/gdrive.js` | 구글 드라이브 Picker 연동 |
| `js/app.js` | 화면 흐름 (시작 → 설정 → 편집 → 결과) |

## Google Drive 연동
1. https://console.cloud.google.com 에서 프로젝트를 만듭니다.
2. **API 및 서비스 → 라이브러리**에서 *Google Drive API*와 *Google Picker API*를 사용 설정합니다.
3. **OAuth 동의 화면**을 설정합니다. 테스트 중이라면 본인 계정을 테스트 사용자로 추가하세요.
4. **사용자 인증 정보 → OAuth 클라이언트 ID**(웹 애플리케이션)를 만들고,
   *승인된 JavaScript 원본*에 배포 주소를 넣습니다(예: `https://xxx.github.io`, `http://localhost:8000`).
5. **API 키**를 만들고, 배포 주소로 사용을 제한합니다.
6. `config.js`에 클라이언트 ID, API 키, 프로젝트 번호(googleAppId)를 넣습니다.

권한은 `drive.file`만 사용합니다. 사용자가 Picker에서 고른 파일만 읽을 수 있습니다.

## 참고
- 인쇄할 때는 프린터 설정에서 **실제 크기(100%)**를 고르세요. “페이지에 맞춤”을 고르면 사진 크기가 달라집니다.
- 카톡 공유는 기기의 공유 시트(Web Share API)를 사용합니다. 휴대폰에서는 카카오톡을 바로 고를 수 있습니다.
  PC 브라우저는 대부분 파일 공유를 지원하지 않으므로, 파일로 저장한 뒤 보내야 합니다.
- HEIC 사진은 사파리에서만 열립니다. 아이폰 사진 선택 창에서 고르면 자동으로 JPG로 바뀝니다.
