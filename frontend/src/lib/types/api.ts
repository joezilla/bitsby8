import type { TerminalType } from '$lib/terminal/emulation';

export type { TerminalType };

/** Types mirroring the backend API responses. */

export interface ServerStatus {
  serial: {
    connected: boolean;
    device: string | null;
    baudRate: number;
    configuredPort: string;
    configuredBaudRate: number;
  };
  diskServing: {
    enabled: boolean;
    running: boolean;
  };
  multiClient?: {
    enabled: boolean;
    writeMaster: string;
    clients: ConnectedClient[];
  };
  drives: DriveState[];
  system: {
    version: string;                // "2.0.0" — upstream semver
    build: string | null;           // "149+g76c38eb.dirty.1783199368" — git-derived revision
    commit: string | null;          // "76c38eb"
    dirty: boolean;
    builtAt: string | null;         // ISO-8601 UTC
    uptimeSeconds: number;
    latestVersion: string | null;   // newest release on GitHub, null before first poll
    latestUrl: string | null;       // release page URL
    updateAvailable: boolean;
    updateCheckedAt: string | null; // ISO-8601 UTC
  };
  timestamp: string;
}

export interface DriveState {
  id: number;
  mounted: boolean;
  filename: string | null;
  fullPath: string | null;
  readonly: boolean;
  headLoaded: boolean;
  track: number;
  lastIo: number | null; // epoch ms of most recent successful r/w; null if never
  // Copy-on-write backing for a read-only image: writes go to a throwaway
  // scratch (master untouched); `dirty` flips once the guest has written.
  transient?: boolean;
  dirty?: boolean;
}

export interface TerminalStatus {
  connected: boolean;
  device: string | null;
  config: TerminalConfig;
  preferred: {
    port?: string;
    baud?: number;
  };
}

export interface TerminalConfig {
  baudRate: number;
  dataBits: number;
  stopBits: number;
  parity: string;
  flowControl: string;
}

export interface DiskImageInfo {
  name: string;
  size: number;
  description: string;
  notes: string;
  /** Free-form tags. */
  tags?: string[];
  /** True when hardware requirements are recorded. */
  hasRequirements?: boolean;
  /** Most recent instance start with this image mounted. */
  lastRun?: { profileRef: string; startedAt: string } | null;
  /** Only with `compatibleWith`: deterministic match against that profile. */
  compat?: CompatResult;
  ranWithThisProfile?: boolean;
}

/** A catalog card an image needs, by name (any version), with config pins. */
export interface CardRequirement {
  name: string;
  config?: Record<string, number | string | boolean>;
  optional?: boolean;
  note?: string;
}

/** Hardware a disk image needs to boot, in Machine Profile terms. */
export interface DiskRequirements {
  cpuKind?: 'i8080' | 'z80';
  /** Minimum contiguous RAM from 0000H, in KB. */
  minRamKB?: number;
  cards: CardRequirement[];
}

export type CompatStatus = 'compatible' | 'partial' | 'incompatible' | 'unknown';

export interface CompatResult {
  status: CompatStatus;
  reasons: { level: 'ok' | 'warn' | 'error' | 'info'; message: string }[];
}

/** One instance start with this image mounted. */
export interface DiskRun {
  id: number;
  drive: number;
  profileRef: string;
  instanceId: string;
  readonly: boolean;
  startedAt: string;
  /** Linked Jev postmortem — an advisory judgment, not a fact. */
  postmortem: { id: string; outcome: string | null; confidence: number | null } | null;
}

export interface DiskMetadata {
  filename: string;
  tags: string[];
  requirements: DiskRequirements | null;
  runs: DiskRun[];
}

/** A machine's hardware, laid out for quick-tagging its disks. */
export interface HardwareSpec {
  cpuKind: 'i8080' | 'z80';
  ramKB: number;
  cards: {
    id: string;
    name: string;
    type: string;
    config: Record<string, number | string | boolean>;
    /** Config keys worth pinning by default (ports, addresses). */
    suggestedPins: string[];
    /** Memory/CPU board, covered by ramKB / cpuKind instead. */
    structural: boolean;
  }[];
}

/** Result of importing a disk archive zip. */
export interface DiskArchiveImportResult {
  /** True when the zip carried a bitsby8 manifest (else plain images, no metadata). */
  withMetadata: boolean;
  imported: {
    filename: string;
    /** Its name in the archive, when renamed on a clash. */
    originalFilename?: string;
    overwritten: boolean;
    size: number;
    tags: string[];
    hasRequirements: boolean;
    warnings: string[];
  }[];
  skipped: { filename: string; reason: string }[];
}

export interface RankedImage {
  filename: string;
  compat: CompatResult;
  ranWithThisProfile: boolean;
}

export interface SnapshotInfo {
  id: string;
  disk_filename: string;
  label: string;
  size_bytes: number;
  created_at: string;
}

/** Per-image behavior when the guest writes to a read-only mount. */
export type ReadonlyWritePolicy = 'inherit' | 'error' | 'transient';

export interface ConnectedClient {
  id: string;
  clientId: string | null;
  transport: 'websocket';
  connectedAt: number;
}

export interface ClientDrive {
  drive: number;
  filename: string | null;
  readonly: boolean;
  // 'override' operator-pinned · 'global' inherited from the served spindle ·
  // 'profile' from a VM instance's own definition · 'none' empty.
  source: 'override' | 'global' | 'profile' | 'none';
  dirty: boolean;
}

export interface ClientBay {
  clientId: string;
  name: string;
  connected: boolean;
  connectedAt: number | null;
  isMaster: boolean;
  hasSplinters: boolean;
  drives: ClientDrive[];
  /** This client is a virtual machine instance (clientId `inst:<id>`). */
  isInstance: boolean;
  /** The instance id when isInstance, else null. */
  instanceId: string | null;
  /** Whether that instance still exists — false ⇒ an orphan from a deleted machine. */
  instanceExists: boolean;
}

export interface CassetteInfo {
  name: string;
  size: number;
  description: string;
  notes: string;
}

export interface ScriptInfo {
  name: string;
  size: number;
}

export type PrimitiveKind = 'card' | 'chip';

/** A Catalog Card Definition (Bitsby8) — a versioned S-100 primitive. */
export interface CardDefinition {
  id: string; // name@version
  name: string;
  version: string;
  digest: string;
  type: string;
  kind: PrimitiveKind;
  maker: string | null;
  summary: string | null;
  capabilities: string[];
  manifest: Record<string, unknown>;
  entry: string | null;
  source: string;
  createdAt: string;
}

export interface CatalogFacets {
  kinds: string[];
  types: string[];
  makers: string[];
  capabilities: string[];
}

export interface CatalogListing {
  cards: CardDefinition[];
  facets: CatalogFacets;
}

export interface CardFootprint {
  ports: number[];
  irq: number | null;
}

export interface CardVersion {
  id: string;
  version: string;
  digest: string;
  source: string;
  createdAt: string;
}

export interface CardDetail {
  card: CardDefinition;
  footprint: CardFootprint | null;
  skills: string;
  versions: CardVersion[];
  usedBy: string[];
}

export interface ProfileMemoryRegion {
  id: string;
  base: number;
  size: number;
  kind: 'ram' | 'rom' | 'mmio';
  image?: string; // base64
  /** EEPROM mode: CPU writes to this ('rom') region stick for the life of a
   *  running instance instead of being silently discarded. */
  writable?: boolean;
}

export interface ProfileCardInstance {
  id: string;
  ref: string;
  config?: Record<string, unknown>;
}

/** A Machine Profile (Bitsby8) — a declarative machine as a versioned Primitive. */
export interface MachineProfile {
  id: string; // name@version
  name: string;
  version: string;
  digest: string;
  cpuKind: 'i8080' | 'z80';
  clock: { hz: number } | 'max';
  resetVector: number;
  memory: ProfileMemoryRegion[];
  cards: ProfileCardInstance[];
  consoleCardId?: string;
  notes: string | null;
  /** Run-cockpit front-panel LED grouping default (metadata, not hardware). */
  panelBase: 'oct' | 'hex';
  /** Fold operator a–z keystrokes to A–Z at the console RX for upper-case-only
   *  machines (SOLOS-class). Metadata, not hardware. */
  uppercaseInput: boolean;
  /** Console terminal dialect the machine's software is installed for. Metadata. */
  terminalType: TerminalType;
  source: string;
  createdAt: string;
}

export interface MachinePresetInfo {
  id: string;
  name: string;
  description: string;
}

export interface Collision {
  kind: 'port' | 'irq' | 'memory' | 'cpu';
  resource: string;
  offenders: string[];
  port?: number;
}

export interface CardClaim {
  cardId: string;
  ref: string;
  ports: number[];
  irq: number | null;
}

/** A resolved memory region for the address-space ribbon (Story 5.3). */
export interface MemoryBand {
  id: string;
  base: number;
  size: number;
  kind: 'ram' | 'rom' | 'mmio' | string;
  source: 'profile' | 'card';
}

export interface ProfileValidation {
  ok: boolean;
  collisions: Collision[];
  claims: CardClaim[];
  memoryMap: MemoryBand[];
  /** Non-blocking advisories (e.g. the boot vector doesn't point into ROM).
   *  Deterministic — computed from the profile, always present. */
  warnings: string[];
  /** Optional Jev-backed boot-readiness advisory. Present only when requested,
   *  enabled by the operator, and the call succeeded — so absence means "no
   *  advice", never "no problems". Judgments, not facts: never gate on these. */
  advisory?: ProfileAdvisory;
}

/** One soft, semantic finding about whether a profile will actually boot. */
export interface AdvisoryFinding {
  id: string;
  label: string;
  detail: string;
  /** Probability of the affirmative proposition. ~0.5 means genuinely split. */
  probability: number;
  severity: 'info' | 'warn';
}

export interface ProfileAdvisory {
  findings: AdvisoryFinding[];
  bootReadiness: { score: number; legend: Record<string, string>; confidence: number } | null;
  model: string;
  /** Some evidence was unavailable (e.g. an unsaved profile has no disk bindings). */
  degraded: boolean;
}

/** A Jev-classified session outcome for a machine instance (advisory AI). */
export interface InstancePostmortem {
  id: string;
  instanceId: string;
  profileRef: string | null;
  outcome: string;
  outcomeDescription: string;
  confidence: number;
  probabilities: Record<string, number>;
  findings: { id: string; label: string; probability: number }[];
  model: string;
  transcriptBytes: number;
  /** A middle chunk was elided to fit the token budget. Usually harmless. */
  middleOmitted: boolean;
  /** The rolling buffer had already lost the START of the session, so a
   *  boot-related verdict was reached without the boot output. */
  bootOutputMissing: boolean;
  createdAt: string;
  persisted: boolean;
}

/** A running machine's front-panel state (cockpit Phase 3). */
export interface FrontPanelState {
  pc: number; sp: number; a: number; f: number;
  b: number; c: number; d: number; e: number; h: number; l: number;
  halted: boolean;
  /** Interrupt-enable flip-flop (INTE lamp). */
  inte: boolean;
  /** A maskable interrupt is asserted (INT lamp). */
  intPending: boolean;
  /** 8080 status byte of the last instruction (machine-cycle lamps). */
  status: number;
  running: boolean;
  addr: number;
  data: number;
  resetVector: number;
}

export type FrontPanelAction =
  | 'run' | 'stop' | 'step' | 'reset' | 'examine' | 'examNext' | 'deposit' | 'depNext';

/** A CPU available to a Machine Profile (Story 5.3). */
export interface CpuInfo {
  kind: 'i8080' | 'z80' | string;
  name: string;
  maker?: string;
  ref?: string;
}

export interface DiskBinding {
  drive: number;
  filename: string;
  readonly: boolean;
  dirty: boolean;
}

export interface InstanceSnapshot {
  id: string;
  instanceId: string;
  profileRef: string;
  label: string | null;
  disks: { drive: number; filename: string }[];
  createdAt: string;
}

/** A virtual Machine Instance's dashboard status (Bitsby8). */
export interface InstanceStatus {
  id: string;
  clientId: string;
  profileRef: string;
  transient: boolean;
  status: 'defined' | 'running' | 'stopped';
  driver: 'operator' | 'api' | 'mcp';
  cpuKind: string;
  effectiveHz?: number;
  targetHz?: number | 'max';
  uptimeSeconds?: number;
  headless: boolean;
  /** Run-cockpit front-panel LED grouping default, from the profile. */
  panelBase: 'oct' | 'hex';
  /** Console terminal dialect the machine speaks (profile metadata or launch override). */
  terminalType: TerminalType;
  disks: DiskBinding[];
}

export interface SerialPortInfo {
  path: string;
  resolvedPath: string;
  persistentPaths: {
    byId?: string;
    byPath?: string;
  };
  manufacturer?: string;
  serialNumber?: string;
  pnpId?: string;
  vendorId?: string;
  productId?: string;
  recommended: string;
}

export interface ReplayProgress {
  state: 'running' | 'completed' | 'cancelled' | 'error';
  bytesSent: number;
  totalBytes: number;
  percentComplete: number;
  fileName: string;
  error?: string;
}

export interface CpmFileInfo {
  user: number;
  filename: string;
  extension: string;
  size: number;
  readonly: boolean;
  system: boolean;
  extents: number;
}

// ---------------------------------------------------------------------------
// Config section shapes — mirror the Zod schemas in src/config.ts.
// Every field is optional so a section PUT can carry a partial patch.
// ---------------------------------------------------------------------------

export interface SerialSection {
  port?: string;
  baud?: number;
  drive0?: string | null;
  drive1?: string | null;
  drive2?: string | null;
  drive3?: string | null;
  readonly?: number[];
  // Global default for guest writes to a read-only image (per-image policy
  // overrides it). Restart-required, like the rest of the Serial section.
  readonlyWritePolicy?: ReadonlyWritePolicy;
}

export interface WebSection {
  web?: boolean;
  webPort?: number;
  webHost?: string;
  // Machine-only token — sent on set, never echoed on GET.
  apiKey?: string | null;
  // Human login password — plaintext on send, hashed server-side.
  // Never echoed on GET. Empty string clears the current password.
  adminPassword?: string | null;
}

export interface McpSection {
  enableMcpHttp?: boolean;
}

export interface DiskServingSection {
  // TCP-based (WebSocket) FDC transport. On by default — absent means
  // enabled; only an explicit false disables it.
  enableWsTransport?: boolean;
}

export interface TerminalSection {
  terminalPort?: string;
  terminalBaud?: number;
  terminalAutoconnect?: boolean;
  terminalBackspaceMode?: 'del' | 'bs';
  terminalLocalEcho?: boolean;
  terminalCrMode?: 'cr' | 'crlf';
}

export interface LoggingSection {
  verbose?: boolean;
  debug?: boolean;
  logFile?: string | null;
}

export interface DataSection {
  dataDir?: string | null;
  terminalOnly?: boolean;
}

/** Advisory-AI provider block. Install-time, restart-required — it holds a
 *  credential, so `apiKey` is sent on set and never echoed back on GET (the
 *  section comes back with `apiKeySet` instead). */
export interface JevSection {
  enabled?: boolean;
  apiKey?: string | null;
  /** The FULL endpoint URL, not a base to append a path to. */
  endpointUrl?: string;
  model?: string;
  timeoutMs?: number;
}

/** The `jev` subtree as GET returns it — redacted, with presence only. */
export interface JevSectionRead {
  enabled?: boolean;
  endpointUrl?: string;
  model?: string;
  timeoutMs?: number;
  apiKey?: undefined;
}

/** USB keyboard → terminal serial port (Linux). Install-time defaults,
 *  restart-required; `enabled`/`device` also have live overrides in settings. */
export interface KeyboardSection {
  enabled?: boolean;
  /** 'auto' or a path under /dev/input/. */
  device?: string;
  layout?: 'us';
  grab?: boolean;
  backspace?: 'bs' | 'del';
  enter?: 'cr' | 'crlf' | 'lf';
  helperPath?: string;
}

export interface KeyboardDevice {
  name: string;
  path: string;
}

export interface KeyboardCaptureStatus {
  supported: boolean;
  enabled: boolean;
  state: 'disabled' | 'waiting' | 'capturing' | 'error';
  deviceSetting: string;
  device: string | null;
  grabbed: boolean;
  keysSent: number;
  keysDropped: number;
  lastError: string | null;
}

/** The live (DB-backed) half of keyboard capture, as /api/settings returns it. */
export interface KeyboardSettings {
  keyboardCaptureEnabled: boolean | null;
  keyboardCaptureDevice: string | null;
  keyboardDefaults: { enabled: boolean; device: string };
  keyboardDevices: KeyboardDevice[];
  keyboardStatus: KeyboardCaptureStatus | null;
}

/** The hardware serial terminal's dialect, as /api/settings returns it. */
export interface TerminalTypeSettings {
  /** Live override; null = inherit the config-file default. */
  terminalType: TerminalType | null;
  terminalTypeDefault: TerminalType;
  terminalTypeEffective: TerminalType;
}

export type ConfigDoc = SerialSection &
  WebSection &
  McpSection &
  DiskServingSection &
  TerminalSection &
  LoggingSection &
  DataSection & { jev?: JevSectionRead; keyboard?: KeyboardSection };

export interface ConfigStatus {
  // Read-only baseline shipped by the package (e.g. /etc/fdcsds/fdcsds.config.json).
  // Editable by an admin, never by the daemon.
  packageConfigFilePath: string | null;
  // Writable runtime overrides file (e.g. /var/lib/fdcsds/fdcsds.overrides.json).
  // Every UI-driven save lands here, shallow-merged on top of the baseline.
  overrideConfigFilePath: string | null;
  // Alias for overrideConfigFilePath — kept one release for old frontends.
  configFilePath: string | null;
  writable: boolean;
  mtimeMs: number | null;
  systemdManaged: boolean;
  startupEpoch: number;
  apiKeySet: boolean;
  /** Whether the `jev` section carries a credential. Presence only. */
  jevApiKeySet?: boolean;
  adminPasswordSet: boolean;
  mcpHttpEnabled: boolean;
  mcpHttpLive: boolean;
  mcpHttpSessions: number;
  // TCP-based disk serving (WebSocket FDC transport) — on by default.
  wsTransportEnabled: boolean;
  wsTransportConnected: boolean;
  configReadonly: boolean;
  etag?: string;
}
