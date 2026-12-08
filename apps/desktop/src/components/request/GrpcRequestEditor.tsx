import React, { useState, useEffect, useRef } from 'react';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import {
  executeNativeGrpc,
  executeNativeGrpcStream,
  sendNativeGrpcStreamMessage,
  discoverNativeGrpcServices,
  generateNativeGrpcSamplePayload,
} from '../../api/native';
import type {
  Endpoint,
  GrpcExecutionRequest,
  GrpcServiceSummary,
  VariableResponse,
  Collection,
  CollectionFolder,
  HttpAuth,
  ScriptPriorities,
} from '@api-lab/api-types';
import {
  Save,
  RefreshCw,
  Wand2,
  ChevronDown,
  Radio,
  ArrowDownUp,
  ArrowLeftRight,
  Shield,
  Search,
  X,
  Settings,
  Lock,
} from 'lucide-react';
import { EndpointConflictAlert } from './EndpointConflictAlert';
import { useBreadcrumbContextMenu } from './useBreadcrumbContextMenu';
import { ConflictDiffModal } from './ConflictDiffModal';
import { JsonEditor } from '../common/JsonEditor';
import { VariableInput } from '../common/VariableInput';
import { LockedVariableText } from '../common/LockedVariableText';
import { Select } from '../common/Select';
import { FloatingPortal } from '../common/FloatingPortal';
import { resolveInheritedGrpcAddress, getFolderPath } from '../../utils/folderTree';
import { KeyValueTable } from '../common/KeyValueTable';
import { ScriptEditorPane, type ScriptSubTab } from './ScriptEditorPane';
import {
  withOriginalResponse,
  createScriptSendContext,
  type HookTestResult,
} from '../../utils/hookRunner';
import {
  loadScriptScope,
  preRequestBlockedMessage,
  runBeforeResponseChain,
  runPostResponseChain,
  runPreRequestChain,
} from '../../utils/scriptChainRunner';
import {
  getScriptPriorities,
  resolveScriptChains,
  withScriptPriorities,
} from '../../utils/scriptChain';
import { applyCollectionSettingsToGrpc } from '../../utils/collectionSettings';
import { syncEnvironmentVariables } from '../../utils/envSync';
import { shouldAutoDetectTls } from '../../utils/grpcReflectionGenerator';
import {
  filterGrpcServices,
  formatGrpcStreamTag,
  extractFieldsFromSamplePayload,
} from '../../utils/grpcSpecification';
import { buildGrpcSpecModel } from '../../utils/specCompletion';
import { EndpointSpecificationView } from '../common/EndpointSpecificationView';
import { getEffectiveEndpointConfig, isConfigDirty } from '../../utils/tabManager';
import { parseJsonWithComments } from '../../utils/jsonComments';
import {
  mergeFolderSettings,
  resolveInheritedAuth,
  getAuthHeaderRow,
} from '../../utils/folderSettings';
import { effectiveValue } from '../../utils/variableResolution';

function substituteVars(obj: any, vars: Record<string, string>): any {
  if (!obj || !vars) return obj;
  if (typeof obj === 'string') {
    return obj.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_, k) => vars[k] ?? vars[k.toLowerCase()] ?? vars[k.toUpperCase()] ?? `{{${k}}}`);
  }
  if (Array.isArray(obj)) return obj.map((i) => substituteVars(i, vars));
  if (typeof obj === 'object') {
    const res: any = {};
    for (const [k, v] of Object.entries(obj)) {
      res[k] = substituteVars(v, vars);
    }
    return res;
  }
  return obj;
}

export const GrpcRequestEditor: React.FC<{ endpoint: Endpoint }> = ({ endpoint }) => {
  const queryClient = useQueryClient();
  const {
    activeEnvironmentId,
    lastGrpcResponse,
    setLastGrpcResponse,
    isStreaming,
    activeStreamId,
    streamingEndpointId,
    setIsStreaming,
    addStreamMessage,
    clearStreamMessages,
    stopStreaming,
    setActiveEndpoint,
    setEndpointDraft,
    clearEndpointDraft,
    openFolderSettingsModal,
    openCollectionSettingsModal,
    setEndpointExecuting,
    setExecutedRequest,
  } = useAppStore();

  const [currentVersion, setCurrentVersion] = useState<number>(endpoint.version);
  const currentVersionRef = useRef<number>(endpoint.version);
  currentVersionRef.current = currentVersion;
  const isSavingRef = useRef(false);
  const pendingSaveRef = useRef(false);

  const [isEditingName, setIsEditingName] = useState(false);
  const [editNameValue, setEditNameValue] = useState(endpoint.name);
  useEffect(() => {
    setEditNameValue(endpoint.name);
  }, [endpoint.name]);

  const draft = useAppStore.getState().endpointDrafts[endpoint.id];
  const initialConfig = getEffectiveEndpointConfig(endpoint, draft);

  const [serverAddress, setServerAddress] = useState(
    initialConfig.server_address !== undefined ? initialConfig.server_address : 'localhost:50051'
  );
  const [useTls, setUseTls] = useState<boolean>(() => {
    if (initialConfig.use_tls !== undefined) return Boolean(initialConfig.use_tls);
    return shouldAutoDetectTls(initialConfig.server_address || 'localhost:50051');
  });
  const [explicitTlsToggled, setExplicitTlsToggled] = useState(false);
  const [selectedService, setSelectedService] = useState(initialConfig.service || '');
  const [selectedMethod, setSelectedMethod] = useState(initialConfig.method || '');

  // Options state
  const [authorityOverride, setAuthorityOverride] = useState(
    initialConfig.authority_override || ''
  );
  const [auth, setAuth] = useState<HttpAuth>(() => {
    return initialConfig.auth || { auth_type: 'inherit' };
  });
  const [timeoutSeconds, setTimeoutSeconds] = useState(
    initialConfig.timeout_seconds !== undefined ? String(initialConfig.timeout_seconds) : '30'
  );
  const [maxMsgSizeMb, setMaxMsgSizeMb] = useState(
    initialConfig.max_msg_size_mb !== undefined ? String(initialConfig.max_msg_size_mb) : '4'
  );

  // Subscribe reactively to active environment variables so edits/environment switches update immediately
  const { data: envVars = [] } = useQuery<VariableResponse[]>({
    queryKey: ['variables', activeEnvironmentId],
    queryFn: () =>
      activeEnvironmentId
        ? apiRequest<VariableResponse[]>(`/environments/${activeEnvironmentId}/variables`)
        : Promise.resolve([]),
    enabled: !!activeEnvironmentId,
  });

  const [hookVariableOverrides, setHookVariableOverrides] = useState<Record<string, string>>({});
  useEffect(() => {
    setHookVariableOverrides({});
  }, [activeEnvironmentId, envVars]);

  const activeVariables = React.useMemo(() => {
    const map: Record<string, string> = {};
    for (const v of envVars) {
      map[v.key] = effectiveValue(v);
    }
    Object.assign(map, hookVariableOverrides);
    return map;
  }, [envVars, hookVariableOverrides]);

  async function resolveVariables(): Promise<Record<string, string>> {
    const activeVars: Record<string, string> = {};
    if (activeEnvironmentId) {
      try {
        const fetched = await queryClient.fetchQuery({
          queryKey: ['variables', activeEnvironmentId],
          queryFn: () => apiRequest<VariableResponse[]>(`/environments/${activeEnvironmentId}/variables`),
          staleTime: 5_000,
        });
        for (const v of fetched) {
          activeVars[v.key] = effectiveValue(v);
        }
      } catch {
        const cachedVars = queryClient.getQueryData<VariableResponse[]>(['variables', activeEnvironmentId]);
        if (cachedVars) {
          for (const v of cachedVars) {
            activeVars[v.key] = effectiveValue(v);
          }
        }
      }
    }
    Object.assign(activeVars, hookVariableOverrides);
    return activeVars;
  }

  // Fetch parent collection for inherited settings
  const { data: collection } = useQuery<Collection>({
    queryKey: ['collection', endpoint.collection_id],
    queryFn: () => apiRequest<Collection>(`/collections/${endpoint.collection_id}`),
    enabled: !!endpoint.collection_id,
  });

  // Fetch folders of collection to compute reflection folder inheritance
  const { data: folders = [] } = useQuery<CollectionFolder[]>({
    queryKey: ['folders', endpoint.collection_id],
    queryFn: () => apiRequest<CollectionFolder[]>(`/collections/${endpoint.collection_id}/folders`),
    enabled: !!endpoint.collection_id,
  });

  const resolvedInheritedAuth = React.useMemo(() => {
    return resolveInheritedAuth(collection, folders, endpoint.folder_id);
  }, [collection, folders, endpoint.folder_id]);

  // Locked row in the Headers/Metadata tab for whatever auth this request sends
  // (inherited from a folder/collection, or set in this request's Auth tab).
  const authHeaderRow = React.useMemo(
    () => getAuthHeaderRow(auth, resolvedInheritedAuth, 'grpc', activeVariables),
    [auth, resolvedInheritedAuth, activeVariables]
  );

  const handleEditInheritedSource = React.useCallback(() => {
    if (!resolvedInheritedAuth) {
      if (endpoint.folder_id) {
        openFolderSettingsModal(endpoint.folder_id, endpoint.collection_id, 'auth');
      } else {
        openCollectionSettingsModal(endpoint.collection_id, 'auth');
      }
      return;
    }
    if (resolvedInheritedAuth.sourceType === 'folder') {
      openFolderSettingsModal(resolvedInheritedAuth.sourceId, endpoint.collection_id, 'auth');
    } else {
      openCollectionSettingsModal(endpoint.collection_id, 'auth');
    }
  }, [resolvedInheritedAuth, endpoint.folder_id, endpoint.collection_id, openFolderSettingsModal, openCollectionSettingsModal]);

  const inheritedInfo = resolveInheritedGrpcAddress(endpoint, folders, collection?.settings);
  const effectiveServerAddress = inheritedInfo.isInherited
    ? (inheritedInfo.inheritedAddress || '')
    : serverAddress;

  const folderPath = React.useMemo(() => {
    return getFolderPath(folders, endpoint.folder_id);
  }, [folders, endpoint.folder_id]);

  const breadcrumb = useBreadcrumbContextMenu({
    collectionId: endpoint.collection_id,
    collectionSettings: collection?.settings as Record<string, any> | undefined,
    folders,
    endpointFolderId: endpoint.folder_id,
  });

  const handleSaveRename = async () => {
    const trimmed = editNameValue.trim();
    setIsEditingName(false);
    if (!trimmed || trimmed === endpoint.name) {
      setEditNameValue(endpoint.name);
      return;
    }
    try {
      const res = await apiRequest<Endpoint>(`/endpoints/${endpoint.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: trimmed,
          version: currentVersionRef.current,
        }),
      });
      setCurrentVersion(res.version);
      currentVersionRef.current = res.version;
      setActiveEndpoint(res);
      queryClient.setQueryData<Endpoint[]>(
        ['endpoints', endpoint.collection_id],
        (prev) => prev?.map((ep) => (ep.id === res.id ? res : ep)) || [res]
      );
      const wsId = useAppStore.getState().activeWorkspaceId;
      if (wsId) {
        queryClient.invalidateQueries({ queryKey: ['workspace_endpoints', wsId] });
      }
      setStatusMessage('Renamed successfully');
      setTimeout(() => setStatusMessage(null), 2000);
    } catch (err: any) {
      setStatusMessage(`Error renaming: ${err.message}`);
      setEditNameValue(endpoint.name);
    }
  };

  const effectiveTls = explicitTlsToggled
    ? useTls
    : (inheritedInfo.isInherited
      ? shouldAutoDetectTls(effectiveServerAddress, activeVariables)
      : (useTls || shouldAutoDetectTls(effectiveServerAddress, activeVariables)));

  useEffect(() => {
    if (inheritedInfo.isInherited && inheritedInfo.inheritedAddress) {
      setServerAddress(inheritedInfo.inheritedAddress);
    }
  }, [inheritedInfo.isInherited, inheritedInfo.inheritedAddress]);

  // Auto-discover & cache reflection per server address (Fix for Bug 1)
  const {
    data: cachedServices = [],
    isFetching: discovering,
    refetch: refetchReflection,
  } = useQuery<GrpcServiceSummary[]>({
    queryKey: ['reflection', effectiveServerAddress, effectiveTls, activeEnvironmentId],
    queryFn: async () => {
      if (!effectiveServerAddress.trim()) return [];
      const activeVars = await resolveVariables();
      const res = await discoverNativeGrpcServices(
        { server_address: effectiveServerAddress, use_tls: effectiveTls },
        activeVars
      );
      if (res.error) {
        return [];
      }
      return res.services || [];
    },
    staleTime: 5 * 60 * 1000,
    enabled: !!effectiveServerAddress.trim(),
  });

  const discoveredServices = cachedServices;

  const [metadata, setMetadata] = useState<[string, string, string, boolean][]>(() => {
    if (Array.isArray(initialConfig.metadata_list)) {
      return initialConfig.metadata_list.map((item: any) => [
        String(item[0] || ''),
        String(item[1] || ''),
        String(item[2] || ''),
        item[3] !== false,
      ]);
    }
    const raw = initialConfig.metadata || {};
    const descs = initialConfig.metadata_descriptions || {};
    const disabled = initialConfig.metadata_disabled || {};
    return Object.entries(raw).map(([k, v]) => [
      k,
      v as string,
      descs[k] || '',
      !disabled[k],
    ]);
  });
  const [payloadStr, setPayloadStr] = useState<string>(() => {
    if (initialConfig.payload !== undefined && initialConfig.payload !== null) {
      return typeof initialConfig.payload === 'string'
        ? initialConfig.payload
        : JSON.stringify(initialConfig.payload, null, 2);
    }
    return '{}';
  });

  // Scripts state
  const [preRequestScript, setPreRequestScript] = useState<string>(
    initialConfig.pre_request_script || ''
  );
  const [beforeResponseScript, setBeforeResponseScript] = useState<string>(
    initialConfig.before_response_script || ''
  );
  const [postResponseScript, setPostResponseScript] = useState<string>(
    initialConfig.post_response_script || initialConfig.post_request_script || ''
  );
  const [hookScriptTab, setHookScriptTab] = useState<ScriptSubTab>('pre');
  // Priority of this request's own script per phase in the global-script chain (endpoint config `script_priorities`)
  const [scriptPriorities, setScriptPriorities] = useState<ScriptPriorities>(() =>
    getScriptPriorities(initialConfig)
  );
  const [hookTests, setHookTests] = useState<HookTestResult[]>([]);
  const [hookLogs, setHookLogs] = useState<string[]>([]);

  // Global-script chains (collection -> folders -> this request, by priority) for each phase
  const buildScriptChains = (coll: Collection | null | undefined, chainFolders: CollectionFolder[] = folders) =>
    resolveScriptChains(coll, chainFolders, endpoint.folder_id, {
      pre_request: { code: preRequestScript, priority: scriptPriorities.pre_request },
      before_response: { code: beforeResponseScript, priority: scriptPriorities.before_response },
      post_response: { code: postResponseScript, priority: scriptPriorities.post_response },
    });
  const scriptChains = React.useMemo(
    () => buildScriptChains(collection),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [collection, folders, endpoint.folder_id, preRequestScript, beforeResponseScript, postResponseScript, scriptPriorities]
  );

  const [activeTab, setActiveTab] = useState<'payload' | 'metadata' | 'authorization' | 'scripts' | 'options' | 'specification'>('payload');
  const [specSamplePayload, setSpecSamplePayload] = useState<any>(null);
  const [schemaSamplePayload, setSchemaSamplePayload] = useState<any>(null);
  const [schemaEnums, setSchemaEnums] = useState<Record<string, string[]>>({});
  const [generatingPayload, setGeneratingPayload] = useState(false);
  const [sending, setSending] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [conflictModalData, setConflictModalData] = useState<{ localConfig: any; remoteEndpoint: Endpoint } | null>(null);

  const [isMethodPickerOpen, setIsMethodPickerOpen] = useState(false);
  const [methodSearchQuery, setMethodSearchQuery] = useState('');
  const methodPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const methodSearchInputRef = useRef<HTMLInputElement>(null);

  // Track previous endpoint id to only reinitialize state when switching to a different endpoint without remount
  const prevEndpointIdRef = useRef(endpoint.id);
  useEffect(() => {
    if (prevEndpointIdRef.current !== endpoint.id) {
      prevEndpointIdRef.current = endpoint.id;
      setExplicitTlsToggled(false);
      setCurrentVersion(endpoint.version);
      currentVersionRef.current = endpoint.version;
      const currentDraft = useAppStore.getState().endpointDrafts[endpoint.id];
      const cfg = getEffectiveEndpointConfig(endpoint, currentDraft);
      setServerAddress(cfg.server_address || 'localhost:50051');
      setUseTls(
        cfg.use_tls !== undefined
          ? Boolean(cfg.use_tls)
          : shouldAutoDetectTls(cfg.server_address || 'localhost:50051', activeVariables)
      );
      setSelectedService(cfg.service || '');
      setSelectedMethod(cfg.method || '');
      setSchemaSamplePayload(null);
      setAuthorityOverride(cfg.authority_override || '');
      setAuth(cfg.auth || { auth_type: 'inherit' });
      setTimeoutSeconds(cfg.timeout_seconds !== undefined ? String(cfg.timeout_seconds) : '30');
      setMaxMsgSizeMb(cfg.max_msg_size_mb !== undefined ? String(cfg.max_msg_size_mb) : '4');
      if (Array.isArray(cfg.metadata_list)) {
        setMetadata(cfg.metadata_list.map((item: any) => [
          String(item[0] || ''),
          String(item[1] || ''),
          String(item[2] || ''),
          item[3] !== false,
        ]));
      } else {
        const rawMeta = cfg.metadata || {};
        const descs = cfg.metadata_descriptions || {};
        const disabled = cfg.metadata_disabled || {};
        setMetadata(Object.entries(rawMeta).map(([k, v]) => [
          k,
          v as string,
          descs[k] || '',
          !disabled[k],
        ]));
      }
       setAuth(cfg.auth || { auth_type: 'inherit' });
      setPayloadStr(
        cfg.payload !== undefined && cfg.payload !== null
          ? typeof cfg.payload === 'string'
            ? cfg.payload
            : JSON.stringify(cfg.payload, null, 2)
          : '{}'
      );
      setPreRequestScript(cfg.pre_request_script || '');
      setBeforeResponseScript(cfg.before_response_script || '');
      setPostResponseScript(
        cfg.post_request_script || cfg.post_response_script || ''
      );
      setScriptPriorities(getScriptPriorities(cfg));
      setHookTests([]);
      setHookLogs([]);
    }
  }, [endpoint.id]);

  // Discover services via reflection
  async function handleDiscover() {
    setStatusMessage('Querying server reflection...');
    const res = await refetchReflection();
    if (res.data && res.data.length > 0) {
      setStatusMessage(`Discovered ${res.data.length} services via reflection`);
      if (!selectedService) {
        setSelectedService(res.data[0].name);
        if (res.data[0].methods.length > 0) {
          setSelectedMethod(res.data[0].methods[0].name);
        }
      }
    } else {
      setStatusMessage('No services discovered. Reflection may be disabled on target.');
    }
    setTimeout(() => setStatusMessage(null), 3500);
  }

  // Generate example JSON payload from reflection schema (Feature 4)
  async function handleGenerateSamplePayload() {
    if (!selectedService || !selectedMethod) {
      setStatusMessage('Please select a service and method first');
      return;
    }

    setGeneratingPayload(true);
    setStatusMessage(null);

    try {
      const activeVars = await resolveVariables();
      const res = await generateNativeGrpcSamplePayload(
        {
          server_address: effectiveServerAddress,
          service: selectedService,
          method: selectedMethod,
          use_tls: useTls,
        },
        activeVars
      );

      if (res.error) {
        setStatusMessage(`Sample payload generation error: ${res.error}`);
      } else if (res.payload) {
        setPayloadStr(JSON.stringify(res.payload, null, 2));
        setStatusMessage('Generated example JSON payload from protobuf schema');
        setTimeout(() => setStatusMessage(null), 3000);
      }
    } catch (err: any) {
      setStatusMessage(`Generation error: ${err.message}`);
    } finally {
      setGeneratingPayload(false);
    }
  }

  const currentServiceObj = discoveredServices.find((s) => s.name === selectedService);
  const availableMethods = currentServiceObj?.methods || [];
  const currentMethodObj = availableMethods.find((m) => m.name === selectedMethod);
  const shortServiceName = selectedService
    ? selectedService.split('.').pop() || selectedService
    : '';

  // Same sources as the Specification tab: reflection request fields + service schemas,
  // enums from the sample-payload descriptor walk, sample payload as a fallback.
  const grpcSpecModel = React.useMemo(
    () =>
      buildGrpcSpecModel({
        requestFields: currentMethodObj?.request_fields,
        schemas: currentServiceObj?.schemas,
        enums: schemaEnums,
        samplePayload: schemaSamplePayload ?? specSamplePayload,
      }),
    [currentMethodObj, currentServiceObj, schemaEnums, schemaSamplePayload, specSamplePayload]
  );

  useEffect(() => {
    if (!selectedService || !selectedMethod) {
      setSchemaSamplePayload(null);
      setSchemaEnums({});
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const activeVars = await resolveVariables();
        const res = await generateNativeGrpcSamplePayload(
          {
            server_address: effectiveServerAddress,
            service: selectedService,
            method: selectedMethod,
            use_tls: effectiveTls,
          },
          activeVars
        );
        if (!cancelled) {
          if (res.payload) setSchemaSamplePayload(res.payload);
          if (res.enums) setSchemaEnums(res.enums);
        }
      } catch {
        if (!cancelled) {
          setSchemaSamplePayload(null);
          setSchemaEnums({});
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedService, selectedMethod, effectiveServerAddress, effectiveTls]);

  // Focus search input when dropdown opens
  useEffect(() => {
    if (isMethodPickerOpen) {
      setMethodSearchQuery('');
      setTimeout(() => {
        methodSearchInputRef.current?.focus();
      }, 50);
    }
  }, [isMethodPickerOpen]);

  // Filtered services for method picker dropdown
  const filteredServices = filterGrpcServices(discoveredServices, methodSearchQuery);

  // Auto-fetch sample message struct for specification tab
  useEffect(() => {
    if (activeTab === 'specification' && selectedService && selectedMethod && !specSamplePayload) {
      let isCancelled = false;
      (async () => {
        try {
          const activeVars = await resolveVariables();
          const res = await generateNativeGrpcSamplePayload(
            {
              server_address: effectiveServerAddress,
              service: selectedService,
              method: selectedMethod,
              use_tls: effectiveTls,
            },
            activeVars
          );
          if (!isCancelled && res.payload) {
            setSpecSamplePayload(res.payload);
          }
        } catch {
          // ignore
        }
      })();
      return () => {
        isCancelled = true;
      };
    }
  }, [activeTab, selectedService, selectedMethod, effectiveServerAddress, effectiveTls, specSamplePayload]);

  const streamType =
    currentMethodObj?.stream_type ||
    endpoint.config?.stream_type ||
    (currentMethodObj?.is_server_streaming || currentMethodObj?.is_client_streaming
      ? 'omni_stream'
      : 'unary');

  const isStreamingRpc = streamType !== 'unary';
  const isCurrentEndpointStreaming = isStreaming && streamingEndpointId === endpoint.id;

  function applyRequestAuth(metaMap: Record<string, string>) {
    if (auth.auth_type === 'inherit') return;
    Object.keys(metaMap).forEach((key) => {
      if (key.toLowerCase() === 'authorization') delete metaMap[key];
    });
    if (auth.auth_type === 'none') return;
    if (auth.auth_type === 'bearer' && auth.token?.trim()) {
      const token = auth.token.trim();
      metaMap.authorization = token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`;
    } else if (auth.auth_type === 'custom' && auth.header_name?.trim() && auth.header_value?.trim()) {
      metaMap[auth.header_name.trim()] = auth.header_value.trim();
    }
  }

  function buildConfig() {
    const metaMap: Record<string, string> = {};
    const metaDescMap: Record<string, string> = {};
    const metaDisabledMap: Record<string, boolean> = {};
    for (const [k, v, d, enabled] of metadata) {
      if (k.trim()) {
        metaMap[k.trim()] = v;
        if (d && d.trim()) metaDescMap[k.trim()] = d.trim();
        if (enabled === false) metaDisabledMap[k.trim()] = true;
      }
    }

    let payloadJson: any = {};
    try {
      payloadJson = parseJsonWithComments(payloadStr || '{}');
    } catch {
      payloadJson = payloadStr;
    }

    return withScriptPriorities({
      server_address: inheritedInfo.isInherited ? (inheritedInfo.inheritedAddress || serverAddress) : serverAddress,
      service: selectedService,
      method: selectedMethod,
      use_tls: useTls,
      stream_type: streamType,
      authority_override: authorityOverride.trim(),
      timeout_seconds: timeoutSeconds ? Number(timeoutSeconds) : 30,
      max_msg_size_mb: maxMsgSizeMb ? Number(maxMsgSizeMb) : 4,
      metadata: metaMap,
      metadata_list: metadata.filter(([k]) => k.trim()),
      metadata_descriptions: metaDescMap,
      metadata_disabled: metaDisabledMap,
      auth,
      payload: payloadJson,
      pre_request_script: preRequestScript,
      before_response_script: beforeResponseScript,
      post_request_script: postResponseScript,
      post_response_script: postResponseScript,
    }, scriptPriorities);
  }

  const saveChanges = async (options?: { silent?: boolean }) => {
    if (isSavingRef.current) {
      pendingSaveRef.current = true;
      return;
    }
    isSavingRef.current = true;
    try {
      const cfg = buildConfig();
      let res: Endpoint;
      try {
        res = await apiRequest<Endpoint>(`/endpoints/${endpoint.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            version: currentVersionRef.current,
            config: cfg,
          }),
        });
      } catch (err: any) {
        if (err?.message?.includes('version mismatch') || err?.status === 409) {
          const latest = await apiRequest<Endpoint>(`/endpoints/${endpoint.id}`);
          setConflictModalData({ localConfig: cfg, remoteEndpoint: latest });
          setStatusMessage('Conflict: Another user saved changes on server');
          return;
        } else {
          throw err;
        }
      }

      setCurrentVersion(res.version);
      currentVersionRef.current = res.version;
      clearEndpointDraft(endpoint.id);
      if (useAppStore.getState().activeEndpointId === endpoint.id) {
        setActiveEndpoint(res);
      }
      queryClient.setQueryData<Endpoint[]>(
        ['endpoints', endpoint.collection_id],
        (prev) => prev?.map((ep) => (ep.id === res.id ? res : ep)) || [res]
      );
      const wsId = useAppStore.getState().activeWorkspaceId;
      if (wsId) {
        queryClient.invalidateQueries({ queryKey: ['workspace_endpoints', wsId] });
      }
      if (!options?.silent) {
        setStatusMessage('Saved successfully');
        setTimeout(() => setStatusMessage(null), 2000);
      }
    } catch (err: any) {
      if (!options?.silent) {
        setStatusMessage(`Error saving: ${err.message}`);
      }
    } finally {
      isSavingRef.current = false;
      if (pendingSaveRef.current) {
        pendingSaveRef.current = false;
        saveChanges(options);
      }
    }
  };

  const handleForceOverwrite = async () => {
    if (!conflictModalData) return;
    const { localConfig: cfg, remoteEndpoint: latest } = conflictModalData;
    try {
      const res = await apiRequest<Endpoint>(`/endpoints/${endpoint.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          version: latest.version,
          config: cfg,
        }),
      });
      setCurrentVersion(res.version);
      currentVersionRef.current = res.version;
      clearEndpointDraft(endpoint.id);
      setActiveEndpoint(res);
      queryClient.setQueryData<Endpoint[]>(
        ['endpoints', endpoint.collection_id],
        (prev) => prev?.map((ep) => (ep.id === res.id ? res : ep)) || [res]
      );
      const wsId = useAppStore.getState().activeWorkspaceId;
      if (wsId) {
        queryClient.invalidateQueries({ queryKey: ['workspace_endpoints', wsId] });
      }
      setConflictModalData(null);
      setStatusMessage('Saved successfully (overwritten)');
      setTimeout(() => setStatusMessage(null), 2000);
    } catch (err: any) {
      setStatusMessage(`Error overwriting: ${err.message}`);
    }
  };

  const handleDiscardLocalEdits = () => {
    if (!conflictModalData) return;
    const { remoteEndpoint: latest } = conflictModalData;
    setCurrentVersion(latest.version);
    currentVersionRef.current = latest.version;
    clearEndpointDraft(endpoint.id);
    setActiveEndpoint(latest);
    const cfg = latest.config || {};
    setServerAddress(cfg.server_address !== undefined ? cfg.server_address : 'localhost:50051');
    setSelectedService(cfg.service || '');
    setSelectedMethod(cfg.method || '');
    if (cfg.payload) {
      setPayloadStr(typeof cfg.payload === 'string' ? cfg.payload : JSON.stringify(cfg.payload, null, 2));
    }
    setAuth(cfg.auth || { auth_type: 'inherit' });
    setPreRequestScript(cfg.pre_request_script || '');
    setBeforeResponseScript(cfg.before_response_script || '');
    setPostResponseScript(cfg.post_response_script || cfg.post_request_script || '');
    setScriptPriorities(getScriptPriorities(cfg));
    setConflictModalData(null);
    setStatusMessage('Discarded local edits and loaded remote server version');
    setTimeout(() => setStatusMessage(null), 2000);
  };

  // Keep working draft synchronized in store so tab switches retain unsaved edits
  useEffect(() => {
    const cfg = buildConfig();
    if (isConfigDirty(endpoint.config, cfg)) {
      setEndpointDraft(endpoint.id, cfg);
    } else {
      clearEndpointDraft(endpoint.id);
    }
  }, [
    serverAddress,
    useTls,
    selectedService,
    selectedMethod,
    streamType,
    authorityOverride,
    timeoutSeconds,
    maxMsgSizeMb,
    metadata,
    auth,
    payloadStr,
    preRequestScript,
    beforeResponseScript,
    postResponseScript,
    scriptPriorities,
  ]);

  // Keyboard shortcuts: Ctrl+S to save, Ctrl+Enter to invoke / stream
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        saveChanges({ silent: false });
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (isStreamingRpc) {
          if (isCurrentEndpointStreaming && streamType === 'bidi_stream') {
            handleSendStreamMessage();
          } else if (!isCurrentEndpointStreaming) {
            handleStartStream();
          } else {
            handleStopStream();
          }
        } else {
          handleSend();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentVersion, isStreamingRpc, isCurrentEndpointStreaming, streamType, activeStreamId, selectedService, selectedMethod, preRequestScript, beforeResponseScript, postResponseScript, scriptPriorities, collection, folders, payloadStr, serverAddress, useTls, metadata, auth]);

  // Execute unary gRPC
  async function handleSend() {
    setSending(true);
    setEndpointExecuting(endpoint.id, true);
    setStatusMessage(null);

    const metaMap: Record<string, string> = {};
    for (const [k, v, _d, enabled] of metadata) {
      if (k.trim() && enabled !== false) metaMap[k.trim()] = v;
    }
    applyRequestAuth(metaMap);

    let parsedPayload: any = {};
    try {
      parsedPayload = parseJsonWithComments(payloadStr || '{}');
    } catch (err: any) {
       setLastGrpcResponse({
        status_code: 3,
        status_message: 'Invalid JSON',
        response_time_ms: 0,
        response_size_bytes: 0,
        metadata: {},
        body: null,
         error: `Payload is not valid JSON: ${err.message}`,
       }, endpoint.id);
      setSending(false);
      return;
    }

    const execReq: GrpcExecutionRequest = {
      server_address: effectiveServerAddress,
      service: selectedService,
      method: selectedMethod,
       metadata: metaMap,
      payload: parsedPayload,
      use_tls: effectiveTls,
      timeout_ms: 30000,
      auth,
    };

    setExecutedRequest(endpoint.id, {
      timestamp: new Date().toISOString(),
      protocol: 'grpc',
      grpc: {
        serverAddress: effectiveServerAddress,
        service: selectedService,
        method: selectedMethod,
        metadata: metaMap,
        payload: parsedPayload,
      },
    });

    try {
      const currentVars = await resolveVariables();

      // pm.context: in-memory values shared by every script of this send (all phases, whole chain)
      const scriptContext = createScriptSendContext();

      // Collection + folders must be loaded before the chains are resolved: an inherited
      // script (e.g. encryption) must never be skipped because a query had not finished.
      const scope = await loadScriptScope<Collection, CollectionFolder>(endpoint.collection_id, {
        collection: () =>
          queryClient.ensureQueryData({
            queryKey: ['collection', endpoint.collection_id],
            queryFn: () => apiRequest<Collection>(`/collections/${endpoint.collection_id}`),
          }),
        folders: () =>
          queryClient.ensureQueryData({
            queryKey: ['folders', endpoint.collection_id],
            queryFn: () => apiRequest<CollectionFolder[]>(`/collections/${endpoint.collection_id}/folders`),
          }),
      });
      const currentColl = scope.collection;
      const sendFolders = scope.folders;
      // Collection, folder and request scripts chained by priority. Collection / folder scripts
      // run only here: mergeFolderSettings strips `scripts`, so nothing runs twice.
      const chains = buildScriptChains(currentColl, sendFolders);

      // 1. Pre Request chain. An error stops the chain AND the call (like the workflow runner).
      const beforeResult = await runPreRequestChain(chains.pre_request, execReq, currentVars, {
        context: scriptContext,
      });
      setHookLogs(beforeResult.logs);
      setHookTests(beforeResult.tests);
      if (beforeResult.error) {
        setStatusMessage(beforeResult.error);
        setLastGrpcResponse({
          status_code: 2,
          status_message: 'Pre-request Script Error',
          response_time_ms: 0,
          response_size_bytes: 0,
          metadata: {},
          body: null,
          error: preRequestBlockedMessage(beforeResult.error),
        }, endpoint.id);
        return;
      }

      let finalReq = applyCollectionSettingsToGrpc(
        beforeResult.request,
        mergeFolderSettings(currentColl?.settings, sendFolders, endpoint.folder_id),
        beforeResult.variables
      );

      if (auth.auth_type === 'bearer' && auth.token) {
        const token = substituteVars(auth.token.trim(), beforeResult.variables);
        finalReq = {
          ...finalReq,
          metadata: {
            ...finalReq.metadata,
            authorization: token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`,
          },
        };
      } else if (auth.auth_type === 'custom' && auth.header_name && auth.header_value) {
        const headerName = substituteVars(auth.header_name.trim(), beforeResult.variables);
        const headerVal = substituteVars(auth.header_value.trim(), beforeResult.variables);
        finalReq = {
          ...finalReq,
          metadata: {
            ...finalReq.metadata,
            [headerName]: headerVal,
          },
        };
      }

      const resolvedAddress = substituteVars(finalReq.server_address, beforeResult.variables);
      const resolvedMetadata = substituteVars(finalReq.metadata, beforeResult.variables);

      setExecutedRequest(endpoint.id, {
        timestamp: new Date().toISOString(),
        protocol: 'grpc',
        grpc: {
          serverAddress: resolvedAddress,
          service: finalReq.service,
          method: finalReq.method,
          metadata: resolvedMetadata,
          payload: finalReq.payload,
        },
      });

      // 3. Execute gRPC Request
      const wireResp = await executeNativeGrpc(finalReq, beforeResult.variables);

      // 4. Run Before-response Hook: may rewrite body/metadata before anyone sees it
      const beforeResResult = await runBeforeResponseChain(
        chains.before_response,
        finalReq,
        wireResp,
        beforeResult.variables,
        { context: scriptContext }
      );
      const resp = beforeResResult.response;
      setLastGrpcResponse(withOriginalResponse(wireResp, beforeResResult), endpoint.id);

      // 5. Run Post-response Hook (After) on the modified response
      const afterResult = await runPostResponseChain(
        chains.post_response,
        finalReq,
        resp,
        beforeResResult.variables,
        { context: scriptContext }
      );
      setHookTests([...beforeResult.tests, ...beforeResResult.tests, ...afterResult.tests]);
      setHookLogs((prev) => [...prev, ...beforeResResult.logs, ...afterResult.logs]);
      setHookVariableOverrides(afterResult.variables);

      // Sync variables modified by pm.environment.set to the active environment (Bug 2 Fix)
      const syncRes = await syncEnvironmentVariables(
        currentVars,
        afterResult.variables,
        activeEnvironmentId,
        {
          get: (path) => apiRequest(path),
          post: (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
          put: (path, body) => apiRequest(path, { method: 'PUT', body: JSON.stringify(body) }),
        }
      );
      if (syncRes.syncedCount > 0) {
        queryClient.invalidateQueries({ queryKey: ['variables', activeEnvironmentId] });
      }
      // A script error wins over the "saved to environment" notice.
      const scriptError = beforeResResult.error || afterResult.error;
      if (scriptError) {
        setStatusMessage(scriptError);
      } else if (syncRes.syncedCount > 0) {
        setStatusMessage(`Saved ${syncRes.syncedKeys.join(', ')} to environment`);
      }
    } catch (err: any) {
       setLastGrpcResponse({
        status_code: 14,
        status_message: 'Execution Failed',
        response_time_ms: 0,
        response_size_bytes: 0,
        metadata: {},
        body: null,
         error: err.message,
       }, endpoint.id);
    } finally {
      setSending(false);
      setEndpointExecuting(endpoint.id, false);
    }
  }

  // Execute Streaming gRPC (Feature 1)
  async function handleStartStream() {
    setSending(true);
    setEndpointExecuting(endpoint.id, true);
    setStatusMessage('Starting stream...');
    clearStreamMessages();

    const metaMap: Record<string, string> = {};
    for (const [k, v, _d, enabled] of metadata) {
      if (k.trim() && enabled !== false) metaMap[k.trim()] = v;
    }
    applyRequestAuth(metaMap);

    let parsedPayload: any = {};
    try {
      parsedPayload = parseJsonWithComments(payloadStr || '{}');
    } catch (err: any) {
      setLastGrpcResponse({
        status_code: 3,
        status_message: 'Invalid JSON',
        response_time_ms: 0,
        response_size_bytes: 0,
        metadata: {},
        body: null,
        error: `Payload is not valid JSON: ${err.message}`,
      }, endpoint.id);
      setSending(false);
      return;
    }

    const execReq: GrpcExecutionRequest = {
      server_address: effectiveServerAddress,
      service: selectedService,
      method: selectedMethod,
      metadata: metaMap,
      auth,
      payload: parsedPayload,
      use_tls: effectiveTls,
      timeout_ms: 60000,
    };

    const streamId = `stream-${Date.now()}`;
    setIsStreaming(true, streamId, endpoint.id);
    addStreamMessage(parsedPayload, 'out');

    try {
      const currentVars = await resolveVariables();
      const scriptContext = createScriptSendContext();
      // Collection + folders must be loaded before the chains are resolved: an inherited
      // script (e.g. encryption) must never be skipped because a query had not finished.
      const scope = await loadScriptScope<Collection, CollectionFolder>(endpoint.collection_id, {
        collection: () =>
          queryClient.ensureQueryData({
            queryKey: ['collection', endpoint.collection_id],
            queryFn: () => apiRequest<Collection>(`/collections/${endpoint.collection_id}`),
          }),
        folders: () =>
          queryClient.ensureQueryData({
            queryKey: ['folders', endpoint.collection_id],
            queryFn: () => apiRequest<CollectionFolder[]>(`/collections/${endpoint.collection_id}/folders`),
          }),
      });
      const currentColl = scope.collection;
      const sendFolders = scope.folders;
      // Streams run the Pre Request and After Response chains (no Before Response phase).
      const chains = buildScriptChains(currentColl, sendFolders);
      const beforeResult = await runPreRequestChain(chains.pre_request, execReq, currentVars, {
        context: scriptContext,
      });
      setHookLogs(beforeResult.logs);
      setHookTests(beforeResult.tests);
      if (beforeResult.error) {
        // The stream is not opened (finally resets the streaming state).
        setStatusMessage(beforeResult.error);
        setLastGrpcResponse({
          status_code: 2,
          status_message: 'Pre-request Script Error',
          response_time_ms: 0,
          response_size_bytes: 0,
          metadata: {},
          body: null,
          error: preRequestBlockedMessage(beforeResult.error),
        }, endpoint.id);
        return;
      }

      let finalReq = applyCollectionSettingsToGrpc(
        beforeResult.request,
        mergeFolderSettings(currentColl?.settings, sendFolders, endpoint.folder_id),
        beforeResult.variables
      );

      if (auth.auth_type === 'bearer' && auth.token) {
        const token = substituteVars(auth.token.trim(), beforeResult.variables);
        finalReq = {
          ...finalReq,
          metadata: {
            ...finalReq.metadata,
            authorization: token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`,
          },
        };
      } else if (auth.auth_type === 'custom' && auth.header_name && auth.header_value) {
        const headerName = substituteVars(auth.header_name.trim(), beforeResult.variables);
        const headerVal = substituteVars(auth.header_value.trim(), beforeResult.variables);
        finalReq = {
          ...finalReq,
          metadata: {
            ...finalReq.metadata,
            [headerName]: headerVal,
          },
        };
      }

      const streamResolvedAddress = substituteVars(finalReq.server_address, beforeResult.variables);
      const streamResolvedMetadata = substituteVars(finalReq.metadata, beforeResult.variables);

      setExecutedRequest(endpoint.id, {
        timestamp: new Date().toISOString(),
        protocol: 'grpc',
        grpc: {
          serverAddress: streamResolvedAddress,
          service: finalReq.service,
          method: finalReq.method,
          metadata: streamResolvedMetadata,
          payload: null,
        },
      });

      const resp = await executeNativeGrpcStream(
        finalReq,
        beforeResult.variables,
        streamId,
        (msg) => {
          addStreamMessage(msg, 'in');
        }
      );
      setLastGrpcResponse(resp, endpoint.id);

      const afterResult = await runPostResponseChain(
        chains.post_response,
        finalReq,
        resp,
        beforeResult.variables,
        { context: scriptContext }
      );
      setHookTests([...beforeResult.tests, ...afterResult.tests]);
      setHookLogs((prev) => [...prev, ...afterResult.logs]);
      setHookVariableOverrides(afterResult.variables);

      // Sync variables modified by stream hook to the active environment (Bug 2 Fix)
      const syncRes = await syncEnvironmentVariables(
        currentVars,
        afterResult.variables,
        activeEnvironmentId,
        {
          get: (path) => apiRequest(path),
          post: (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
          put: (path, body) => apiRequest(path, { method: 'PUT', body: JSON.stringify(body) }),
        }
      );
      if (syncRes.syncedCount > 0) {
        queryClient.invalidateQueries({ queryKey: ['variables', activeEnvironmentId] });
        setStatusMessage(`Saved ${syncRes.syncedKeys.join(', ')} to environment`);
      } else if (afterResult.error) {
        setStatusMessage(afterResult.error);
      }
    } catch (err: any) {
      setLastGrpcResponse({
        status_code: 14,
        status_message: 'Stream Failed',
        response_time_ms: 0,
        response_size_bytes: 0,
        metadata: {},
        body: null,
        error: err.message,
      }, endpoint.id);
    } finally {
      setIsStreaming(false, null, null);
      setSending(false);
      setEndpointExecuting(endpoint.id, false);
    }
  }

  async function handleSendStreamMessage() {
    if (!isCurrentEndpointStreaming || !activeStreamId) return;
    let parsedPayload: any = {};
    try {
      parsedPayload = parseJsonWithComments(payloadStr || '{}');
    } catch (err: any) {
      setStatusMessage(`Invalid JSON: ${err.message}`);
      return;
    }
    const currentVars = await resolveVariables();
    const finalPayload = substituteVars(parsedPayload, currentVars);
    try {
      await sendNativeGrpcStreamMessage(activeStreamId, finalPayload);
      addStreamMessage(finalPayload, 'out');
      setStatusMessage('Sent message to stream');
      setTimeout(() => setStatusMessage(null), 2000);
    } catch (err: any) {
      setStatusMessage(`Send failed: ${err.message || err}`);
    }
  }

  async function handleStopStream() {
    await stopStreaming();
    setSending(false);
    setStatusMessage('Stream stopped by user');
    setTimeout(() => setStatusMessage(null), 2500);
  }

  return (
    <div className="flex-1 flex flex-col bg-zinc-950 overflow-hidden select-none">
      {/* Breadcrumbs Row + Save Button (Image 1) */}
      <div className="px-4 py-2 flex items-center justify-between text-xs select-none flex-shrink-0">
        <div className="flex items-center gap-1.5 font-mono text-[11px] truncate mr-2 min-w-0">
          {streamType === 'bidi_stream' ? (
            <ArrowLeftRight size={13} className="text-amber-400 flex-shrink-0" />
          ) : streamType === 'omni_stream' ? (
            <ArrowDownUp size={13} className="text-amber-400 flex-shrink-0" />
          ) : (
            <Radio size={13} className="text-secondary flex-shrink-0" />
          )}
          <button
            type="button"
            onClick={() => breadcrumb.reveal()}
            onContextMenu={breadcrumb.onContextMenu({ kind: 'collection', collectionId: endpoint.collection_id })}
            className="text-zinc-400 hover:text-zinc-200 hover:underline flex-shrink-0 transition"
            title="Show collection in sidebar (right-click for actions)"
          >
            {collection?.name?.toUpperCase() || 'COLLECTION'}
          </button>
          {breadcrumb.menuElement}
          {folderPath.length > 0 ? (
            folderPath.map((f) => (
              <React.Fragment key={f.id}>
                <span className="text-zinc-600 flex-shrink-0">&gt;</span>
                <button
                  type="button"
                  onClick={() => breadcrumb.reveal(f.id)}
                onContextMenu={breadcrumb.onContextMenu({
                  kind: 'folder',
                  collectionId: endpoint.collection_id,
                  folderId: f.id,
                })}
                  className="text-zinc-400 hover:text-zinc-200 hover:underline flex-shrink-0 transition"
                  title={`Show folder "${f.name}" in sidebar (right-click for settings)`}
                >
                  {f.name}
                </button>
              </React.Fragment>
            ))
          ) : shortServiceName ? (
            <>
              <span className="text-zinc-600 flex-shrink-0">&gt;</span>
              <span className="text-zinc-400 flex-shrink-0">{shortServiceName}</span>
            </>
          ) : null}
          <span className="text-zinc-600 flex-shrink-0">&gt;</span>
          {isEditingName ? (
            <input
              type="text"
              value={editNameValue}
              onChange={(e) => setEditNameValue(e.target.value)}
              onBlur={handleSaveRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSaveRename();
                if (e.key === 'Escape') {
                  setEditNameValue(endpoint.name);
                  setIsEditingName(false);
                }
              }}
              autoFocus
              className="bg-zinc-900 border border-primary/50 text-white font-semibold text-[11px] font-mono px-1.5 py-0.5 rounded outline-none h-5 flex-shrink-0"
            />
          ) : (
            <button
              type="button"
              onClick={() => setIsEditingName(true)}
              className="text-white font-semibold hover:text-primary transition truncate text-left flex-shrink-0"
              title="Click to rename"
            >
              {endpoint.name}
            </button>
          )}
          {streamType === 'bidi_stream' && (
            <span className="ml-1 px-1.5 py-0.2 rounded bg-amber-950/60 border border-amber-800/50 text-amber-300 text-[10px] font-sans flex-shrink-0">
              Bidi Stream
            </span>
          )}
          {streamType === 'omni_stream' && (
            <span className="ml-1 px-1.5 py-0.2 rounded bg-amber-950/60 border border-amber-800/50 text-amber-300 text-[10px] font-sans flex-shrink-0">
              Omni Stream
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          <EndpointConflictAlert endpointId={endpoint.id} />

          {statusMessage && (
            <span className="text-[10px] font-mono text-zinc-300 bg-zinc-900 border border-zinc-800 px-2 py-0.5 rounded select-text">
              {statusMessage}
            </span>
          )}

          <button
            type="button"
            onClick={() => saveChanges({ silent: false })}
            disabled={isSavingRef.current}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:text-white bg-zinc-900 hover:bg-zinc-850 border border-zinc-800 rounded-md transition shadow-sm disabled:opacity-50"
            title="Save changes (Ctrl+S)"
          >
            <Save size={12} className="text-zinc-400" />
            <span>Save</span>
          </button>
        </div>
      </div>

      {/* Combined Address & Service/Method Bar (Image 1) */}
      <div className="px-4 pb-2.5 flex items-center gap-2 flex-shrink-0">
        <div className="flex-1 flex items-center bg-zinc-900 border border-zinc-800 rounded h-9 focus-within:border-primary transition relative">
          {/* Left Segment: TLS Icon + Address Input */}
          <div className="flex-1 flex items-center pl-2 min-w-0">
            <button
              type="button"
              onClick={() => {
                setExplicitTlsToggled(true);
                setUseTls(!effectiveTls);
              }}
              className="p-1 text-zinc-500 hover:text-zinc-300 transition mr-1 flex-shrink-0"
              title={effectiveTls ? 'TLS Enabled (Click to disable)' : 'TLS Disabled (Click to enable)'}
            >
              <Shield size={14} className={effectiveTls ? 'text-emerald-400' : 'text-zinc-600'} />
            </button>

            <div className="flex-1 h-full flex items-center min-w-0">
              {inheritedInfo.isInherited ? (
                <div
                  className="flex items-center gap-1.5 px-2 py-0.5 bg-zinc-950/80 border border-zinc-800 rounded text-xs font-mono text-zinc-300 w-full min-w-0 cursor-default"
                  title={`Server address is locked by gRPC reflection folder "${inheritedInfo.folderName}"`}
                >
                  <Lock size={11} className="text-emerald-400 flex-shrink-0" />
                  <LockedVariableText
                    value={effectiveServerAddress}
                    variables={envVars.length > 0 ? envVars : activeVariables}
                    className="truncate"
                  />
                </div>
              ) : (
                <VariableInput
                  value={serverAddress}
                  onChange={(val) => {
                    setServerAddress(val);
                    if (shouldAutoDetectTls(val, activeVariables)) {
                      setUseTls(true);
                    }
                  }}
                  variables={envVars.length > 0 ? envVars : activeVariables}
                  placeholder="localhost:50051 or {{GRPC_ADDR}}"
                  className="w-full h-full text-xs font-mono bg-transparent border-0 focus:outline-none"
                />
              )}
            </div>
          </div>

          {/* Vertical Divider */}
          <div className="h-4 w-px bg-zinc-800 mx-1 flex-shrink-0" />

          {/* Right Segment: Combined Service & Method Selector Trigger */}
          <div className="flex-1 relative min-w-0 pr-1">
            <button
              ref={methodPickerTriggerRef}
              type="button"
              onClick={() => setIsMethodPickerOpen(!isMethodPickerOpen)}
              className="w-full h-8 flex items-center justify-between px-2 text-xs font-mono text-left hover:bg-zinc-850/60 rounded transition"
            >
              <div className="flex items-center gap-1.5 truncate">
                <ArrowDownUp size={12} className="text-zinc-400 flex-shrink-0" />
                <span className="truncate">
                  {selectedService && selectedMethod ? (
                    <>
                      <span className="text-zinc-400">{shortServiceName}</span>
                      <span className="text-zinc-600 mx-1">/</span>
                      <span className="text-white font-semibold">{selectedMethod}</span>
                    </>
                  ) : (
                    <span className="text-zinc-500">Select a method</span>
                  )}
                </span>
              </div>
              <ChevronDown size={13} className="text-zinc-500 flex-shrink-0 ml-1" />
            </button>

            {/* Floating Dropdown (Image 2 + Search) */}
            <FloatingPortal
              isOpen={isMethodPickerOpen}
              anchorRef={methodPickerTriggerRef}
              onClose={() => setIsMethodPickerOpen(false)}
              matchTriggerWidth="exact"
              maxHeight={320}
              offset={6}
              className="bg-zinc-950 border border-zinc-800 rounded shadow-xl overflow-hidden text-xs select-none flex flex-col font-mono"
            >
              {/* Search Bar */}
              <div className="p-2 border-b border-zinc-800/80 bg-zinc-900/70 flex items-center gap-2 flex-shrink-0">
                <Search size={13} className="text-zinc-500 flex-shrink-0" />
                <input
                  ref={methodSearchInputRef}
                  type="text"
                  value={methodSearchQuery}
                  onChange={(e) => setMethodSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setIsMethodPickerOpen(false);
                    }
                  }}
                  placeholder="Search service or method..."
                  className="w-full bg-transparent text-xs font-mono text-zinc-100 placeholder-zinc-500 focus:outline-none"
                />
                {methodSearchQuery && (
                  <button
                    type="button"
                    onClick={() => setMethodSearchQuery('')}
                    className="p-0.5 text-zinc-500 hover:text-zinc-300"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <div className="overflow-y-auto p-1 flex-1 min-h-0 space-y-2">
                {discoveredServices.length === 0 ? (
                  <div className="p-4 text-center text-zinc-500 font-sans">
                    {discovering
                      ? 'Discovering services via reflection...'
                      : 'No services found. Click ↻ below to query reflection.'}
                  </div>
                ) : filteredServices.length === 0 ? (
                  <div className="p-4 text-center text-zinc-500 font-sans">
                    No methods matching "{methodSearchQuery}"
                  </div>
                ) : (
                  filteredServices.map((svc) => (
                    <div key={svc.name} className="space-y-0.5">
                      <div className="text-[11px] font-semibold text-zinc-400 px-2.5 pt-2 pb-0.5 truncate">
                        {svc.name}
                      </div>
                      {svc.methods.map((m) => {
                        const isSelected = selectedService === svc.name && selectedMethod === m.name;
                        return (
                          <button
                            key={m.name}
                            type="button"
                            onClick={() => {
                              setSelectedService(svc.name);
                              setSelectedMethod(m.name);
                              setIsMethodPickerOpen(false);
                            }}
                            className={`w-full flex items-center gap-2 px-3 py-1.5 rounded text-left transition ${
                              isSelected
                                ? 'bg-zinc-800 text-white font-semibold'
                                : 'text-zinc-300 hover:text-white hover:bg-zinc-900'
                            }`}
                          >
                            <ArrowDownUp size={12} className={isSelected ? 'text-primary' : 'text-zinc-500'} />
                            <span className="truncate">{m.name}</span>
                            {m.stream_type === 'bidi_stream' ? (
                              <span className="ml-auto text-[10px] text-amber-400 font-sans px-1 rounded bg-amber-950/60 border border-amber-800/50">
                                bidi
                              </span>
                            ) : m.stream_type === 'omni_stream' ? (
                              <span className="ml-auto text-[10px] text-amber-400 font-sans px-1 rounded bg-amber-950/60 border border-amber-800/50">
                                omni
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>

              {/* Footer: Using server reflection. ↻ (Image 2) */}
              <div className="border-t border-zinc-800/80 px-3 py-2 bg-zinc-900/60 flex items-center justify-between text-[11px] text-zinc-400 font-sans flex-shrink-0">
                <span>Using server reflection.</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDiscover();
                  }}
                  disabled={discovering}
                  className="p-1 hover:text-white rounded hover:bg-zinc-800 text-zinc-400 transition"
                  title="Refresh server reflection"
                >
                  <RefreshCw size={12} className={discovering ? 'animate-spin text-primary' : ''} />
                </button>
              </div>
            </FloatingPortal>
          </div>
        </div>

        {/* Action Button: Cancel when streaming, Invoke when idle */}
        <button
          type="button"
          onClick={isStreamingRpc ? (isCurrentEndpointStreaming ? handleStopStream : handleStartStream) : handleSend}
          disabled={sending || (!isCurrentEndpointStreaming && (!selectedService || !selectedMethod))}
          className={`px-4 py-2 text-xs font-semibold rounded transition flex items-center justify-center gap-1.5 h-9 flex-shrink-0 cursor-pointer shadow-sm ${
            isStreamingRpc && isCurrentEndpointStreaming
              ? 'bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700'
              : 'bg-primary hover:bg-primary-hover active:bg-amber-700 disabled:opacity-50 text-white'
          }`}
          title={isStreamingRpc && isCurrentEndpointStreaming ? "Cancel stream" : "Invoke method (Ctrl+Enter)"}
        >
          <span>
            {sending
              ? 'Calling...'
              : isStreamingRpc && isCurrentEndpointStreaming
              ? 'Cancel'
              : 'Invoke'}
          </span>
        </button>
      </div>

      {/* Tabs Bar */}
      <div className="px-4 border-b border-zinc-800 flex items-center justify-between text-xs select-none bg-zinc-950 flex-shrink-0">
        <div className="flex items-center gap-4">
          <button
            onClick={() => setActiveTab('payload')}
            className={`py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
              activeTab === 'payload'
                ? 'border-primary text-zinc-100'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Message</span>
          </button>

          <button
            onClick={() => setActiveTab('metadata')}
            className={`py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
              activeTab === 'metadata'
                ? 'border-primary text-zinc-100'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Metadata</span>
            {metadata.filter(([k, _v, _d, enabled]) => k.trim() && enabled !== false).length > 0 && (
              <span className="text-[10px] font-mono px-1.5 py-0.2 bg-zinc-900 text-zinc-400 rounded border border-zinc-800">
                {metadata.filter(([k, _v, _d, enabled]) => k.trim() && enabled !== false).length}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('authorization')}
            className={`py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
              activeTab === 'authorization'
                ? 'border-primary text-zinc-100'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Authorization</span>
            {auth.auth_type !== 'inherit' && auth.auth_type !== 'none' && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
          </button>

          <button
            onClick={() => setActiveTab('scripts')}
            className={`py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
              activeTab === 'scripts'
                ? 'border-primary text-zinc-100'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Scripts</span>
            {Boolean(preRequestScript.trim() || beforeResponseScript.trim() || postResponseScript.trim()) && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            )}
            {hookTests.length > 0 && (
              <span className="text-[10px] font-mono px-1.5 py-0.2 bg-zinc-900 text-zinc-400 rounded border border-zinc-800">
                {hookTests.filter((t) => t.passed).length}/{hookTests.length}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('options')}
            className={`py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
              activeTab === 'options'
                ? 'border-primary text-zinc-100'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Options</span>
          </button>

          <button
            onClick={() => setActiveTab('specification')}
            className={`py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
              activeTab === 'specification'
                ? 'border-primary text-zinc-100'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Specification</span>
          </button>
        </div>

        {/* Sub-toolbar inside Message tab */}
        {activeTab === 'payload' && (
          <div className="flex items-center gap-2 py-1">
            <button
              type="button"
              onClick={handleGenerateSamplePayload}
              disabled={generatingPayload || !selectedService || !selectedMethod}
              title="Generate example JSON payload with types & enums from reflection"
              className="px-2 py-1 text-[11px] text-zinc-300 hover:text-white bg-zinc-900 hover:bg-zinc-850 border border-zinc-800 rounded transition flex items-center gap-1 shadow-sm disabled:opacity-50"
            >
              <Wand2 size={11} className={generatingPayload ? 'animate-spin text-zinc-300' : 'text-zinc-400'} />
              <span>{generatingPayload ? 'Generating...' : 'Generate Example'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Panels */}
      <div className="flex-1 overflow-y-auto p-3 text-xs">
        {activeTab === 'payload' && (
          <div className="h-full flex flex-col space-y-2">
            <div className="flex-1 min-h-[160px]">
              <JsonEditor
                value={payloadStr}
                onChange={setPayloadStr}
                variables={activeVariables}
                specModel={grpcSpecModel}
                placeholder={'{\n  \n}'}
              />
            </div>
            {isStreamingRpc && (
              <div className="flex items-center justify-end gap-2 pt-1 flex-shrink-0 select-none">
                <button
                  type="button"
                  onClick={handleStopStream}
                  disabled={!isCurrentEndpointStreaming}
                  className="px-3.5 py-1.5 text-xs font-medium rounded transition bg-zinc-900 hover:bg-zinc-850 text-zinc-300 hover:text-white border border-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed shadow-sm"
                  title={isCurrentEndpointStreaming ? "End active gRPC stream" : "Stream is not currently running"}
                >
                  End Streaming
                </button>
                <button
                  type="button"
                  onClick={isCurrentEndpointStreaming ? handleSendStreamMessage : handleStartStream}
                  disabled={sending || (!isCurrentEndpointStreaming && (!selectedService || !selectedMethod))}
                  className="px-4 py-1.5 text-xs font-semibold rounded transition bg-primary hover:bg-primary-hover active:bg-amber-700 text-white disabled:opacity-40 disabled:cursor-not-allowed shadow-sm"
                  title={isCurrentEndpointStreaming ? "Send message to stream (Ctrl+Enter)" : "Start stream with message (Ctrl+Enter)"}
                >
                  Send
                </button>
              </div>
            )}
          </div>
        )}

        {activeTab === 'metadata' && (
          <KeyValueTable
            title="gRPC Request Metadata"
            items={metadata}
            onChange={setMetadata}
            inheritedEntries={
              authHeaderRow
                ? [
                    {
                      key: authHeaderRow.key,
                      value: authHeaderRow.value,
                      description: authHeaderRow.description,
                      sourceLabel: authHeaderRow.description,
                      badge: authHeaderRow.badge,
                      tooltip: authHeaderRow.tooltip,
                      editTitle:
                        authHeaderRow.origin === 'request'
                          ? 'Edit in the Auth tab'
                          : 'Edit inherited authorization in its settings',
                      onEditSource:
                        authHeaderRow.origin === 'request'
                          ? () => setActiveTab('authorization')
                          : handleEditInheritedSource,
                    },
                  ]
                : []
            }
            variables={activeVariables}
            keyPlaceholder="x-metadata-key"
            valuePlaceholder="metadata-value (or {{TOKEN}})"
            descriptionPlaceholder="Description (optional)"
            addLabel="Add Metadata"
          />
        )}

        {/* Auth Panel */}
        {activeTab === 'authorization' && (
          <div className="space-y-4 max-w-md">
            <div>
              <label className="block text-zinc-400 mb-1">Authentication Type</label>
              <Select
                value={auth.auth_type}
                onChange={(val) => setAuth({ ...auth, auth_type: val as any })}
                options={[
                  { value: 'inherit', label: 'Inherit auth from parent' },
                  { value: 'none', label: 'No Auth' },
                  { value: 'bearer', label: 'Bearer Token' },
                  { value: 'custom', label: 'Custom Header' },
                ]}
                fontMono
              />
            </div>
            {auth.auth_type === 'inherit' && (
              <div className="p-3 bg-zinc-900 border border-zinc-800 rounded text-xs space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-zinc-200 font-medium flex items-center gap-1.5">
                    <Shield size={13} className="text-secondary" />
                    <span>
                      {resolvedInheritedAuth
                        ? `Inherited from ${resolvedInheritedAuth.sourceType}: ${resolvedInheritedAuth.sourceName}`
                        : 'Inherit auth from parent'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleEditInheritedSource}
                    className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-zinc-300 hover:text-white bg-zinc-800 hover:bg-zinc-700 border border-zinc-700/60 transition"
                    title="Edit inherited authorization settings"
                  >
                    <Settings size={11} />
                    <span>Edit in Settings</span>
                  </button>
                </div>
                <div className="text-zinc-400 text-[11px]">
                  {resolvedInheritedAuth
                    ? `Type: ${resolvedInheritedAuth.auth.auth_type.toUpperCase()} ${
                        resolvedInheritedAuth.auth.token
                          ? `(Token: ${resolvedInheritedAuth.auth.token.slice(0, 15)}...)`
                          : resolvedInheritedAuth.auth.header_name
                          ? `(Header: ${resolvedInheritedAuth.auth.header_name})`
                          : ''
                      }`
                    : 'No authorization configured on parent folders or collection yet. Click "Edit in Settings" to configure.'}
                </div>
              </div>
            )}

            {auth.auth_type === 'bearer' && (
              <div className="space-y-1.5">
                <label className="block text-zinc-400 font-medium">Bearer Token</label>
                <div className="bg-zinc-950 border border-zinc-800 rounded focus-within:border-primary h-8">
                  <VariableInput
                    value={auth.token || ''}
                    onChange={(newVal) => setAuth({ ...auth, token: newVal })}
                    variables={activeVariables}
                    placeholder="{{TOKEN}} or eyJhbGciOi..."
                    className="w-full h-full text-xs font-mono"
                  />
                </div>
                <p className="text-[10px] text-zinc-500 font-mono">
                  Injected into gRPC metadata <code className="text-zinc-400">authorization</code>.
                </p>
              </div>
            )}

            {auth.auth_type === 'custom' && (
              <div className="space-y-3">
                <div>
                  <label className="block text-zinc-400 mb-1 font-medium">Header Name</label>
                  <input
                    type="text"
                    value={auth.header_name || ''}
                    onChange={(e) => setAuth({ ...auth, header_name: e.target.value })}
                    placeholder="x-api-key"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-xs text-zinc-100 focus:outline-none focus:border-primary"
                  />
                </div>
                <div>
                  <label className="block text-zinc-400 mb-1 font-medium">Header Value</label>
                  <div className="bg-zinc-950 border border-zinc-800 rounded focus-within:border-primary h-8">
                    <VariableInput
                      value={auth.header_value || ''}
                      onChange={(newVal) => setAuth({ ...auth, header_value: newVal })}
                      variables={activeVariables}
                      placeholder="key_value or {{API_KEY}}"
                      className="w-full h-full text-xs font-mono"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Scripts Panel (Before & After Hooks for gRPC) */}
        {activeTab === 'scripts' && (
          <ScriptEditorPane
            protocol="grpc"
            activeSubTab={hookScriptTab}
            onSubTabChange={setHookScriptTab}
            preScript={preRequestScript}
            onPreScriptChange={setPreRequestScript}
            beforeResponseScript={beforeResponseScript}
            onBeforeResponseScriptChange={setBeforeResponseScript}
            postScript={postResponseScript}
            onPostScriptChange={setPostResponseScript}
            priorities={scriptPriorities}
            onPriorityChange={(phase, value) =>
              setScriptPriorities((prev) => {
                const next = { ...prev };
                if (value === 0) delete next[phase];
                else next[phase] = value;
                return next;
              })
            }
            chains={scriptChains}
            tests={hookTests}
            logs={hookLogs}
          />
        )}

        {activeTab === 'options' && (
          <div className="space-y-4 max-w-2xl text-xs">
            {/* Group 1: Connection & Security */}
            <div className="bg-zinc-900/40 border border-zinc-800 rounded-md p-4 space-y-3">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Connection & Security
              </h4>
              <div className="space-y-3">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={useTls}
                    onChange={(e) => setUseTls(e.target.checked)}
                    className="mt-0.5 rounded bg-zinc-950 border-zinc-700 text-primary focus:ring-0"
                  />
                  <div>
                    <span className="text-zinc-200 font-medium block">
                      Enable TLS / SSL Encryption
                    </span>
                    <span className="text-zinc-500 text-[11px]">
                      Encrypt communication channel using Transport Layer Security.
                    </span>
                  </div>
                </label>

                <div>
                  <label className="block text-zinc-400 font-medium mb-1">
                    Authority / Host Header Override
                  </label>
                  <input
                    type="text"
                    value={authorityOverride}
                    onChange={(e) => setAuthorityOverride(e.target.value)}
                    placeholder="e.g. auth-service.internal or custom :authority"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-700"
                  />
                  <span className="text-[10px] text-zinc-500 block mt-1">
                    Overrides the pseudo <code>:authority</code> header for routing behind reverse proxies or Envoy ingresses.
                  </span>
                </div>
              </div>
            </div>

            {/* Group 2: Deadlines & Message Limits */}
            <div className="bg-zinc-900/40 border border-zinc-800 rounded-md p-4 space-y-3">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Deadlines & Message Framing
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-zinc-400 font-medium mb-1">
                    Call Timeout (seconds)
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="600"
                    value={timeoutSeconds}
                    onChange={(e) => setTimeoutSeconds(e.target.value)}
                    placeholder="30"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-700"
                  />
                  <span className="text-[10px] text-zinc-500 block mt-1">
                    Cancel RPC execution if no response received before deadline.
                  </span>
                </div>

                <div>
                  <label className="block text-zinc-400 font-medium mb-1">
                    Max Message Limit (MB)
                  </label>
                  <Select
                    value={maxMsgSizeMb}
                    onChange={setMaxMsgSizeMb}
                    options={[
                      { value: '4', label: '4 MB (Standard default)' },
                      { value: '16', label: '16 MB (Medium payloads)' },
                      { value: '64', label: '64 MB (Large streaming batches)' },
                      { value: '256', label: '256 MB (Very large)' },
                    ]}
                    fontMono
                  />
                  <span className="text-[10px] text-zinc-500 block mt-1">
                    Maximum incoming protobuf byte frame threshold.
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'specification' && (() => {
          const streamTag = formatGrpcStreamTag(
            currentMethodObj?.stream_type || streamType,
            currentMethodObj?.is_client_streaming,
            currentMethodObj?.is_server_streaming
          );

          const reqFields =
            currentMethodObj?.request_fields && currentMethodObj.request_fields.length > 0
              ? currentMethodObj.request_fields.map((f) => ({ name: f.name, type: f.field_type }))
              : specSamplePayload
              ? extractFieldsFromSamplePayload(specSamplePayload)
              : schemaSamplePayload
              ? extractFieldsFromSamplePayload(schemaSamplePayload)
              : [];

          const resFields =
            currentMethodObj?.response_fields && currentMethodObj.response_fields.length > 0
              ? currentMethodObj.response_fields.map((f) => ({ name: f.name, type: f.field_type }))
              : lastGrpcResponse?.body && typeof lastGrpcResponse.body === 'object'
              ? extractFieldsFromSamplePayload(lastGrpcResponse.body)
              : [];

          return (
            <EndpointSpecificationView
              serviceName={shortServiceName || selectedService}
              methodName={selectedMethod || (currentMethodObj?.name ?? '')}
              badge={{
                label: streamTag,
                variant: streamTag === 'Unary' ? 'unary' : 'stream',
              }}
              request={
                currentMethodObj
                  ? {
                      typeName: currentMethodObj.input_type || 'Empty',
                      fields: reqFields,
                    }
                  : null
              }
              response={
                currentMethodObj
                  ? {
                      typeName: currentMethodObj.output_type || 'Empty',
                      fields: resFields,
                    }
                  : null
              }
              schemas={currentServiceObj?.schemas}
              enums={schemaEnums}
              emptyMessage="Select a gRPC service and method above to view its protobuf type definitions."
            />
          );
        })()}
      </div>

      {conflictModalData && (
        <ConflictDiffModal
          isOpen={true}
          localEndpoint={endpoint}
          remoteEndpoint={conflictModalData.remoteEndpoint}
          localConfig={conflictModalData.localConfig}
          onOverwrite={handleForceOverwrite}
          onDiscardLocal={handleDiscardLocalEdits}
          onClose={() => setConflictModalData(null)}
        />
      )}
    </div>
  );
};
