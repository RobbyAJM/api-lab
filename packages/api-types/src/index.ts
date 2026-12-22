export type Role = 'admin' | 'developer';
export type Protocol = 'http' | 'grpc' | 'fix';
export type CollectionType = 'normal' | 'grpc' | 'swagger';
export type InvitationStatus = 'pending' | 'accepted' | 'revoked';
/** Admin-facing state of an invitation code, derived by the server from status + expiry. */
export type InvitationState = 'active' | 'expired' | 'revoked' | 'used';

export interface UserSummary {
  id: string;
  email: string;
  name: string;
  role: string;
  theme?: string;
  avatar?: string;
  totp_enabled?: boolean;
}

export interface UpdateProfileDto {
  name?: string;
  avatar?: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: Role;
  require_2fa?: boolean;
}

export interface WorkspaceMemberPreview {
  user_id: string;
  name: string;
  avatar: string;
}

/** Per-workspace stats from `GET /workspaces/overview`. */
export interface WorkspaceOverview {
  id: string;
  name: string;
  role: Role;
  require_2fa?: boolean;
  created_at: string;
  /** When the requesting user joined. */
  joined_at: string;
  member_count: number;
  /** First few members by join date (server caps this, currently 5). */
  members: WorkspaceMemberPreview[];
  collection_count: number;
  endpoint_count: number;
  workflow_count: number;
  environment_count: number;
  /** Latest edit to the workspace or anything in it. */
  last_activity_at: string;
}

export interface JoinWorkspaceDto {
  token: string;
}

export interface AuthResponse {
  token: string;
  user: UserSummary;
  workspace?: WorkspaceSummary;
}

export interface ServerTwoFactorConfig {
  enabled: boolean;
  required: boolean;
}

export interface MfaChallengeResponse {
  mfa_required: true;
  challenge_token: string;
  expires_at: string;
}

export type LoginResponse = AuthResponse | MfaChallengeResponse;

export interface TwoFactorStatusResponse {
  server_enabled: boolean;
  server_required: boolean;
  enabled: boolean;
  enabled_at: string | null;
  recovery_codes_remaining: number;
  required_by_workspaces: string[];
}

export interface TwoFactorSetupResponse {
  secret: string;
  otpauth_uri: string;
  qr_svg: string;
}

export interface TwoFactorRecoveryCodesResponse {
  recovery_codes: string[];
}

export interface UpdateWorkspaceDto {
  name?: string;
  require_2fa?: boolean;
}

export type NotificationCategory = 'direct' | 'watching' | 'all';

export interface NotificationItem {
  id: string;
  user_id: string;
  workspace_id?: string | null;
  title: string;
  message: string;
  category: NotificationCategory;
  read: boolean;
  created_at: string;
}

export type UserLocationType =
  | 'http'
  | 'grpc'
  | 'fix'
  | 'workflow'
  | 'settings'
  | 'workspace_settings'
  | 'members'
  | 'environments'
  | 'collection_settings'
  | 'folder_settings'
  | 'idle';

export interface PresenceUserLocation {
  location_type: UserLocationType;
  endpoint_id?: string;
  workflow_id?: string;
  name?: string;
  method?: string;
}

export interface PresenceUser {
  user_id: string;
  name: string;
  email: string;
  avatar: string;
  current_location?: PresenceUserLocation | null;
}

export interface MemberResponse {
  id: string;
  user_id: string;
  email: string;
  name: string;
  role: Role;
  created_at: string;
  /** DiceBear avatar spec; may be missing from older servers. */
  avatar?: string;
  totp_enabled?: boolean;
}

export interface InvitationResponse {
  id: string;
  workspace_id: string;
  token?: string;
  role: Role;
  inviter_id: string;
  expires_at: string | null;
  status: InvitationStatus;
  created_at: string;
  /** Display name of the admin who created it (list endpoint). */
  inviter_name?: string | null;
  /** Missing from servers older than reusable codes. */
  state?: InvitationState;
  /** How many people have joined with this code. */
  use_count?: number;
  last_used_at?: string | null;
  revoked_at?: string | null;
  /** Last time the code text or expiry was edited. */
  updated_at?: string | null;
}

/** PATCH /workspaces/:id/invitations/:invitationId. Only changed fields are sent. */
export interface UpdateInvitationPayload {
  code?: string;
  expires_at?: string | null;
  never_expires?: boolean;
}

export interface CollectionAuthSettings {
  auth_type: 'inherit' | 'none' | 'bearer' | 'basic' | 'custom';
  token?: string;
  username?: string;
  password?: string;
  header_name?: string;
  header_value?: string;
}

export interface CollectionHeaderSetting {
  key: string;
  value: string;
  enabled?: boolean;
  description?: string;
}

/** The three script hooks a request goes through. */
export type ScriptPhase = 'pre_request' | 'before_response' | 'post_response';

/** One global script on a collection or folder. */
export interface ScriptSetting {
  code: string;
  /** Higher runs first. Equal priority: collection → outer folder → inner folder → request. Default 0. */
  priority?: number;
}

/** Global scripts on a collection or folder; they chain with every ancestor and the request. */
export interface ScriptSettings {
  pre_request?: ScriptSetting;
  before_response?: ScriptSetting;
  post_response?: ScriptSetting;
}

/** Per-phase priority of a request's own scripts (`endpoint.config.script_priorities`). */
export type ScriptPriorities = Partial<Record<ScriptPhase, number>>;

export interface CollectionSettings {
  auth?: CollectionAuthSettings;
  headers?: CollectionHeaderSetting[];
  timeout_ms?: number;
  description?: string;
  /** Global scripts (also used for folder `settings`). */
  scripts?: ScriptSettings;
}

export interface Collection {
  id: string;
  workspace_id: string;
  name: string;
  settings?: CollectionSettings;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CollectionFolder {
  id: string;
  collection_id: string;
  parent_folder_id?: string | null;
  name: string;
  grpc_url?: string | null;
  swagger_url?: string | null;
  settings?: Record<string, any>;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** Per-phase script execution priority: a whole number, default 0, higher runs first (ties: collection → folders → request). Set in the request's Scripts tab. */
export interface EndpointScriptPriorities {
  pre_request?: number;
  before_response?: number;
  post_response?: number;
}

/**
 * Script keys of an endpoint's JSONB `config`. `config` stays `Record<string, any>`;
 * this documents the typed shape of the script fields.
 */
export interface EndpointScriptConfig {
  /** Runs before the request is sent; may override method/url/body/headers (gRPC payload/metadata). */
  pre_request_script?: string;
  /** Runs after the response arrives, before the viewer and the post-response script; may rewrite the response. */
  before_response_script?: string;
  post_response_script?: string;
  /** Legacy alias of `post_response_script`. */
  post_request_script?: string;
  script_priorities?: EndpointScriptPriorities;
}

/**
 * Wire response kept next to a Before Response-modified one (`original_response`), so the
 * viewer can show the Raw toggle. Absent when no script changed the response.
 */
export interface HttpOriginalResponse {
  headers: Record<string, string>;
  body: string;
  body_base64?: string;
  response_size_bytes: number;
}

export interface GrpcOriginalResponse {
  metadata: Record<string, string>;
  body: any;
  response_size_bytes: number;
}

export interface Endpoint {
  id: string;
  collection_id: string;
  folder_id?: string | null;
  name: string;
  protocol: Protocol;
  config: Record<string, any>;
  sort_order: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface Environment {
  id: string;
  workspace_id: string;
  name: string;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface VariableResponse {
  id: string;
  environment_id: string;
  key: string;
  value: string;
  is_sensitive: boolean;
  /** The signed-in user's private override; `null` = falls back to `value`. */
  local_value?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SavedResponse {
  id: string;
  endpoint_id: string;
  workspace_id: string;
  created_by: string;
  status_code: number;
  response_headers: Record<string, string>;
  response_body: string;
  response_time_ms: number;
  response_size_bytes: number;
  created_at: string;
  updated_at: string;
}

export interface HttpAuth {
  auth_type: 'inherit' | 'none' | 'bearer' | 'basic' | 'custom';
  token?: string;
  username?: string;
  password?: string;
  header_name?: string;
  header_value?: string;
}

export interface HttpExecutionRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  query_params: [string, string][];
  body?: string;
  body_type?: 'none' | 'json' | 'text' | 'form' | 'multipart' | 'binary';
  auth?: HttpAuth;
  timeout_ms?: number;
  /** Follow redirects only within the original origin (used when sending credentials). */
  same_origin_redirects?: boolean;
}

export interface HttpExecutionResponse {
  status_code: number;
  status_text: string;
  response_time_ms: number;
  /** Body size after undoing any `Content-Encoding`. */
  response_size_bytes: number;
  /** One value per name. Repeated headers are joined with `, `, `Set-Cookie` with a newline. */
  headers: Record<string, string>;
  body: string;
  /** Exact bytes of a binary body, as Base64; `body` is then only a lossy rendering. */
  body_base64?: string;
  error?: string;
  /** Present when a Before Response script changed this response; holds the response as received. */
  original_response?: HttpOriginalResponse;
}

export interface GrpcExecutionRequest {
  server_address: string;
  service: string;
  method: string;
  metadata: Record<string, string>;
  payload: any;
  timeout_ms?: number;
  use_tls?: boolean;
  auth?: HttpAuth;
}

export interface GrpcExecutionResponse {
  status_code: number;
  status_message: string;
  response_time_ms: number;
  response_size_bytes: number;
  metadata: Record<string, string>;
  body: any;
  error?: string;
  /** Present when a Before Response script changed this response; holds the response as received. */
  original_response?: GrpcOriginalResponse;
}

export interface GrpcReflectionRequest {
  server_address: string;
  use_tls?: boolean;
  /** Metadata sent with every reflection call (e.g. `authorization`). */
  metadata?: Record<string, string>;
}

export interface GrpcFieldSummary {
  name: string;
  field_type: string;
}

export interface GrpcMethodSummary {
  name: string;
  input_type: string;
  output_type: string;
  is_client_streaming?: boolean;
  is_server_streaming?: boolean;
  stream_type?: 'unary' | 'omni_stream' | 'bidi_stream';
  request_fields?: GrpcFieldSummary[];
  response_fields?: GrpcFieldSummary[];
}

export interface GrpcServiceSummary {
  name: string;
  methods: GrpcMethodSummary[];
  schemas?: Record<string, GrpcFieldSummary[]>;
}

export interface GrpcReflectionResponse {
  services: GrpcServiceSummary[];
  schemas?: Record<string, GrpcFieldSummary[]>;
  error?: string;
}

export interface GrpcSamplePayloadRequest {
  server_address: string;
  service: string;
  method: string;
  use_tls?: boolean;
  /** Metadata sent with the reflection call used to build the sample. */
  metadata?: Record<string, string>;
}

export interface GrpcSamplePayloadResponse {
  payload: any;
  enums?: Record<string, string[]>;
  error?: string;
}

export type FixTransport = 'direct' | 'stunnel_managed' | 'stunnel_external';

export interface FixStunnelOptions {
  executable: string;
  local_host: string;
  local_port: string;
  ca_file: string;
  client_cert_file: string;
  client_key_file: string;
  verify_peer: boolean;
}

export interface FixConnectRequest {
  host: string;
  port: string;
  begin_string: string;
  sender_comp_id: string;
  target_comp_id: string;
  heartbeat_seconds: number;
  username: string;
  password: string;
  reset_seq_num_on_logon: boolean;
  transport: FixTransport;
  stunnel: FixStunnelOptions;
}

export interface FixEndpointConfig extends FixConnectRequest {
  message_draft?: string;
}

export type FixEventKind = 'state' | 'message' | 'transport' | 'error';

export type FixSessionStatus =
  | 'connecting'
  | 'transport_ready'
  | 'logon_sent'
  | 'logged_on'
  | 'disconnecting'
  | 'disconnected'
  | 'error';

export type FixLogLevel = 'info' | 'warn' | 'error';

export type FixDirection = 'in' | 'out';

export type FixMessageField = [string, string];

export interface FixSensitiveField {
  field_index: number;
  tag: string;
  value: string;
}

export interface FixMessageEvent {
  direction: FixDirection;
  raw: string;
  fields: FixMessageField[];
  sensitive_fields?: FixSensitiveField[];
  message_type: string;
  sequence_number?: number;
  is_admin: boolean;
  timestamp: string;
}

export interface FixSessionEvent {
  kind: FixEventKind;
  timestamp: string;
  status?: FixSessionStatus;
  level?: FixLogLevel;
  detail?: string;
  message?: FixMessageEvent;
}

export interface WsSyncEvent {
  workspace_id: string;
  entity: string;
  action: string;
  entity_id: string;
}

// === Workflows ===

export const MAX_WORKFLOW_FILE_BYTES = 512 * 1024;

export type WorkflowNodeType =
  | 'start'
  | 'http_request'
  | 'grpc_unary'
  | 'grpc_stream'
  | 'fix_session'
  | 'fix_send'
  | 'evaluate'
  | 'display'
  | 'assert'
  | 'condition'
  | 'transform'
  | 'file_asset'
  | 'note'
  | 'loop';

export type WorkflowRunMode = 'test' | 'live';
export type WorkflowRunStatus = 'passed' | 'failed' | 'stopped' | 'error';
export type WorkflowScriptOverrideMode = 'inherit' | 'override' | 'append' | 'disable';
export type WorkflowKeyValueOverrideMode = 'merge' | 'replace';
export type WorkflowTriggerType = 'manual' | 'test' | 'live';
export type WorkflowDisplayFormat = 'auto' | 'tests' | 'json' | 'text' | 'table' | 'custom';

export interface WorkflowEvaluateInputBinding {
  id: string;
  name: string;
  path?: string;
}

export type WorkflowAssertionOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'matches_regex'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'exists'
  | 'not_exists'
  | 'is_empty'
  | 'not_empty'
  | 'type_is'
  | 'in_list'
  | 'length_eq'
  | 'length_gt';

export interface WorkflowAssertionRule {
  id: string;
  name?: string;
  enabled?: boolean;
  /** Target expression, e.g. status_code, body.json.data.id, header.content-type, metadata.x-id, tag.55, tag.270[0], msg_type, var.token */
  target: string;
  operator: WorkflowAssertionOperator;
  expected?: string;
}

export interface WorkflowExtractorRule {
  id: string;
  enabled?: boolean;
  variable: string;
  /** Source path, e.g. body.json.token, header.set-cookie, body.order_id, tag.270, tag.55 */
  source: string;
}

/**
 * `temporary` (default): reset to its defined value at the start of every run.
 * `persistent`: the value survives runs and is written back into the workflow definition
 * after each run (via its `rule` and/or `pm.workflow.variables.set`).
 */
export type WorkflowVariableType = 'temporary' | 'persistent';

/** Built-in update applied to a persistent variable after each run. */
export interface WorkflowVariableRule {
  type: 'increment';
  /** Amount added to the numeric value after each run (may be negative). */
  step: number;
}

export interface WorkflowVariableItem {
  id: string;
  key: string;
  value: string;
  enabled?: boolean;
  /** Missing = `temporary` (back-compat with definitions saved before variable types). */
  type?: WorkflowVariableType;
  /** Only used when `type === 'persistent'`. */
  rule?: WorkflowVariableRule | null;
}

export interface WorkflowMultipartFileBinding {
  field_name: string;
  workflow_file_id?: string;
  text_value?: string;
  enabled?: boolean;
}

export interface WorkflowStreamRateGuard {
  debounce_ms?: number;
  throttle_ms?: number;
  max_concurrency?: number;
  drop_policy?: 'drop' | 'latest_only' | 'queue';
  max_triggers?: number;
}

export interface WorkflowNodeData {
  label: string;
  endpoint_id?: string;
  /** Cached display snapshot for broken-reference awareness */
  endpoint_name?: string;
  endpoint_collection_name?: string;
  endpoint_protocol?: Protocol;
  endpoint_method?: string;
  endpoint_target?: string;

  /** Start node */
  trigger_type?: WorkflowTriggerType;
  variables?: WorkflowVariableItem[];
  stop_on_failure?: boolean;
  timeout_ms?: number;

  /** HTTP / gRPC / FIX input overrides */
  override_method?: string;
  override_url?: string;
  override_path_variables?: [string, string, boolean?][];
  override_headers?: [string, string, boolean?][];
  override_headers_mode?: WorkflowKeyValueOverrideMode;
  override_query_params?: [string, string, boolean?][];
  override_query_params_mode?: WorkflowKeyValueOverrideMode;
  override_body_type?: 'inherit' | 'none' | 'json' | 'text' | 'form' | 'multipart' | 'binary';
  override_body?: string;
  override_body_enabled?: boolean;
  override_auth?: HttpAuth;
  override_timeout_ms?: number;
  multipart_bindings?: WorkflowMultipartFileBinding[];
  binary_file_id?: string;
  override_server_address?: string;
  override_use_tls?: boolean | null;
  override_metadata?: [string, string, boolean?][];
  override_metadata_mode?: WorkflowKeyValueOverrideMode;
  override_payload?: string;
  override_fix_host?: string;
  override_fix_port?: string;
  override_sender_comp_id?: string;
  override_target_comp_id?: string;

  /** Pre-request / Post-response script overrides */
  pre_script_mode?: WorkflowScriptOverrideMode;
  override_pre_script?: string;
  before_response_script_mode?: WorkflowScriptOverrideMode;
  override_before_response_script?: string;
  post_script_mode?: WorkflowScriptOverrideMode;
  override_post_script?: string;
  /**
   * Global-script chain entries switched off on this node, by id
   * `<sourceType>:<sourceId>:<phase>` (e.g. `collection:<id>:pre_request`). Everything
   * not listed runs (checked by default).
   */
  disabled_inherited_scripts?: string[];

  /** Stream / FIX listener settings */
  on_logon_messages?: string[];
  include_admin_messages?: boolean;
  match_rules?: WorkflowAssertionRule[];
  rate_guard?: WorkflowStreamRateGuard;
  test_expect_count?: number;
  test_timeout_ms?: number;

  /** FIX Send action node */
  target_fix_node_id?: string;
  fix_message_template?: string;

  /** Evaluate node */
  evaluate_language?: 'js' | 'ts';
  evaluate_inputs?: WorkflowEvaluateInputBinding[];
  evaluate_script?: string;

  /** Display node */
  display_format?: WorkflowDisplayFormat;
  display_wrap?: boolean;
  /** Custom display script (`display_format: 'custom'`), see `pm.workflow.display.show`. */
  display_script?: string;

  /** Note / Text annotation node */
  note_text?: string;

  /** Condition / Assert node */
  condition_mode?: 'all' | 'any';
  rules?: WorkflowAssertionRule[];
  assertion_script?: string;

  /** Transform / Delay node */
  transform_mode?: 'map' | 'script' | 'delay';
  delay_ms?: number;
  script?: string;
  extractors?: WorkflowExtractorRule[];

  /** Loop / For container node: runs child nodes `loop_count` times */
  loop_count?: number;
  /** Keep iterating after an iteration fails (default: stop at the first failed iteration) */
  loop_continue_on_error?: boolean;

  /** File asset node */
  workflow_file_id?: string;
  file_name?: string;
  file_content_type?: string;
  file_size_bytes?: number;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  position: { x: number; y: number };
  width?: number;
  height?: number;
  /** Container node id (Loop). When set, `position` is relative to the parent container. */
  parentId?: string;
  data: WorkflowNodeData;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  label?: string;
  animated?: boolean;
}

export interface WorkflowSettings {
  stop_on_failure?: boolean;
  animate_edges?: boolean;
  default_timeout_ms?: number;
}

export interface WorkflowDefinition {
  schema_version: number;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  variables?: WorkflowVariableItem[];
  settings?: WorkflowSettings;
}

export interface WorkflowFileMeta {
  id: string;
  workflow_id: string;
  workspace_id: string;
  name: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Workflow {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  definition: WorkflowDefinition;
  sort_order: number;
  version: number;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
  files?: WorkflowFileMeta[];
}

export interface WorkflowSummary {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  sort_order: number;
  version: number;
  node_count: number;
  protocols: Protocol[];
  file_count: number;
  last_run_status?: WorkflowRunStatus | null;
  last_run_at?: string | null;
  last_run_version?: number | null;
  last_run_is_draft?: boolean;
  last_run_by_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkflowRunUser {
  id: string;
  name: string;
  email: string;
  avatar: string;
}

export interface WorkflowRunStepSummary {
  nodeId: string;
  nodeLabel: string;
  nodeType?: WorkflowNodeType;
  protocol?: Protocol;
  status: string;
  statusCodeLabel?: string;
  targetLabel?: string;
  durationMs: number;
  error?: string;
  assertionsPassed: number;
  assertionsFailed: number;
  failedAssertions?: string[];
  triggerIndex?: number;
  /** Entry (Start) node that triggered this step */
  startNodeId?: string;
  startNodeLabel?: string;
  /** Zero-based loop iteration that produced this step (inside a Loop container) */
  loopIndex?: number;
}

export interface WorkflowRunSummaryMeta {
  protocols?: Protocol[];
  nodeCount?: number;
  edgeCount?: number;
  passedSteps?: number;
  failedSteps?: number;
  skippedSteps?: number;
  stopOnFailure?: boolean;
  envSyncedKeys?: string[];
  triggerCount?: number;
  firstErrorNodeId?: string;
  firstErrorNodeLabel?: string;
  firstErrorMessage?: string;
}

export interface WorkflowRunSummaryPayload {
  steps?: WorkflowRunStepSummary[];
  meta?: WorkflowRunSummaryMeta;
  [key: string]: any;
}

export interface WorkflowRun {
  id: string;
  workflow_id: string;
  workspace_id: string;
  triggered_by?: string | null;
  triggered_by_user?: WorkflowRunUser | null;
  workflow_version?: number | null;
  workflow_is_draft?: boolean;
  environment_id?: string | null;
  environment_name?: string | null;
  client_version?: string | null;
  mode: WorkflowRunMode;
  status: WorkflowRunStatus;
  total_steps: number;
  passed_assertions: number;
  failed_assertions: number;
  duration_ms: number;
  summary: WorkflowRunSummaryPayload;
  started_at: string;
  finished_at?: string | null;
}

export interface WorkspaceEndpointSummary extends Endpoint {
  collection_name: string;
  collection_type?: CollectionType;
  folder_path?: string[];
}
