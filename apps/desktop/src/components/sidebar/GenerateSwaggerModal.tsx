import React, { useState, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../../api/client';
import {
  generateSwaggerCollection,
  combineSwaggerUrl,
  normalizeSwaggerUrl,
  DEFAULT_SWAGGER_BASE_URL,
  DEFAULT_SWAGGER_PATH,
  DEFAULT_SWAGGER_FOLDER_NAME,
  type SwaggerProgressInfo,
} from '../../utils/swaggerGenerator';
import { VariableInput } from '../common/VariableInput';
import { X, RefreshCw, FolderPlus, Globe, CheckCircle2, AlertTriangle } from 'lucide-react';
import type { Collection, CollectionAuthSettings, VariableResponse } from '@api-lab/api-types';
import { effectiveValue } from '../../utils/variableResolution';
import { SpecAuthSection } from '../collections/SpecAuthSection';
import { resolveInheritedAuth } from '../../utils/folderSettings';
import {
  buildSpecAuthHeaders,
  buildSpecAuthPayload,
  resolveSpecFetchAuth,
  specAuthFormFromSettings,
  withAuthHint,
  inheritBlockReason,
  insecureHttpCredentialWarning,
  type CollectionLoadStatus,
} from '../../utils/specFetchAuth';

/** Swagger source settings persisted on the collection for a generated root folder. */
interface SwaggerSourceSnapshot {
  swagger_url: string;
  base_url: string;
  swagger_path: string;
  spec_auth: CollectionAuthSettings;
}

interface GenerateSwaggerModalProps {
  collectionId: string;
  isOpen: boolean;
  onClose: () => void;
  activeEnvironmentId?: string | null;
}

export const GenerateSwaggerModal: React.FC<GenerateSwaggerModalProps> = ({
  collectionId,
  isOpen,
  onClose,
  activeEnvironmentId,
}) => {
  const queryClient = useQueryClient();
  const [folderName, setFolderName] = useState(DEFAULT_SWAGGER_FOLDER_NAME);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_SWAGGER_BASE_URL);
  const [swaggerPath, setSwaggerPath] = useState(DEFAULT_SWAGGER_PATH);
  const [loading, setLoading] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const abortRef = useRef({ aborted: false });
  const [progressInfo, setProgressInfo] = useState<SwaggerProgressInfo | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<string | null>(null);
  const [activeVariables, setActiveVariables] = useState<Record<string, string>>({});
  const [previewVariables, setPreviewVariables] = useState<Record<string, string>>({});
  const [specAuth, setSpecAuth] = useState(() => specAuthFormFromSettings(undefined));
  const [collection, setCollection] = useState<Collection | undefined>(undefined);
  const [collectionStatus, setCollectionStatus] = useState<CollectionLoadStatus>('loading');
  /** Root folder whose source settings failed to save after generation (retry target). */
  const [pendingSave, setPendingSave] = useState<{
    rootFolderId: string;
    summary: string;
    /** Source config as used for generation; the retry saves exactly this, not later edits. */
    source: SwaggerSourceSnapshot;
  } | null>(null);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setShowCancelConfirm(false);
      // Closing discards a failed settings save; the generated endpoints stay.
      setPendingSave(null);
      setErrorText(null);
      return;
    }
    abortRef.current = { aborted: false };
    resolveVariables().then(({ vars, preview }) => {
      setActiveVariables(vars);
      setPreviewVariables(preview);
    });
    setCollectionStatus('loading');
    apiRequest<Collection>(`/collections/${collectionId}`)
      .then((c) => {
        setCollection(c);
        setCollectionStatus('ready');
      })
      .catch(() => {
        setCollection(undefined);
        setCollectionStatus('error');
      });
  }, [activeEnvironmentId, isOpen, collectionId]);

  if (!isOpen) return null;

  function handleRequestClose() {
    if (loading) {
      setShowCancelConfirm(true);
    } else {
      onClose();
    }
  }

  async function resolveVariables(): Promise<{
    vars: Record<string, string>;
    preview: Record<string, string>;
  }> {
    const vars: Record<string, string> = {};
    const preview: Record<string, string> = {};
    if (activeEnvironmentId) {
      const envVars = queryClient.getQueryData<VariableResponse[]>([
        'variables',
        activeEnvironmentId,
      ]);
      const source =
        envVars ||
        (await apiRequest<VariableResponse[]>(
          `/environments/${activeEnvironmentId}/variables`
        ).catch(() => [] as VariableResponse[]));
      for (const v of source) {
        vars[v.key] = effectiveValue(v);
        preview[v.key] = v.is_sensitive ? '••••••' : effectiveValue(v);
      }
    }
    return { vars, preview };
  }

  const fullSwaggerUrl = combineSwaggerUrl(baseUrl, swaggerPath);
  const resolvedPreviewUrl = normalizeSwaggerUrl(fullSwaggerUrl, previewVariables);
  const inheritBlocked = inheritBlockReason(specAuth, collectionStatus);
  const plaintextWarning = insecureHttpCredentialWarning(
    normalizeSwaggerUrl(fullSwaggerUrl, activeVariables),
    resolveSpecFetchAuth(specAuth, collection, [], null) !== null
  );

  /** Links a Swagger source snapshot + spec auth to the generated root folder. Throws on failure. */
  async function saveSourceSettings(rootFolderId: string, source: SwaggerSourceSnapshot) {
    const coll = await apiRequest<any>(`/collections/${collectionId}`);
    const currentSources = { ...(coll.settings?.swagger_sources || {}) };
    currentSources[rootFolderId] = {
      ...(currentSources[rootFolderId] || {}),
      ...source,
    };
    await apiRequest(`/collections/${collectionId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        settings: {
          ...coll.settings,
          swagger_sources: currentSources,
        },
      }),
    });
  }

  function finishSuccess(summary: string) {
    queryClient.invalidateQueries({ queryKey: ['collections'] });
    setPendingSave(null);
    setErrorText(null);
    setSuccessInfo(summary);
    setTimeout(() => {
      onClose();
    }, 1800);
  }

  async function handleRetrySave() {
    if (!pendingSave) return;
    setRetrying(true);
    try {
      await saveSourceSettings(pendingSave.rootFolderId, pendingSave.source);
      finishSuccess(pendingSave.summary);
    } catch (err: any) {
      setErrorText(`Saving source settings failed again: ${err?.message || 'unknown error'}`);
    } finally {
      setRetrying(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!baseUrl.trim() || !swaggerPath.trim() || !folderName.trim()) {
      setErrorText('Please specify folder name, Base URL, and Swagger JSON Path');
      return;
    }
    if (inheritBlocked) {
      setErrorText(inheritBlocked);
      return;
    }

    setLoading(true);
    setErrorText(null);
    abortRef.current = { aborted: false };
    setProgressInfo({ message: 'Fetching Swagger specification...', percent: 10 });

    try {
      const { vars: activeVars } = await resolveVariables();
      const source: SwaggerSourceSnapshot = {
        swagger_url: fullSwaggerUrl,
        base_url: baseUrl.trim(),
        swagger_path: swaggerPath.trim(),
        spec_auth: buildSpecAuthPayload(specAuth),
      };
      const fetchAuth = resolveSpecFetchAuth(specAuth, collection, [], null);
      const apiCaller = {
        post: (path: string, body: any) =>
          apiRequest(path, {
            method: 'POST',
            body: JSON.stringify(body),
          }),
      };

      const result = await generateSwaggerCollection({
        collectionId,
        folderName: folderName.trim(),
        swaggerUrl: fullSwaggerUrl,
        baseUrl: baseUrl.trim(),
        swaggerPath: swaggerPath.trim(),
        variables: activeVars,
        headers: buildSpecAuthHeaders(fetchAuth, activeVars),
        timeoutMs: 60_000,
        signal: abortRef.current,
        onProgress: (info) => {
          if (typeof info === 'string') {
            setProgressInfo({ message: info, percent: 30 });
          } else {
            setProgressInfo(info);
          }
        },
        apiCaller,
      });

      if (abortRef.current.aborted) {
        return;
      }

      queryClient.invalidateQueries({ queryKey: ['folders', collectionId] });
      queryClient.invalidateQueries({ queryKey: ['endpoints', collectionId] });

      const summary = `Generated ${result.createdServiceFoldersCount} service folders and ${result.createdEndpointsCount} HTTP endpoints under "${folderName.trim()}".`;

      // Link Swagger URL, separated settings and spec auth to the generated root folder.
      // On failure keep the endpoints and offer a settings-only retry.
      try {
        await saveSourceSettings(result.rootFolderId, source);
      } catch (saveErr: any) {
        setPendingSave({ rootFolderId: result.rootFolderId, summary, source });
        setErrorText(
          `${summary} Saving the source settings (URL, Authentication) failed: ${saveErr?.message || 'unknown error'}. Retry to save them without regenerating.`
        );
        return;
      }

      finishSuccess(summary);
    } catch (err: any) {
      if (!abortRef.current.aborted) {
        setErrorText(withAuthHint(err.message || 'Failed to generate Swagger collection'));
      }
    } finally {
      setLoading(false);
      setProgressInfo(null);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overlay-backdrop-enter"
      onClick={handleRequestClose}
    >
      <div
        className="bg-zinc-900 border border-zinc-800 rounded-md max-w-md w-full overflow-hidden shadow-2xl overlay-modal-enter relative"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800 bg-zinc-950/50">
          <div className="flex items-center gap-2">
            <Globe size={16} className="text-emerald-400" />
            <h2 className="text-xs font-semibold text-zinc-100">
              Generate Swagger Folder
            </h2>
          </div>
          <button
            type="button"
            onClick={handleRequestClose}
            className="text-zinc-400 hover:text-zinc-200 p-1"
          >
            <X size={14} />
          </button>
        </div>

        {/* Content */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {errorText && (
            <div className="p-2.5 bg-red-950/40 border border-red-800/60 rounded text-xs text-red-200 whitespace-pre-line">
              {errorText}
            </div>
          )}

          {successInfo && (
            <div className="p-2.5 bg-emerald-950/40 border border-emerald-800/60 rounded text-xs text-emerald-200 flex items-center gap-2">
              <CheckCircle2 size={14} className="text-emerald-400 flex-shrink-0" />
              <span>{successInfo}</span>
            </div>
          )}

          <div>
            <label className="block text-[11px] font-medium text-zinc-400 mb-1">
              Folder Name (Root Group)
            </label>
            <input
              type="text"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              disabled={loading}
              placeholder="e.g. NuTrade APIs"
              className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-zinc-600 font-medium"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-zinc-400 mb-1">
              Base URL
            </label>
            <div className="w-full bg-zinc-950 border border-zinc-800 rounded focus-within:border-zinc-600 transition h-8 flex items-center">
              <VariableInput
                value={baseUrl}
                onChange={setBaseUrl}
                variables={activeVariables}
                disabled={loading}
                placeholder="https://httpbin.dmuth.org or localhost:8080 or {{BASE_URL}}"
                className="w-full h-full"
              />
            </div>
            <p className="mt-1 text-[10px] text-zinc-500">
              Supports ports (e.g. localhost:8080) and variables like <code className="font-mono text-zinc-400">{'{{BASE_URL}}'}</code> resolved on-the-fly per environment.
            </p>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-zinc-400 mb-1">
              Swagger JSON Path
            </label>
            <div className="w-full bg-zinc-950 border border-zinc-800 rounded focus-within:border-zinc-600 transition h-8 flex items-center">
              <VariableInput
                value={swaggerPath}
                onChange={setSwaggerPath}
                variables={activeVariables}
                disabled={loading}
                placeholder="openapi.json or swagger/doc.json"
                className="w-full h-full"
              />
            </div>
            <div className="mt-1 text-[10px] text-zinc-500 font-mono space-y-0.5">
              <div className="truncate">
                <span className="font-sans text-zinc-400 mr-1">Spec URL:</span>
                <span className="text-zinc-300">{fullSwaggerUrl || '—'}</span>
              </div>
              {fullSwaggerUrl.includes('{{') && resolvedPreviewUrl && resolvedPreviewUrl !== fullSwaggerUrl && (
                <div className="truncate">
                  <span className="font-sans text-zinc-400 mr-1">Active Env:</span>
                  <span className="text-emerald-400/90">{resolvedPreviewUrl}</span>
                </div>
              )}
            </div>
          </div>

          <SpecAuthSection
            value={specAuth}
            onChange={setSpecAuth}
            inheritedAuth={resolveInheritedAuth(collection, [], null)}
            variables={activeVariables}
            disabled={loading}
            target="swagger"
          />
          {inheritBlocked && <p className="-mt-2 text-[10px] text-zinc-500">{inheritBlocked}</p>}
          {plaintextWarning && <p className="-mt-2 text-[10px] text-amber-400">{plaintextWarning}</p>}

          {loading && progressInfo && (
            <div className="py-1 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400">
                <span className="truncate pr-2">{progressInfo.message}</span>
                <span className="text-emerald-400 font-medium flex-shrink-0">{progressInfo.percent}%</span>
              </div>
              <div className="w-full bg-zinc-950 border border-zinc-800 rounded-full h-1.5 overflow-hidden">
                <div
                  className="bg-emerald-500 h-full rounded-full transition-all duration-200"
                  style={{ width: `${Math.max(5, Math.min(100, progressInfo.percent))}%` }}
                />
              </div>
            </div>
          )}

          {/* Footer */}
          <div className="pt-2 border-t border-zinc-800 flex justify-end gap-2">
            <button
              type="button"
              onClick={handleRequestClose}
              className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
            >
              {pendingSave ? 'Discard Settings & Close' : 'Cancel'}
            </button>
            {pendingSave && (
              <button
                type="button"
                onClick={handleRetrySave}
                disabled={retrying}
                className="bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-200 px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5"
              >
                <RefreshCw size={12} className={retrying ? 'animate-spin' : ''} />
                <span>Retry Saving Settings</span>
              </button>
            )}
            <button
              type="submit"
              disabled={loading || !!pendingSave || !!inheritBlocked || !baseUrl.trim() || !swaggerPath.trim() || !folderName.trim()}
              className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5"
            >
              {loading ? (
                <>
                  <RefreshCw size={12} className="animate-spin" />
                  <span>Generating...</span>
                </>
              ) : (
                <>
                  <FolderPlus size={12} />
                  <span>Generate Endpoints</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Stop Generation Confirmation Dialog */}
      {showCancelConfirm && (
        <div
          className="fixed inset-0 z-[60] bg-black/80 flex items-center justify-center p-4 font-sans overlay-backdrop-enter"
          onClick={() => setShowCancelConfirm(false)}
        >
          <div
            className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl p-4 space-y-3.5 overlay-modal-enter"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded bg-amber-950/60 border border-amber-800/60 text-amber-400 flex-shrink-0">
                <AlertTriangle size={16} />
              </div>
              <div className="space-y-1">
                <h3 className="text-xs font-semibold text-zinc-100">Stop Generating Swagger?</h3>
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  By stopping this operation, some endpoints that already generated will not be deleted.
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800/80">
              <button
                type="button"
                onClick={() => setShowCancelConfirm(false)}
                className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition"
              >
                Continue Generating
              </button>
              <button
                type="button"
                onClick={() => {
                  abortRef.current.aborted = true;
                  setShowCancelConfirm(false);
                  setLoading(false);
                  queryClient.invalidateQueries({ queryKey: ['folders', collectionId] });
                  queryClient.invalidateQueries({ queryKey: ['endpoints', collectionId] });
                  queryClient.invalidateQueries({ queryKey: ['collections'] });
                  onClose();
                }}
                className="px-3 py-1.5 rounded text-xs bg-red-600 hover:bg-red-500 text-white font-medium transition"
              >
                Stop & Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
