import React, { useEffect } from 'react';
import { Terminal } from 'lucide-react';
import type { CurlParseResult } from '../../utils/curlImport';
import { getHttpMethodColor } from '../../utils/httpMethodUtils';

const BODY_TYPE_LABEL: Record<string, string> = {
  none: 'No body',
  json: 'JSON',
  text: 'Plain text',
  form: 'Form URL-encoded',
  multipart: 'Multipart',
  binary: 'Binary',
};

export interface CurlImportConfirmModalProps {
  result: CurlParseResult;
  onImport: () => void;
  /** Cancel: paste the clipboard text into the address bar unchanged. */
  onPasteAsText: () => void;
}

/** "Import cURL?" confirmation shown when a cURL command is pasted into the HTTP address bar. */
export const CurlImportConfirmModal: React.FC<CurlImportConfirmModalProps> = ({
  result,
  onImport,
  onPasteAsText,
}) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onPasteAsText();
      } else if (e.key === 'Enter' && result.ok) {
        e.preventDefault();
        e.stopPropagation();
        onImport();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [result, onImport, onPasteAsText]);

  const req = result.ok ? result.request : null;
  const authLabel =
    req?.auth.auth_type === 'basic' ? 'Basic' : req?.auth.auth_type === 'bearer' ? 'Bearer' : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans overlay-backdrop-enter"
      onClick={onPasteAsText}
    >
      <div
        role="dialog"
        aria-labelledby="curl-import-title"
        className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overlay-modal-enter"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 h-10 border-b border-zinc-800/80">
          <Terminal size={14} className="text-zinc-400" />
          <h3 id="curl-import-title" className="text-sm font-semibold text-zinc-100">
            Import cURL?
          </h3>
        </div>

        <div className="p-4 space-y-3 text-xs">
          {req ? (
            <>
              <p className="text-zinc-400 leading-relaxed">
                The pasted text looks like a cURL command. Importing replaces this request&apos;s method, URL,
                params, headers, body and auth.
              </p>
              <div className="border border-zinc-800 rounded divide-y divide-zinc-800/80 font-mono text-[11px]">
                <div className="flex items-center gap-2 px-2.5 h-7 min-w-0">
                  <span className={`font-bold flex-shrink-0 ${getHttpMethodColor(req.method)}`}>{req.method}</span>
                  <span className="text-zinc-200 truncate" title={req.url}>
                    {req.url}
                  </span>
                </div>
                <div className="grid grid-cols-4 divide-x divide-zinc-800/80 text-zinc-400">
                  <span className="px-2.5 py-1.5">{req.queryParams.length} params</span>
                  <span className="px-2.5 py-1.5">{req.headers.length} headers</span>
                  <span className="px-2.5 py-1.5 truncate">
                    {BODY_TYPE_LABEL[req.bodyType] || req.bodyType}
                  </span>
                  <span className="px-2.5 py-1.5">{authLabel ? `${authLabel} auth` : 'No auth'}</span>
                </div>
              </div>
              {req.warnings.length > 0 && (
                <ul className="space-y-0.5 text-[11px] text-amber-400/90 list-disc pl-4">
                  {req.warnings.slice(0, 5).map((w, i) => (
                    <li key={i} className="break-words">
                      {w}
                    </li>
                  ))}
                  {req.warnings.length > 5 && <li>{req.warnings.length - 5} more…</li>}
                </ul>
              )}
            </>
          ) : (
            <p className="text-zinc-400 leading-relaxed">
              The pasted text starts with <span className="font-mono text-zinc-200">curl</span> but could not be
              parsed: <span className="text-red-400">{!result.ok ? result.error : ''}</span>
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-zinc-800/80">
          <button
            type="button"
            onClick={onPasteAsText}
            className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition"
          >
            Paste as text
          </button>
          {req && (
            <button
              type="button"
              autoFocus
              onClick={onImport}
              className="px-3 py-1.5 rounded text-xs bg-primary hover:bg-primary-hover text-white font-medium transition"
            >
              Import
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
