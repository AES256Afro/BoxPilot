/**
 * Saves text or a blob as a file the browser downloads. The object URL is released a tick later:
 * released at once, some browsers cancel the download before they have read the blob (the Logs
 * page learned this first; code audit 2026-12-03 8.1 found seven copies, four releasing at once).
 */
export function saveFile(name: string, contents: string | Blob, type = "text/plain") {
  const url = URL.createObjectURL(typeof contents === "string" ? new Blob([contents], { type }) : contents);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
