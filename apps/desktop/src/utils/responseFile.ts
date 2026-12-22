import { appLogic } from './appLogic.ts';
import { getHeaderCaseInsensitive } from './scriptMessageApi.ts';

// The file name rules live in packages/app-logic/src/response/file_name.rs.

/** File name for a saved response: Content-Disposition, else the URL, else the content type. */
export function responseFileName(headers: Record<string, string>, url?: string): string {
  return appLogic.responseFileName(
    getHeaderCaseInsensitive(headers, 'content-disposition') ?? '',
    getHeaderCaseInsensitive(headers, 'content-type') ?? '',
    url ?? ''
  );
}

export function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The response body as a file: the exact bytes when binary, else its text as UTF-8. */
export function responseBlob(body: string, bodyBase64: string | undefined, contentType: string | undefined): Blob {
  return new Blob([bodyBase64 !== undefined ? decodeBase64(bodyBase64) : body], {
    type: contentType || 'application/octet-stream',
  });
}

const PREVIEWABLE_IMAGE_RE = /^image\/(png|apng|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/;

/** `data:` URL for image types every supported WebView renders, else null. */
export function imagePreviewUrl(bodyBase64: string | undefined, contentType: string | undefined): string | null {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return bodyBase64 && PREVIEWABLE_IMAGE_RE.test(mime) ? `data:${mime};base64,${bodyBase64}` : null;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
