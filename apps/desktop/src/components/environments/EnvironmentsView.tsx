import React, { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import type { Environment, VariableResponse } from '@api-lab/api-types';
import {
  X,
  Plus,
  Trash2,
  Eye,
  EyeOff,
  Lock,
  Edit2,
  Check,
  Copy,
  Search,
  Layers,
  CircleDot,
  Download,
  Upload,
  Rows3,
  FileText,
  RotateCcw,
} from 'lucide-react';
import {
  duplicateEnvironment,
  duplicateStatusFor,
  partialDuplicateStatus,
  type DuplicateStatus,
  filterVariables,
  validateEnvironmentName,
  serializeVariablesToBulkText,
  parseBulkVariables,
  diffBulkVariables,
  serializeLocalValuesToBulkText,
  diffBulkLocalValues,
  resolveLocalEdit,
} from '../../utils/environmentManager';
import { hasLocalValue } from '../../utils/variableResolution';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';
import { InfoTip } from '../common/InfoTip';

const inputCls =
  'bg-zinc-950 border border-zinc-800 rounded-[3px] px-2 py-1 text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-600';
const iconBtnCls =
  'p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition disabled:opacity-40';
const barBtnCls =
  'flex flex-shrink-0 items-center gap-1.5 h-6 px-2 rounded-[3px] text-xs text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 transition disabled:opacity-40';

type BulkScope = 'shared' | 'local';

const LOCAL_VALUE_HELP = (
  <>
    <span className="block font-semibold text-zinc-100 mb-1">Local value</span>
    Your private value for this variable. It is saved to your account on the server and is
    never shared with teammates. When set, your requests use it instead of the shared value;
    leave it empty to use the shared value. Scripts (<span className="font-mono">pm.environment.set</span>)
    write here.
  </>
);

/** Plain or masked value text with an optional eye toggle (sensitive variables). */
const ValueText: React.FC<{
  value: string;
  sensitive: boolean;
  shown: boolean;
  onToggle: () => void;
  dim?: boolean;
}> = ({ value, sensitive, shown, onToggle, dim }) => (
  <div className="flex items-center gap-2 min-w-0">
    {sensitive && !shown ? (
      <span className="text-zinc-600 tracking-wider select-none">••••••••••••</span>
    ) : value === '' ? (
      <span className="text-zinc-500 select-none">""</span>
    ) : (
      <span className={`truncate select-text ${dim ? 'text-zinc-500' : ''}`} title={value}>
        {value}
      </span>
    )}
    {sensitive && (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
        className="text-zinc-500 hover:text-zinc-300 flex-shrink-0"
        title={shown ? 'Hide value' : 'Show value'}
      >
        {shown ? <EyeOff size={12} /> : <Eye size={12} />}
      </button>
    )}
  </div>
);

/** Text input that masks itself for sensitive variables and offers an eye toggle. */
const SecretInput: React.FC<{
  value: string;
  onChange: (v: string) => void;
  sensitive: boolean;
  shown: boolean;
  onToggle: () => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  ariaLabel?: string;
}> = ({ value, onChange, sensitive, shown, onToggle, onKeyDown, onBlur, placeholder, autoFocus, ariaLabel }) => (
  <div className="relative flex items-center">
    <input
      type={sensitive && !shown ? 'password' : 'text'}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      placeholder={placeholder}
      autoFocus={autoFocus}
      aria-label={ariaLabel}
      className={`${inputCls} w-full font-mono pr-7`}
    />
    {sensitive && (
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggle}
        className="absolute right-1.5 text-zinc-500 hover:text-zinc-300"
        title={shown ? 'Hide value' : 'Show value'}
      >
        {shown ? <EyeOff size={12} /> : <Eye size={12} />}
      </button>
    )}
  </div>
);

/**
 * Environments & Variables as a full-height workbench tab: environment rail on
 * the left, a single-row command bar and an edge-to-edge variables grid (or a
 * bulk `KEY=value` editor) on the right.
 */
export const EnvironmentsView: React.FC = () => {
  const queryClient = useQueryClient();
  const {
    activeWorkspaceId,
    activeEnvironmentId,
    setActiveEnvironmentId,
    environmentsFocusId,
    clearEnvironmentsFocus,
    setImportModalOpen,
    setExportTarget,
  } = useAppStore(
    useShallow((s) => ({
      activeWorkspaceId: s.activeWorkspaceId,
      activeEnvironmentId: s.activeEnvironmentId,
      setActiveEnvironmentId: s.setActiveEnvironmentId,
      environmentsFocusId: s.environmentsFocusId,
      clearEnvironmentsFocus: s.clearEnvironmentsFocus,
      setImportModalOpen: s.setImportModalOpen,
      setExportTarget: s.setExportTarget,
    }))
  );

  const [selectedEnvId, setSelectedEnvId] = useState<string | null>(null);
  const [envFilter, setEnvFilter] = useState('');
  const [newEnvName, setNewEnvName] = useState('');
  const [showAddEnv, setShowAddEnv] = useState(false);

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  // Shown next to Duplicate of the environment it is about: the new copy after a partial copy,
  // the source after a failed duplicate.
  const [duplicateStatus, setDuplicateStatus] = useState<DuplicateStatus | null>(null);

  const [varSearchQuery, setVarSearchQuery] = useState('');
  const [mode, setMode] = useState<'table' | 'bulk'>('table');
  const [bulkScope, setBulkScope] = useState<BulkScope>('shared');
  const [bulkText, setBulkText] = useState<Record<BulkScope, string>>({ shared: '', local: '' });
  const [bulkErrors, setBulkErrors] = useState<string[]>([]);

  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [newLocal, setNewLocal] = useState('');
  const [newSensitive, setNewSensitive] = useState(false);
  const [showNewVal, setShowNewVal] = useState(false);
  const [showNewLocal, setShowNewLocal] = useState(false);
  // Reveal state for masked cells, keyed `${id}:shared` / `${id}:local`.
  const [showMasked, setShowMasked] = useState<Record<string, boolean>>({});

  const [editingVarId, setEditingVarId] = useState<string | null>(null);
  const [editKey, setEditKey] = useState('');
  const [editVal, setEditVal] = useState('');
  const [editLocal, setEditLocal] = useState('');
  const [editSensitive, setEditSensitive] = useState(false);
  const [showEditVal, setShowEditVal] = useState(false);
  const [showEditLocal, setShowEditLocal] = useState(false);

  // Single-cell editor for the Local value column (click a cell to edit just that).
  const [localCellId, setLocalCellId] = useState<string | null>(null);
  const [localCellValue, setLocalCellValue] = useState('');
  const [showLocalCell, setShowLocalCell] = useState(false);

  const [envToDelete, setEnvToDelete] = useState<{ id: string; name: string } | null>(null);

  const { data: environments = [] } = useQuery<Environment[]>({
    queryKey: ['environments', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest(`/workspaces/${activeWorkspaceId}/environments`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId,
  });

  // Honour a one-shot "open on this environment" request (e.g. from the env dropdown).
  useEffect(() => {
    if (environmentsFocusId && environments.some((e) => e.id === environmentsFocusId)) {
      setSelectedEnvId(environmentsFocusId);
      clearEnvironmentsFocus();
    }
  }, [environmentsFocusId, environments, clearEnvironmentsFocus]);

  // Keep a valid selection: active env first, otherwise the first one.
  useEffect(() => {
    if (environments.length === 0) {
      if (selectedEnvId) setSelectedEnvId(null);
      return;
    }
    if (!selectedEnvId || !environments.some((e) => e.id === selectedEnvId)) {
      const preferred =
        environments.find((e) => e.id === environmentsFocusId) ??
        environments.find((e) => e.id === activeEnvironmentId) ??
        environments[0];
      setSelectedEnvId(preferred.id);
    }
  }, [environments, selectedEnvId, activeEnvironmentId, environmentsFocusId]);

  // Reset per-environment UI when the selection changes.
  useEffect(() => {
    setRenaming(false);
    setRenameError(null);
    setEditingVarId(null);
    setLocalCellId(null);
    setMode('table');
    setBulkErrors([]);
  }, [selectedEnvId]);

  const { data: variables = [], isLoading: varsLoading } = useQuery<VariableResponse[]>({
    queryKey: ['variables', selectedEnvId],
    queryFn: () =>
      selectedEnvId ? apiRequest(`/environments/${selectedEnvId}/variables`) : Promise.resolve([]),
    enabled: !!selectedEnvId,
  });

  const selectedEnvironment = environments.find((e) => e.id === selectedEnvId);
  const duplicateMessage = duplicateStatusFor(duplicateStatus, selectedEnvironment?.id, activeWorkspaceId);
  const visibleEnvs = useMemo(() => {
    const q = envFilter.trim().toLowerCase();
    return q ? environments.filter((e) => e.name.toLowerCase().includes(q)) : environments;
  }, [environments, envFilter]);

  const invalidateEnvs = () =>
    queryClient.invalidateQueries({ queryKey: ['environments', activeWorkspaceId] });
  const invalidateVars = () => queryClient.invalidateQueries({ queryKey: ['variables', selectedEnvId] });

  const createEnvMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest<Environment>(`/workspaces/${activeWorkspaceId}/environments`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
    onSuccess: (data) => {
      invalidateEnvs();
      setSelectedEnvId(data.id);
      setNewEnvName('');
      setShowAddEnv(false);
    },
  });

  const renameEnvMutation = useMutation({
    mutationFn: (payload: { id: string; name: string }) =>
      apiRequest<Environment>(`/environments/${payload.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: payload.name.trim() }),
      }),
    onSuccess: () => {
      invalidateEnvs();
      setRenaming(false);
      setRenameError(null);
    },
    onError: (err: any) => setRenameError(err?.message || 'Failed to rename environment'),
  });

  // The workspace travels with the operation: a switch while it runs must not re-label its result.
  const duplicateEnvMutation = useMutation({
    mutationFn: async ({ env, workspaceId }: { env: Environment; workspaceId: string }) => {
      const currentVars =
        queryClient.getQueryData<VariableResponse[]>(['variables', env.id]) ||
        (await apiRequest<VariableResponse[]>(`/environments/${env.id}/variables`));
      return duplicateEnvironment(env, currentVars, workspaceId, {
        post: (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
      });
    },
    onMutate: () => setDuplicateStatus(null),
    onSuccess: (result, { env, workspaceId }) => {
      // The copy exists even when some variables failed: show it, and say what is missing.
      invalidateEnvs();
      setSelectedEnvId(result.newEnvironment.id);
      setDuplicateStatus(partialDuplicateStatus(env.name, result, workspaceId));
    },
    onError: (err: any, { env, workspaceId }) =>
      setDuplicateStatus({
        workspaceId,
        environmentId: env.id,
        message: err?.message || 'Failed to duplicate environment',
      }),
  });

  const deleteEnvMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/environments/${id}`, { method: 'DELETE' }),
    onSuccess: (_, id) => {
      invalidateEnvs();
      if (activeEnvironmentId === id) setActiveEnvironmentId(null);
      setSelectedEnvId(null);
      setEnvToDelete(null);
    },
  });

  const addVarMutation = useMutation({
    mutationFn: () =>
      apiRequest(`/environments/${selectedEnvId}/variables`, {
        method: 'POST',
        body: JSON.stringify({
          key: newKey.trim(),
          value: newVal,
          is_sensitive: newSensitive,
          // Empty local input = no override.
          ...(newLocal !== '' ? { local_value: newLocal } : {}),
        }),
      }),
    onSuccess: () => {
      invalidateVars();
      setNewKey('');
      setNewVal('');
      setNewLocal('');
      setNewSensitive(false);
      setShowNewVal(false);
      setShowNewLocal(false);
    },
  });

  const deleteVarMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/variables/${id}`, { method: 'DELETE' }),
    onSuccess: invalidateVars,
  });

  const setLocalValue = (id: string, value: string) =>
    apiRequest(`/variables/${id}/local-value`, { method: 'PUT', body: JSON.stringify({ value }) });
  const clearLocalValue = (id: string) => apiRequest(`/variables/${id}/local-value`, { method: 'DELETE' });

  const updateVarMutation = useMutation({
    mutationFn: async (payload: {
      original: VariableResponse;
      key: string;
      value: string;
      is_sensitive: boolean;
      localInput: string;
    }) => {
      const { original } = payload;
      const sharedChanged =
        payload.key.trim() !== original.key ||
        payload.value !== original.value ||
        payload.is_sensitive !== original.is_sensitive;
      if (sharedChanged) {
        await apiRequest(`/variables/${original.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            key: payload.key.trim(),
            value: payload.value,
            is_sensitive: payload.is_sensitive,
          }),
        });
      }
      const local = resolveLocalEdit(original.local_value, payload.localInput);
      if (local.action === 'set') await setLocalValue(original.id, local.value);
      else if (local.action === 'clear') await clearLocalValue(original.id);
    },
    onSettled: invalidateVars,
    onSuccess: () => {
      setEditingVarId(null);
      setShowEditVal(false);
      setShowEditLocal(false);
    },
  });

  const localCellMutation = useMutation({
    mutationFn: async (payload: { original: VariableResponse; input: string }) => {
      const local = resolveLocalEdit(payload.original.local_value, payload.input);
      if (local.action === 'set') await setLocalValue(payload.original.id, local.value);
      else if (local.action === 'clear') await clearLocalValue(payload.original.id);
    },
    onSettled: invalidateVars,
    onSuccess: () => {
      setLocalCellId(null);
      setShowLocalCell(false);
    },
  });

  const resetLocalMutation = useMutation({
    mutationFn: (id: string) => clearLocalValue(id),
    onSettled: invalidateVars,
  });

  const applyBulkMutation = useMutation({
    mutationFn: async ({
      diff,
      localEntries,
    }: {
      diff: ReturnType<typeof diffBulkVariables>;
      localEntries: Array<{ key: string; value: string }> | null;
    }) => {
      for (const id of diff.remove) {
        await apiRequest(`/variables/${id}`, { method: 'DELETE' });
      }
      for (const u of diff.update) {
        await apiRequest(`/variables/${u.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ key: u.key, value: u.value, is_sensitive: false }),
        });
      }
      for (const c of diff.create) {
        await apiRequest(`/environments/${selectedEnvId}/variables`, {
          method: 'POST',
          body: JSON.stringify({ key: c.key, value: c.value, is_sensitive: false }),
        });
      }
      if (!localEntries) return;
      // Diff local values against the fresh list so keys created above get their ids.
      const fresh = await apiRequest<VariableResponse[]>(`/environments/${selectedEnvId}/variables`);
      const local = diffBulkLocalValues(fresh, localEntries);
      for (const id of local.clear) await clearLocalValue(id);
      for (const s of local.set) await setLocalValue(s.id, s.value);
      for (const c of local.createWithLocal) {
        await apiRequest(`/environments/${selectedEnvId}/variables`, {
          method: 'POST',
          body: JSON.stringify({ key: c.key, value: '', is_sensitive: false, local_value: c.value }),
        });
      }
    },
    onSettled: invalidateVars,
    onSuccess: () => {
      setMode('table');
      setBulkErrors([]);
    },
    onError: (err: any) => setBulkErrors([err?.message || 'Failed to apply changes']),
  });

  function startEditingVar(v: VariableResponse) {
    setLocalCellId(null);
    setEditingVarId(v.id);
    setEditKey(v.key);
    setEditVal(v.value);
    setEditLocal(v.local_value ?? '');
    setEditSensitive(v.is_sensitive);
    setShowEditVal(false);
    setShowEditLocal(false);
  }

  function saveEditVar(v: VariableResponse) {
    if (!editKey.trim()) return;
    updateVarMutation.mutate({
      original: v,
      key: editKey.trim(),
      value: editVal,
      is_sensitive: editSensitive,
      localInput: editLocal,
    });
  }

  function startLocalCell(v: VariableResponse) {
    if (editingVarId) return;
    setLocalCellId(v.id);
    setLocalCellValue(v.local_value ?? '');
    setShowLocalCell(false);
  }

  function saveLocalCell(v: VariableResponse) {
    localCellMutation.mutate({ original: v, input: localCellValue });
  }

  const toggleMasked = (key: string) => setShowMasked((prev) => ({ ...prev, [key]: !prev[key] }));

  function startRename() {
    if (!selectedEnvironment) return;
    setRenameValue(selectedEnvironment.name);
    setRenameError(null);
    setRenaming(true);
  }

  function saveRename() {
    if (!selectedEnvironment) return;
    const v = validateEnvironmentName(renameValue);
    if (!v.valid) {
      setRenameError(v.error || 'Invalid name');
      return;
    }
    renameEnvMutation.mutate({ id: selectedEnvironment.id, name: renameValue.trim() });
  }

  const initialBulkText = useMemo(
    () => ({
      shared: serializeVariablesToBulkText(variables),
      local: serializeLocalValuesToBulkText(variables),
    }),
    [variables]
  );

  function enterBulkMode() {
    setBulkText(initialBulkText);
    setBulkErrors([]);
    setEditingVarId(null);
    setLocalCellId(null);
    setMode('bulk');
  }

  const sensitiveConflict = (k: string) => `"${k}" is a sensitive variable — edit it in the table instead`;

  /** Parses both scopes; returns errors, or the shared diff plus local entries to apply. */
  function planBulk() {
    const shared = parseBulkVariables(bulkText.shared);
    const local = parseBulkVariables(bulkText.local);
    const errors = [
      ...shared.errors.map((e) => `Shared · ${e}`),
      ...local.errors.map((e) => `Local · ${e}`),
    ];
    if (errors.length > 0) return { errors };
    const diff = diffBulkVariables(variables, shared.entries);
    const localDiff = diffBulkLocalValues(variables, local.entries);
    const conflicts = [
      ...diff.conflicts.map((k) => `Shared · ${sensitiveConflict(k)}`),
      ...localDiff.conflicts.map((k) => `Local · ${sensitiveConflict(k)}`),
    ];
    if (conflicts.length > 0) return { errors: conflicts };
    const localChanged = bulkText.local !== initialBulkText.local;
    const sharedKeys = new Set(shared.entries.map((e) => e.key));
    return {
      errors: [] as string[],
      diff,
      localEntries: localChanged ? local.entries : null,
      localChanges: localChanged
        ? localDiff.set.length + localDiff.clear.length + localDiff.createWithLocal.length
        : 0,
      newSharedKeysFromLocal: localChanged
        ? localDiff.createWithLocal.filter((c) => !sharedKeys.has(c.key)).length
        : 0,
    };
  }

  const bulkPlan = mode === 'bulk' ? planBulk() : null;

  function applyBulk() {
    const plan = planBulk();
    if (plan.errors.length > 0 || !plan.diff) {
      setBulkErrors(plan.errors);
      return;
    }
    const { diff, localEntries, localChanges } = plan;
    if (diff.create.length + diff.update.length + diff.remove.length + (localChanges ?? 0) === 0) {
      setMode('table');
      return;
    }
    applyBulkMutation.mutate({ diff, localEntries: localEntries ?? null });
  }

  const filteredVars = filterVariables(variables, varSearchQuery);
  const sensitiveCount = variables.filter((v) => v.is_sensitive).length;
  const localCount = variables.filter((v) => hasLocalValue(v)).length;
  const sensitiveWithLocal = variables.filter((v) => v.is_sensitive && hasLocalValue(v)).length;
  const isActiveEnv = !!selectedEnvironment && selectedEnvironment.id === activeEnvironmentId;

  if (!activeWorkspaceId) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-zinc-500 select-none">
        Select a workspace to manage its environments.
      </div>
    );
  }

  return (
    <div className="flex-1 flex min-h-0 bg-zinc-950 text-zinc-100 font-sans">
      {/* Environment rail */}
      <aside className="w-64 flex-shrink-0 border-r border-zinc-800/80 flex flex-col min-h-0">
        <div className="h-10 flex items-center justify-between pl-3 pr-1.5 border-b border-zinc-800/80 select-none">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Environments
            <span className="ml-1.5 font-mono text-zinc-600">{environments.length}</span>
          </span>
          <div className="flex items-center">
            <button
              type="button"
              onClick={() => setImportModalOpen(true)}
              className={barBtnCls}
              title="Import environments"
            >
              <Download size={13} />
              <span>Import</span>
            </button>
            <button
              type="button"
              onClick={() => setShowAddEnv((v) => !v)}
              className={barBtnCls}
              title="New environment"
            >
              <Plus size={13} />
              <span>New</span>
            </button>
          </div>
        </div>

        <div className="px-2 py-1.5 border-b border-zinc-800/80">
          <div className="relative flex items-center">
            <Search size={12} className="absolute left-2 text-zinc-500 pointer-events-none" />
            <input
              type="text"
              value={envFilter}
              onChange={(e) => setEnvFilter(e.target.value)}
              placeholder="Filter environments"
              className={`${inputCls} w-full pl-6`}
            />
          </div>
        </div>

        {showAddEnv && (
          <div className="flex items-center gap-1 px-2 py-1.5 border-b border-zinc-800/80 bg-zinc-900/50">
            <input
              type="text"
              value={newEnvName}
              onChange={(e) => setNewEnvName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newEnvName.trim()) createEnvMutation.mutate(newEnvName.trim());
                else if (e.key === 'Escape') setShowAddEnv(false);
              }}
              placeholder="e.g. STAGING"
              autoFocus
              className={`${inputCls} flex-1 min-w-0`}
            />
            <button
              type="button"
              onClick={() => newEnvName.trim() && createEnvMutation.mutate(newEnvName.trim())}
              disabled={!newEnvName.trim() || createEnvMutation.isPending}
              className="h-6 px-2 rounded-[3px] bg-primary hover:bg-primary-hover disabled:opacity-50 text-xs font-semibold text-white transition"
            >
              Add
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto py-1">
          {visibleEnvs.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-zinc-600 select-none">
              {environments.length === 0 ? 'No environments yet.' : 'No matches.'}
            </div>
          ) : (
            visibleEnvs.map((env) => {
              const isSelected = env.id === selectedEnvId;
              const isActive = env.id === activeEnvironmentId;
              return (
                <button
                  type="button"
                  key={env.id}
                  onClick={() => setSelectedEnvId(env.id)}
                  onDoubleClick={() => {
                    setSelectedEnvId(env.id);
                    setRenameValue(env.name);
                    setRenameError(null);
                    setRenaming(true);
                  }}
                  className={`w-full h-8 flex items-center gap-2 px-3 text-xs text-left transition ${
                    isSelected
                      ? 'bg-zinc-900 text-zinc-100 font-medium'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50'
                  }`}
                  title={isActive ? `${env.name} (active)` : env.name}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                      isActive ? 'bg-emerald-400' : 'bg-transparent'
                    }`}
                  />
                  <span className="truncate flex-1">{env.name}</span>
                  {env.is_default && (
                    <span className="text-[9px] uppercase font-mono text-zinc-500">default</span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="px-3 py-2 border-t border-zinc-800/80 text-[10px] leading-relaxed text-zinc-500 select-none">
          Sensitive values are encrypted at rest with AES-GCM. Local values are private to you.
        </div>
      </aside>

      {/* Variables */}
      <section className="flex-1 flex flex-col min-w-0 min-h-0">
        {!selectedEnvironment ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-xs text-zinc-500 select-none">
            <Layers size={22} className="text-zinc-700" />
            <span>Create an environment to start adding variables.</span>
          </div>
        ) : (
          <>
            {/* Command bar */}
            <div className="h-10 flex items-center gap-1 px-3 border-b border-zinc-800/80 flex-shrink-0">
              {renaming ? (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveRename();
                      else if (e.key === 'Escape') setRenaming(false);
                    }}
                    autoFocus
                    className={`${inputCls} w-56 font-medium`}
                  />
                  <button
                    type="button"
                    onClick={saveRename}
                    disabled={renameEnvMutation.isPending}
                    className="p-1 text-emerald-400 hover:text-emerald-300"
                    title="Save name"
                  >
                    <Check size={13} />
                  </button>
                  <button type="button" onClick={() => setRenaming(false)} className={iconBtnCls} title="Cancel">
                    <X size={13} />
                  </button>
                  {renameError && <span className="text-[11px] text-red-400 ml-1">{renameError}</span>}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={startRename}
                  className="group flex items-center gap-1.5 h-6 px-1.5 -ml-1.5 rounded-[3px] hover:bg-zinc-900 text-sm font-semibold text-zinc-100"
                  title="Rename environment"
                >
                  <span className="truncate max-w-[260px]">{selectedEnvironment.name}</span>
                  <Edit2 size={11} className="text-zinc-600 group-hover:text-zinc-400" />
                </button>
              )}

              <span className="text-[11px] text-zinc-500 font-mono ml-1 select-none truncate min-w-0">
                {variables.length} var{variables.length === 1 ? '' : 's'}
                {localCount > 0 && ` · ${localCount} local`}
                {sensitiveCount > 0 && ` · ${sensitiveCount} encrypted`}
              </span>

              <div className="w-px h-4 flex-shrink-0 bg-zinc-800 mx-2" />

              {isActiveEnv ? (
                <span className="flex items-center gap-1.5 h-6 px-2 text-xs text-emerald-400 select-none">
                  <CircleDot size={12} />
                  Active
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setActiveEnvironmentId(selectedEnvironment.id)}
                  className={barBtnCls}
                  title="Use this environment for requests"
                >
                  <CircleDot size={12} />
                  Set active
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  activeWorkspaceId && duplicateEnvMutation.mutate({ env: selectedEnvironment, workspaceId: activeWorkspaceId })
                }
                disabled={duplicateEnvMutation.isPending}
                className={barBtnCls}
                title="Duplicate environment with all variables"
              >
                <Copy size={12} />
                Duplicate
              </button>
              <button
                type="button"
                onClick={() =>
                  setExportTarget({ kind: 'environment', id: selectedEnvironment.id, name: selectedEnvironment.name })
                }
                className={barBtnCls}
                title="Save the variables to a file"
              >
                <Upload size={12} />
                Export
              </button>
              {duplicateMessage && (
                <span className="text-[11px] text-red-400 truncate max-w-[320px]" title={duplicateMessage}>
                  {duplicateMessage}
                </span>
              )}
              <button
                type="button"
                onClick={() => setEnvToDelete({ id: selectedEnvironment.id, name: selectedEnvironment.name })}
                className={`${barBtnCls} hover:text-red-400`}
                title="Delete environment"
              >
                <Trash2 size={12} />
                Delete
              </button>

              <div className="flex-1" />

              {mode === 'table' && (
                <div className="relative flex items-center w-56 min-w-24 shrink-[100]">
                  <Search size={12} className="absolute left-2 text-zinc-500 pointer-events-none" />
                  <input
                    type="text"
                    value={varSearchQuery}
                    onChange={(e) => setVarSearchQuery(e.target.value)}
                    placeholder="Filter variables"
                    className={`${inputCls} w-full pl-6 pr-6`}
                  />
                  {varSearchQuery && (
                    <button
                      type="button"
                      onClick={() => setVarSearchQuery('')}
                      className="absolute right-1.5 text-zinc-500 hover:text-zinc-300"
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              )}

              <div className="flex flex-shrink-0 items-center ml-2 border border-zinc-800 rounded-[3px] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setMode('table')}
                  className={`flex items-center gap-1 h-6 px-2 text-xs transition ${
                    mode === 'table' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                  title="Table view"
                >
                  <Rows3 size={12} />
                  Table
                </button>
                <button
                  type="button"
                  onClick={() => (mode === 'bulk' ? undefined : enterBulkMode())}
                  className={`flex items-center gap-1 h-6 px-2 text-xs border-l border-zinc-800 transition ${
                    mode === 'bulk' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                  title="Edit plain shared or local values as KEY=value text"
                >
                  <FileText size={12} />
                  Bulk edit
                </button>
              </div>
            </div>

            {mode === 'bulk' ? (
              <div className="flex-1 flex flex-col min-h-0">
                {/* Scope bar: sits right under the Table / Bulk edit toggle so it is seen first. */}
                <div className="h-9 flex items-center gap-3 px-3 border-b border-zinc-800/80 flex-shrink-0">
                  <span className="flex-1 min-w-0 truncate text-[11px] text-zinc-500 select-none">
                    {bulkScope === 'shared'
                      ? 'Editing shared values: visible to everyone in this workspace.'
                      : 'Editing your local values: private to you, override the shared value.'}
                  </span>
                  <div
                    className="flex items-center border border-zinc-800 rounded-[3px] overflow-hidden flex-shrink-0"
                    role="tablist"
                    aria-label="Bulk edit scope"
                  >
                    {(['shared', 'local'] as const).map((scope) => (
                      <button
                        key={scope}
                        type="button"
                        role="tab"
                        aria-selected={bulkScope === scope}
                        onClick={() => setBulkScope(scope)}
                        className={`h-6 px-2 text-xs transition ${scope === 'local' ? 'border-l border-zinc-800' : ''} ${
                          bulkScope === scope ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {scope === 'shared' ? 'Shared' : 'Local'}
                        {bulkText[scope] !== initialBulkText[scope] && (
                          <span className="ml-1 text-primary" aria-label="edited">•</span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  value={bulkText[bulkScope]}
                  onChange={(e) => {
                    const text = e.target.value;
                    setBulkText((prev) => ({ ...prev, [bulkScope]: text }));
                  }}
                  spellCheck={false}
                  aria-label={bulkScope === 'shared' ? 'Shared values' : 'My local values'}
                  placeholder={
                    bulkScope === 'shared'
                      ? 'BASE_URL=https://api.example.com\nTIMEOUT_MS=5000'
                      : 'ACCESS_TOKEN=my-own-token\nCLIENT_EMAIL=me@example.com'
                  }
                  className="flex-1 min-h-0 w-full resize-none bg-zinc-950 px-4 py-3 font-mono text-xs leading-5 text-zinc-100 placeholder-zinc-700 focus:outline-none"
                />
                <div className="flex items-start gap-3 px-3 py-2 border-t border-zinc-800/80 flex-shrink-0">
                  <div className="flex-1 min-w-0 text-[11px] leading-relaxed">
                    {bulkErrors.length > 0 ? (
                      <ul className="text-red-400 space-y-0.5 max-h-20 overflow-y-auto">
                        {bulkErrors.map((err) => (
                          <li key={err}>{err}</li>
                        ))}
                      </ul>
                    ) : bulkScope === 'shared' ? (
                      <span className="text-zinc-500">
                        One <span className="font-mono text-zinc-400">KEY=value</span> per line; lines
                        starting with <span className="font-mono text-zinc-400">#</span> are ignored.
                        Removing a line deletes that variable for everyone.
                        {sensitiveCount > 0 &&
                          ` ${sensitiveCount} sensitive variable${
                            sensitiveCount === 1 ? ' is' : 's are'
                          } hidden here and left unchanged.`}
                      </span>
                    ) : (
                      <span className="text-zinc-500">
                        Your private values, one <span className="font-mono text-zinc-400">KEY=value</span>{' '}
                        per line. Removing a line clears your local value; the variable stays.
                        {bulkPlan && 'newSharedKeysFromLocal' in bulkPlan && (bulkPlan.newSharedKeysFromLocal ?? 0) > 0 && (
                          <span className="text-amber-400/90">
                            {` ${bulkPlan.newSharedKeysFromLocal} new key${
                              bulkPlan.newSharedKeysFromLocal === 1 ? '' : 's'
                            } will be added to the environment for everyone, with an empty shared value.`}
                          </span>
                        )}
                        {sensitiveWithLocal > 0 &&
                          ` ${sensitiveWithLocal} sensitive local value${
                            sensitiveWithLocal === 1 ? ' is' : 's are'
                          } hidden here and left unchanged.`}
                      </span>
                    )}
                  </div>
                  <button type="button" onClick={() => setMode('table')} className={barBtnCls}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={applyBulk}
                    disabled={applyBulkMutation.isPending}
                    className="h-6 px-3 rounded-[3px] bg-primary hover:bg-primary-hover disabled:opacity-50 text-xs font-semibold text-white transition"
                  >
                    {applyBulkMutation.isPending ? 'Applying…' : 'Apply'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex-1 overflow-auto min-h-0">
                <table className="w-full text-xs border-collapse table-fixed">
                  <colgroup>
                    <col className="w-[24%]" />
                    <col />
                    <col />
                    <col className="w-28" />
                    <col className="w-20" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-zinc-950">
                    <tr className="text-[10px] uppercase tracking-wider text-zinc-500 select-none">
                      <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80">Key</th>
                      <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80">Shared value</th>
                      <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80">
                        <span className="inline-flex items-center gap-1">
                          Local value
                          <InfoTip label="About local values">{LOCAL_VALUE_HELP}</InfoTip>
                        </span>
                      </th>
                      <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80">Sensitive</th>
                      <th className="border-b border-zinc-800/80" />
                    </tr>
                  </thead>
                  <tbody>
                    {/* Add row */}
                    <tr className="bg-zinc-900/40 border-b border-zinc-800/80">
                      <td className="px-2 py-1">
                        <input
                          type="text"
                          value={newKey}
                          onChange={(e) => setNewKey(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newKey.trim()) addVarMutation.mutate();
                          }}
                          placeholder="NEW_VARIABLE"
                          aria-label="New variable key"
                          className={`${inputCls} w-full font-mono`}
                        />
                      </td>
                      <td className="px-2 py-1">
                        <SecretInput
                          value={newVal}
                          onChange={setNewVal}
                          sensitive={newSensitive}
                          shown={showNewVal}
                          onToggle={() => setShowNewVal((v) => !v)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newKey.trim()) addVarMutation.mutate();
                          }}
                          placeholder="shared value"
                          ariaLabel="New shared value"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <SecretInput
                          value={newLocal}
                          onChange={setNewLocal}
                          sensitive={newSensitive}
                          shown={showNewLocal}
                          onToggle={() => setShowNewLocal((v) => !v)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newKey.trim()) addVarMutation.mutate();
                          }}
                          placeholder="local value (optional)"
                          ariaLabel="New local value"
                        />
                      </td>
                      <td className="px-3 py-1">
                        <label
                          className="inline-flex items-center gap-1.5 cursor-pointer select-none text-zinc-400"
                          title="Encrypt shared and local values at rest with AES-GCM"
                        >
                          <input
                            type="checkbox"
                            checked={newSensitive}
                            onChange={(e) => {
                              setNewSensitive(e.target.checked);
                              if (!e.target.checked) {
                                setShowNewVal(false);
                                setShowNewLocal(false);
                              }
                            }}
                            className="rounded bg-zinc-900 border-zinc-700 text-primary focus:ring-0"
                          />
                          <Lock size={11} className={newSensitive ? 'text-amber-400' : 'text-zinc-600'} />
                        </label>
                      </td>
                      <td className="px-2 py-1 text-right">
                        <button
                          type="button"
                          onClick={() => newKey.trim() && addVarMutation.mutate()}
                          disabled={!newKey.trim() || addVarMutation.isPending}
                          className="inline-flex items-center gap-1 h-6 px-2 rounded-[3px] bg-primary hover:bg-primary-hover disabled:opacity-40 text-xs font-semibold text-white transition"
                        >
                          <Plus size={12} />
                          Add
                        </button>
                      </td>
                    </tr>

                    {filteredVars.map((v) =>
                      editingVarId === v.id ? (
                        <tr key={v.id} className="bg-zinc-900/70 border-b border-zinc-800/60">
                          <td className="px-2 py-1">
                            <input
                              type="text"
                              value={editKey}
                              onChange={(e) => setEditKey(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveEditVar(v);
                                else if (e.key === 'Escape') setEditingVarId(null);
                              }}
                              autoFocus
                              aria-label="Variable key"
                              className={`${inputCls} w-full font-mono`}
                            />
                          </td>
                          <td className="px-2 py-1">
                            <SecretInput
                              value={editVal}
                              onChange={setEditVal}
                              sensitive={editSensitive}
                              shown={showEditVal}
                              onToggle={() => setShowEditVal((x) => !x)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveEditVar(v);
                                else if (e.key === 'Escape') setEditingVarId(null);
                              }}
                              ariaLabel="Shared value"
                            />
                          </td>
                          <td className="px-2 py-1">
                            <SecretInput
                              value={editLocal}
                              onChange={setEditLocal}
                              sensitive={editSensitive}
                              shown={showEditLocal}
                              onToggle={() => setShowEditLocal((x) => !x)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveEditVar(v);
                                else if (e.key === 'Escape') setEditingVarId(null);
                              }}
                              placeholder="uses shared"
                              ariaLabel="Local value"
                            />
                          </td>
                          <td className="px-3 py-1">
                            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-zinc-400">
                              <input
                                type="checkbox"
                                checked={editSensitive}
                                onChange={(e) => {
                                  setEditSensitive(e.target.checked);
                                  if (!e.target.checked) {
                                    setShowEditVal(false);
                                    setShowEditLocal(false);
                                  }
                                }}
                                className="rounded bg-zinc-900 border-zinc-700 text-primary focus:ring-0"
                              />
                              <Lock size={11} className={editSensitive ? 'text-amber-400' : 'text-zinc-600'} />
                            </label>
                          </td>
                          <td className="px-2 py-1 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => saveEditVar(v)}
                              disabled={updateVarMutation.isPending}
                              className="p-1 rounded-[3px] text-emerald-400 hover:bg-zinc-800"
                              title="Save (Enter)"
                            >
                              <Check size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingVarId(null)}
                              className={iconBtnCls}
                              title="Cancel (Esc)"
                            >
                              <X size={13} />
                            </button>
                          </td>
                        </tr>
                      ) : (
                        <tr
                          key={v.id}
                          onDoubleClick={() => startEditingVar(v)}
                          className="group border-b border-zinc-800/50 hover:bg-zinc-900/50"
                        >
                          <td className="px-3 h-8 font-mono font-medium text-zinc-200 truncate" title={v.key}>
                            {v.key}
                          </td>
                          <td className="px-3 h-8 font-mono text-zinc-300">
                            <ValueText
                              value={v.value}
                              sensitive={v.is_sensitive}
                              shown={!!showMasked[`${v.id}:shared`]}
                              onToggle={() => toggleMasked(`${v.id}:shared`)}
                              dim={hasLocalValue(v)}
                            />
                          </td>
                          {localCellId === v.id ? (
                            <td className="px-2 py-1" onDoubleClick={(e) => e.stopPropagation()}>
                              <SecretInput
                                value={localCellValue}
                                onChange={setLocalCellValue}
                                sensitive={v.is_sensitive}
                                shown={showLocalCell}
                                onToggle={() => setShowLocalCell((x) => !x)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') saveLocalCell(v);
                                  else if (e.key === 'Escape') setLocalCellId(null);
                                }}
                                onBlur={() => !localCellMutation.isPending && setLocalCellId(null)}
                                placeholder="uses shared — Enter to save"
                                autoFocus
                                ariaLabel={`Local value for ${v.key}`}
                              />
                            </td>
                          ) : (
                            <td
                              className="px-3 h-8 font-mono text-zinc-200 cursor-text"
                              onClick={() => startLocalCell(v)}
                              title="Click to edit your local value"
                            >
                              {hasLocalValue(v) ? (
                                <div className="flex items-center gap-2 min-w-0">
                                  <span
                                    className="w-1.5 h-1.5 rounded-full bg-primary flex-shrink-0"
                                    aria-label="Overrides the shared value"
                                  />
                                  <div className="flex-1 min-w-0">
                                    <ValueText
                                      value={v.local_value ?? ''}
                                      sensitive={v.is_sensitive}
                                      shown={!!showMasked[`${v.id}:local`]}
                                      onToggle={() => toggleMasked(`${v.id}:local`)}
                                    />
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      resetLocalMutation.mutate(v.id);
                                    }}
                                    disabled={resetLocalMutation.isPending}
                                    className={`${iconBtnCls} opacity-0 group-hover:opacity-100 focus:opacity-100 flex-shrink-0`}
                                    title="Use shared value"
                                    aria-label={`Use shared value for ${v.key}`}
                                  >
                                    <RotateCcw size={11} />
                                  </button>
                                </div>
                              ) : (
                                <span className="text-zinc-600 select-none">uses shared</span>
                              )}
                            </td>
                          )}
                          <td className="px-3 h-8">
                            {v.is_sensitive ? (
                              <span className="inline-flex items-center gap-1 text-[11px] text-amber-400/90 select-none">
                                <Lock size={11} />
                                Encrypted
                              </span>
                            ) : (
                              <span className="text-zinc-700 select-none">—</span>
                            )}
                          </td>
                          <td className="px-2 h-8 text-right whitespace-nowrap">
                            <span className="opacity-0 group-hover:opacity-100 transition-opacity">
                              <button
                                type="button"
                                onClick={() => startEditingVar(v)}
                                className={iconBtnCls}
                                title="Edit (double-click row)"
                              >
                                <Edit2 size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => deleteVarMutation.mutate(v.id)}
                                className={`${iconBtnCls} hover:text-red-400`}
                                title="Delete variable"
                              >
                                <Trash2 size={12} />
                              </button>
                            </span>
                          </td>
                        </tr>
                      )
                    )}
                  </tbody>
                </table>

                {!varsLoading && filteredVars.length === 0 && (
                  <div className="py-12 text-center text-xs text-zinc-600 select-none">
                    {varSearchQuery
                      ? `No variables matching "${varSearchQuery}"`
                      : 'No variables yet — add one in the row above, or use Bulk edit to paste many.'}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      <ConfirmDeleteModal
        isOpen={!!envToDelete}
        type="environment"
        name={envToDelete?.name}
        isPending={deleteEnvMutation.isPending}
        onConfirm={async () => {
          if (envToDelete) await deleteEnvMutation.mutateAsync(envToDelete.id);
        }}
        onClose={() => setEnvToDelete(null)}
      />
    </div>
  );
};
