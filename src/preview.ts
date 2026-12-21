import path from "node:path";

export interface PreviewAsset {
  name: string;
  path: string;
  mimeType: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function previewMimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".webm":
      return "video/webm";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    default:
      return "video/mp4";
  }
}

export function mcpAppResourceUri(jobId: string): string {
  return `ui://mcp-video/preview/${encodeURIComponent(jobId)}`;
}

export function previewAppPage(jobId: string, assets: PreviewAsset[]): string {
  const assetRows = assets
    .map(
      (asset) =>
        `<li><strong>${escapeHtml(asset.name)}</strong><span>${escapeHtml(asset.mimeType)}</span></li>`,
    )
    .join("");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}body{margin:0;color:#eef2ff;background:#090b10;font:14px system-ui}
main{padding:18px}.card{border:1px solid #293248;border-radius:14px;padding:16px;background:#111827}
h1{margin:0 0 8px;font-size:18px}.job{color:#9ca3af;font:12px monospace}
ul{margin:12px 0 0;padding:0;list:0}li{list-style:none;display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid #293248}
li span{color:#9ca3af}
</style>
</head>
<body><main><div class="card"><h1>渲染资产已就绪</h1><div class="job">${escapeHtml(jobId)}</div><ul>${assetRows}</ul></div></main></body>
</html>`;
}

export function previewPage(jobId: string, assets: PreviewAsset[]): string {
  const options = assets
    .map(
      (asset, index) =>
        `<option value="/assets/${encodeURIComponent(jobId)}/${encodeURIComponent(asset.name)}"${
          index === 0 ? " selected" : ""
        }>${escapeHtml(asset.name)}</option>`,
    )
    .join("");
  const first = assets[0];
  const src = first
    ? `/assets/${encodeURIComponent(jobId)}/${encodeURIComponent(first.name)}`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>mcp-video 预览</title>
  <style>
    *{box-sizing:border-box} body{margin:0;background:#090b10;color:#eef2ff;font:14px system-ui}
    main{min-height:100vh;display:grid;place-items:center;padding:24px}
    section{width:min(96vw,960px)} select{width:100%;margin:0 0 12px;padding:10px;border-radius:8px}
    video,img{display:block;width:100%;max-height:82vh;border-radius:12px;background:#111827}
  </style>
</head>
<body>
  <main><section>
    <select id="asset" aria-label="选择成片">${options}</select>
    ${first?.mimeType.startsWith("image/")
      ? `<img id="preview" src="${escapeHtml(src)}" alt="渲染静帧">`
      : `<video id="preview" src="${escapeHtml(src)}" controls autoplay muted playsinline></video>`}
  </section></main>
  <script>
    const select=document.querySelector("#asset");
    const preview=document.querySelector("#preview");
    select.addEventListener("change",()=>{
      preview[preview.tagName==="VIDEO"?"src":"src"]=select.value;
      if(preview.tagName==="VIDEO") preview.load();
    });
  </script>
</body>
</html>`;
}
