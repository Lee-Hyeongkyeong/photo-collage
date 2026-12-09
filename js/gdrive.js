// Google Drive에서 사진 가져오기 (Google Picker + Google Identity Services)
// config.js 의 googleClientId / googleApiKey / googleAppId 를 채워야 동작한다. README 참고.

const cfg = () => window.APP_CONFIG || {};
let ready = null;
let tokenClient = null;
let token = null;
let tokenExp = 0;

export function isConfigured() {
  const c = cfg();
  return !!(c.googleClientId && c.googleApiKey);
}

function loadScript(src) {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) return res();
    const el = document.createElement('script');
    el.src = src; el.async = true; el.onload = res; el.onerror = () => rej(new Error('스크립트 로드 실패: ' + src));
    document.head.appendChild(el);
  });
}

/** 앱 시작 시 미리 불러둔다 (로그인 팝업이 사용자 클릭 직후 열려야 차단되지 않음) */
export function preload() {
  if (!isConfigured() || ready) return ready;
  ready = Promise.all([
    loadScript('https://apis.google.com/js/api.js').then(() => new Promise((r) => window.gapi.load('picker', r))),
    loadScript('https://accounts.google.com/gsi/client'),
  ]).catch((e) => { ready = null; throw e; });
  return ready;
}

function getToken() {
  return new Promise((resolve, reject) => {
    if (token && Date.now() < tokenExp - 60_000) return resolve(token);
    if (!tokenClient) {
      tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: cfg().googleClientId,
        scope: 'https://www.googleapis.com/auth/drive.file',
        callback: () => {},
      });
    }
    tokenClient.callback = (r) => {
      if (r.error) return reject(new Error(r.error));
      token = r.access_token;
      tokenExp = Date.now() + (r.expires_in || 3600) * 1000;
      resolve(token);
    };
    tokenClient.error_callback = (e) => reject(new Error(e.type || 'auth'));
    tokenClient.requestAccessToken({ prompt: token ? '' : 'consent' });
  });
}

function openPicker(accessToken) {
  const g = window.google.picker;
  return new Promise((resolve) => {
    const view = new g.DocsView(g.ViewId.DOCS_IMAGES).setIncludeFolders(true).setSelectFolderEnabled(false);
    const builder = new g.PickerBuilder()
      .addView(view)
      .enableFeature(g.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(accessToken)
      .setDeveloperKey(cfg().googleApiKey)
      .setLocale('ko')
      .setTitle('여행 사진 선택')
      .setCallback((d) => {
        if (d.action === g.Action.PICKED) resolve(d.docs || []);
        else if (d.action === g.Action.CANCEL) resolve([]);
      });
    if (cfg().googleAppId) builder.setAppId(cfg().googleAppId);
    builder.build().setVisible(true);
  });
}

/** 사진을 골라 File[] 로 돌려준다 */
export async function pickFromDrive(onProgress, maxCount = Infinity) {
  await preload();
  const t = await getToken();
  const docs = await openPicker(t);
  if (docs.length > maxCount) {
    const err = new Error('too-many');
    err.count = docs.length;
    throw err;
  }
  const files = [];
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    onProgress && onProgress(i, docs.length);
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(d.id)}?alt=media`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    if (!r.ok) continue;
    const blob = await r.blob();
    files.push(new File([blob], d.name || `drive-${i}.jpg`, { type: blob.type || d.mimeType || 'image/jpeg' }));
  }
  return files;
}
