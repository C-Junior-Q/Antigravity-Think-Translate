/**
 * Think Translate Sidecar backend.
 *
 * Read-only watcher for the active conversation's transcript.jsonl:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Features:
 * - Isolated dual-mode config (`local` vs `api`) so local GGUF management and
 *   external/cloud API probing never collide or overwrite each other.
 * - Lightweight hit-based dynamic glossary (~2-5 KB RAM, zero dependencies):
 *   only terms actually present in the current thinking block are injected.
 * - Token-by-token SSE streaming into memory with adaptive browser polling.
 * - Managed local llama-server Start/Stop lifecycle with automatic cleanup on
 *   plugin exit.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const IS_WIN = process.platform === 'win32';
const PICKER_TIMEOUT_MS = 120_000;
const PREFERRED_LOCAL_MODEL = 'Qwen3.5-0.8B-UD-Q4_K_XL.gguf';

const ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V2_HINT_RE = /^[A-Za-z0-9_-]{1,255}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const MAX_CACHE_ENTRIES = 500;
const MAX_GLOSSARY_HITS = 12;
const REQUEST_TIMEOUT_MS = 90_000;
const HEALTH_TIMEOUT_MS = 2_500;
const PROBE_TIMEOUT_MS = 4_000;
const SERVER_START_TIMEOUT_MS = 30_000;

const SYSTEM_PROMPT =
  '你是资深软件工程与技术翻译助手。将下面 AI 模型的英文思考过程准确、自然、简洁地翻译为简体中文。保留代码、文件路径、命令、变量名、专有名词和模型名原文，不要添加任何解释、前缀或评论，只输出译文。';

const DEFAULT_GLOSSARY = [
  'NetworkManager', 'systemd', 'Wayland', 'Vulkan', 'GGUF', 'llama.cpp',
  'Sidecar', 'Hook', 'MCP', 'SSE', 'DOM', 'API', 'JSON', 'JSONL',
  'Token', 'Context', 'Prompt', 'Schema', 'Cache', 'Sandbox', 'OOM',
  'dBm', 'ISP', 'AP', 'traceroute', 'beacon', 'CGNAT',
  'Git', 'Docker', 'Node.js', 'Python', 'TypeScript', 'Electron', 'CLI', 'RPC',
];

function isQualifiedId(id) {
  if (typeof id !== 'string' || id.includes('..')) return false;
  const parts = id.split('/');
  if (parts[0] === 'v1' && parts.length === 4) {
    return (
      V1_REALM_RE.test(parts[1]) &&
      V1_ACTOR_RE.test(parts[2]) &&
      V1_LEAF_RE.test(parts[3])
    );
  }
  if (parts[0] === 'v2' && parts.length === 5) {
    return (
      V1_REALM_RE.test(parts[1]) &&
      V1_ACTOR_RE.test(parts[2]) &&
      V2_HINT_RE.test(parts[3]) &&
      V1_LEAF_RE.test(parts[4])
    );
  }
  return false;
}

const isValidId = (id) =>
  typeof id === 'string' && (ID_RE.test(id) || isQualifiedId(id));

function isSafeGgufName(name) {
  return (
    typeof name === 'string' &&
    name.length > 5 &&
    /\.gguf$/i.test(name) &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    !name.includes('\0')
  );
}

function normalizeDirPath(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return '';
  if (s.includes('\0')) return null;
  if (s === '~') {
    s = homedir();
  } else if (s.startsWith('~/') || s.startsWith('~\\')) {
    s = join(homedir(), s.slice(2));
  }
  return resolvePath(s);
}

function getCandidateServerNames() {
  return IS_WIN
    ? ['llama-server.exe', 'llama-server.cmd', 'llama-server.bat']
    : ['llama-server'];
}

function isDirSync(dirPath) {
  if (!dirPath) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isFileSync(filePath) {
  if (!filePath) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findServerInDir(dirPath, candidates) {
  for (const exe of candidates) {
    const p = join(dirPath, exe);
    if (isFileSync(p)) return p;
  }
  return '';
}

function resolveLlamaBinary(rawDir) {
  const dir = normalizeDirPath(rawDir);
  if (dir === null) {
    return { dir: '', binPath: '', found: false, reason: '路径包含非法字符' };
  }
  if (!dir) {
    return { dir: '', binPath: '', found: false, reason: '未设置 llama.cpp 路径' };
  }
  if (!existsSync(dir)) {
    return { dir, binPath: '', found: false, reason: '路径不存在' };
  }

  const candidates = getCandidateServerNames();
  let st;
  try {
    st = statSync(dir);
  } catch {
    return { dir, binPath: '', found: false, reason: '无法读取路径' };
  }

  if (st.isFile()) {
    const base = basename(dir);
    const matched = candidates.some((c) =>
      IS_WIN ? base.toLowerCase() === c.toLowerCase() : base === c,
    );
    if (matched) {
      return { dir: dirname(dir), binPath: dir, found: true, reason: '' };
    }
    return { dir, binPath: '', found: false, reason: '文件不是 llama-server 可执行程序' };
  }

  if (!st.isDirectory()) {
    return { dir, binPath: '', found: false, reason: '路径不是有效的目录或可执行文件' };
  }

  const subdirs = [
    '',
    'llama-vulkan',
    'llama-cuda',
    'llama-cpu',
    'bin',
    join('build', 'bin', 'Release'),
    join('build', 'bin'),
    'Release',
  ];
  for (const sub of subdirs) {
    const checkDir = sub ? join(dir, sub) : dir;
    if (!isDirSync(checkDir)) continue;
    const hit = findServerInDir(checkDir, candidates);
    if (hit) return { dir, binPath: hit, found: true, reason: '' };
  }

  // Fallback: scan one level of immediate subdirectories
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          !d.name.startsWith('.') &&
          d.name !== 'node_modules' &&
          d.name !== 'models',
      )
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const hit = findServerInDir(join(dir, entry.name), candidates);
      if (hit) return { dir, binPath: hit, found: true, reason: '' };
    }
  } catch {
    // ignore unreadable directory entries
  }

  return {
    dir,
    binPath: '',
    found: false,
    reason: IS_WIN ? '目录中未找到 llama-server.exe' : '目录中未找到 llama-server',
  };
}

function detectDefaultLlamaDir() {
  const candidates = [
    join(homedir(), 'Documents', 'llama.cpp', 'llama-vulkan'),
    join(homedir(), 'Documents', 'llama.cpp', 'build', 'bin', 'Release'),
    join(homedir(), 'Documents', 'llama.cpp', 'build', 'bin'),
    join(homedir(), 'Documents', 'llama.cpp'),
  ];
  for (const c of candidates) {
    if (resolveLlamaBinary(c).found) return c;
  }
  return '';
}

function detectDefaultModelsDir(llamaDir = '') {
  const normLlama = normalizeDirPath(llamaDir);
  const rawCandidates = [
    normLlama ? join(normLlama, 'models') : '',
    normLlama ? join(dirname(normLlama), 'models') : '',
    join(homedir(), 'Documents', 'llama.cpp', 'models'),
  ];
  const seen = new Set();
  for (const c of rawCandidates) {
    if (!c) continue;
    const key = IS_WIN ? c.toLowerCase() : c;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isDirSync(c)) return c;
  }
  return '';
}

function listLocalGgufs(modelsDir) {
  const dir = normalizeDirPath(modelsDir);
  if (!dir) return [];
  try {
    if (!isDirSync(dir)) return [];
    const entries = readdirSync(dir)
      .filter((f) => isSafeGgufName(f))
      .sort((a, b) => a.localeCompare(b));
    return entries.map((file) => {
      let sizeBytes = 0;
      try {
        sizeBytes = statSync(join(dir, file)).size;
      } catch {
        sizeBytes = 0;
      }
      return {
        file,
        sizeBytes,
        sizeGiB: Number((sizeBytes / 1024 ** 3).toFixed(2)),
      };
    });
  } catch {
    return [];
  }
}

function defaultLocalModelFile(modelsDir) {
  const models = listLocalGgufs(modelsDir);
  if (models.some((m) => m.file === PREFERRED_LOCAL_MODEL)) {
    return PREFERRED_LOCAL_MODEL;
  }
  return models[0]?.file || '';
}

function resolveAppDataDir() {
  const override = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (override && override.trim() === override && isAbsolute(override)) {
    const resolved = resolvePath(override);
    if (existsSync(join(resolved, 'brain'))) return resolved;
  }
  const execData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execData) {
    for (let d = resolvePath(execData); d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return appData;
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

function resolveDataDir(appData) {
  return process.env.PLUGIN_DATA || join(appData, 'plugin_data', 'think-translate');
}

const APP_DATA = resolveAppDataDir();
const DATA_DIR = resolveDataDir(APP_DATA);
const CONFIG_PATH = join(DATA_DIR, 'config.json');
const CACHE_PATH = join(DATA_DIR, 'cache.json');

console.log(`[think-translate] appData=${APP_DATA} dataDir=${DATA_DIR}`);

function brainPrefix(appData) {
  try {
    const real = realpathSync(join(appData, 'brain'));
    return real.endsWith(sep) ? real : real + sep;
  } catch {
    return '';
  }
}

function startsWithPathPrefix(target, prefix) {
  if (IS_WIN) {
    return target.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return target.startsWith(prefix);
}

function safeTranscriptPath(appData, convId) {
  if (!isValidId(convId)) return null;
  const root = resolvePath(appData, 'brain');
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const candidate = resolvePath(
    root,
    ...convId.split('/'),
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!startsWithPathPrefix(candidate, rootPrefix)) return null;
  if (!existsSync(candidate)) return null;
  const realRoot = brainPrefix(appData);
  if (!realRoot) return null;
  try {
    const realFile = realpathSync(candidate);
    if (!startsWithPathPrefix(realFile, realRoot)) return null;
    if (!statSync(realFile).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeApiBase(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function buildEndpointUrl(apiBase, suffix) {
  const base = String(apiBase || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  const cleanSuffix = String(suffix || '').replace(/^\/+/, '');
  if (/\/v1$/i.test(base)) {
    return `${base}/${cleanSuffix}`;
  }
  return `${base}/v1/${cleanSuffix}`;
}

function parsePort(raw, fallback = 9000) {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n;
  return fallback;
}

function extractLoopbackPort(apiBase) {
  try {
    const url = new URL(apiBase);
    const host = url.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
      return null;
    }
    if (url.port) return Number(url.port);
    return url.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

const VALID_ACCEL_MODES = new Set(['auto', 'gpu', 'cpu']);
const DEVICE_PROBE_TTL_MS = 30_000;
const DEVICE_PROBE_TIMEOUT_MS = 3_000;

function normalizeAccelMode(raw, legacyGpuAccel) {
  if (typeof raw === 'string' && VALID_ACCEL_MODES.has(raw)) return raw;
  if (typeof legacyGpuAccel === 'boolean') return legacyGpuAccel ? 'gpu' : 'cpu';
  return 'auto';
}

function parseExtraArgs(raw) {
  if (raw === undefined || raw === null) return { ok: true, raw: '', args: [] };
  if (typeof raw !== 'string') {
    return { ok: false, error: '自定义参数必须是字符串' };
  }
  const normalized = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!normalized) return { ok: true, raw: '', args: [] };
  if (normalized.includes('\0')) {
    return { ok: false, error: '自定义参数包含非法空字符' };
  }
  if (normalized.length > 1024) {
    return { ok: false, error: '自定义参数过长（最多 1024 字符）' };
  }
  const args = [];
  let current = '';
  let quote = null;
  let inToken = false;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < normalized.length && normalized[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) {
    return { ok: false, error: '自定义参数存在未闭合的引号' };
  }
  if (inToken) args.push(current);
  return { ok: true, raw: normalized, args };
}

function buildDefaultLlamaArgs(profile) {
  const shared = [
    '--threads', '-1',
    '-c', '8192',
    '-b', '2048',
    '-ub', '512',
    '--jinja',
    '--parallel', '1',
    '--no-warmup',
    '--cache-reuse', '128',
    '--sleep-idle-seconds', '1800',
  ];
  if (profile === 'gpu') {
    return [
      '-ngl', '99',
      '--flash-attn', 'on',
      '--cache-type-k', 'q8_0',
      '--cache-type-v', 'q8_0',
      ...shared,
    ];
  }
  if (profile === 'gpu-auto') {
    return [
      '-ngl', '99',
      '--flash-attn', 'auto',
      ...shared,
    ];
  }
  return [
    '--device', 'none',
    '-ngl', '0',
    '--flash-attn', 'auto',
    ...shared,
  ];
}

function defaultArgsPreview() {
  return {
    auto: buildDefaultLlamaArgs('gpu-auto').join(' '),
    gpu: buildDefaultLlamaArgs('gpu').join(' '),
    cpu: buildDefaultLlamaArgs('cpu').join(' '),
  };
}

function atomicWriteJson(filePath, value, opts = {}) {
  const payload = JSON.stringify(value, null, 2);
  const tmp = `${filePath}.${process.pid}.tmp`;
  const writeOpts = opts.mode ? { encoding: 'utf-8', mode: opts.mode } : { encoding: 'utf-8' };
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmp, payload, writeOpts);
    try {
      renameSync(tmp, filePath);
    } catch {
      writeFileSync(filePath, payload, writeOpts);
      try {
        unlinkSync(tmp);
      } catch {
        // ignore temp cleanup failure
      }
    }
    if (opts.mode && !IS_WIN) {
      try {
        chmodSync(filePath, opts.mode);
      } catch {
        // ignore chmod failure on unsupported filesystems
      }
    }
  } catch (err) {
    console.error(`[think-translate] Failed to write ${filePath}:`, err.message);
  }
}

// ---------------------------------------------------------------------------
// Hit-Based Dynamic Glossary
// ---------------------------------------------------------------------------

function normalizeGlossary(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    items = raw.split(/[,\n，、;；]+/);
  } else {
    return [...DEFAULT_GLOSSARY];
  }
  const seen = new Set();
  const out = [];
  for (const entry of items) {
    if (typeof entry !== 'string') continue;
    const term = entry.trim();
    if (!term || term.length > 64) continue;
    const dedupeKey = term.length <= 3 ? term : term.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(term);
    if (out.length >= 200) break;
  }
  return out;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchGlossaryTerms(text, glossary) {
  if (!text || !Array.isArray(glossary) || glossary.length === 0) return [];
  const hits = [];
  for (const term of glossary) {
    if (typeof term !== 'string' || !term) continue;
    const startsWord = /[A-Za-z0-9]/.test(term[0]);
    const endsWord = /[A-Za-z0-9]/.test(term[term.length - 1]);
    const prefix = startsWord ? '(?<![A-Za-z0-9_])' : '';
    const suffix = endsWord ? '(?![A-Za-z0-9_])' : '';
    const flags = term.length <= 3 ? '' : 'i';
    const re = new RegExp(`${prefix}${escapeRegex(term)}${suffix}`, flags);
    if (re.test(text)) {
      hits.push(term);
      if (hits.length >= MAX_GLOSSARY_HITS) break;
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Isolated Dual-Mode Config & LRU Cache
// ---------------------------------------------------------------------------

function makeDefaultConfig() {
  const llamaDir = detectDefaultLlamaDir();
  const modelsDir = detectDefaultModelsDir(llamaDir);
  return {
    providerMode: 'local', // 'local' | 'api'
    local: {
      llamaDir,
      modelsDir,
      port: 9000,
      modelFile: defaultLocalModelFile(modelsDir),
      autoStart: false,
      accelMode: 'auto',
      extraArgs: '',
    },
    api: {
      apiBase: '',
      model: '',
      apiKey: '',
    },
    autoTranslate: true,
    persistCache: false,
    glossary: [...DEFAULT_GLOSSARY],
  };
}

function loadConfig() {
  const def = makeDefaultConfig();
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
    if (!raw || typeof raw !== 'object') return def;

    // New dual-mode schema
    if (raw.providerMode === 'local' || raw.providerMode === 'api') {
      let llamaDir = def.local.llamaDir;
      if (raw.local?.llamaDir !== undefined && typeof raw.local.llamaDir === 'string') {
        const norm = normalizeDirPath(raw.local.llamaDir);
        llamaDir = norm === null ? def.local.llamaDir : norm;
      }
      let modelsDir = def.local.modelsDir;
      if (raw.local?.modelsDir !== undefined && typeof raw.local.modelsDir === 'string') {
        const norm = normalizeDirPath(raw.local.modelsDir);
        modelsDir = norm === null ? def.local.modelsDir : norm;
      }
      const localFile =
        modelsDir &&
        isSafeGgufName(raw.local?.modelFile) &&
        existsSync(join(modelsDir, raw.local.modelFile))
          ? raw.local.modelFile
          : defaultLocalModelFile(modelsDir);
      return {
        providerMode: raw.providerMode,
        local: {
          llamaDir,
          modelsDir,
          port: parsePort(raw.local?.port, def.local.port),
          modelFile: localFile,
          autoStart:
            typeof raw.local?.autoStart === 'boolean'
              ? raw.local.autoStart
              : def.local.autoStart,
          accelMode: normalizeAccelMode(raw.local?.accelMode, raw.local?.gpuAccel),
          extraArgs:
            typeof raw.local?.extraArgs === 'string'
              ? raw.local.extraArgs.replace(/[\r\n]+/g, ' ').trim()
              : '',
        },
        api: {
          apiBase: normalizeApiBase(raw.api?.apiBase) || '',
          model: typeof raw.api?.model === 'string' ? raw.api.model.trim() : '',
          apiKey: typeof raw.api?.apiKey === 'string' ? raw.api.apiKey : '',
        },
        autoTranslate:
          typeof raw.autoTranslate === 'boolean'
            ? raw.autoTranslate
            : def.autoTranslate,
        persistCache:
          typeof raw.persistCache === 'boolean'
            ? raw.persistCache
            : def.persistCache,
        glossary:
          raw.glossary !== undefined
            ? normalizeGlossary(raw.glossary)
            : [...DEFAULT_GLOSSARY],
      };
    }

    // Legacy flat schema migration
    const legacyBase = normalizeApiBase(raw.apiBase) || 'http://127.0.0.1:9000';
    const legacyPort = extractLoopbackPort(legacyBase) || 9000;
    const localFile =
      def.local.modelsDir &&
      isSafeGgufName(raw.localModelFile) &&
      existsSync(join(def.local.modelsDir, raw.localModelFile))
        ? raw.localModelFile
        : def.local.modelFile;
    return {
      providerMode: 'local',
      local: {
        llamaDir: def.local.llamaDir,
        modelsDir: def.local.modelsDir,
        port: parsePort(legacyPort, 9000),
        modelFile: localFile,
        autoStart: Boolean(raw.autoStartServer),
        accelMode: 'auto',
        extraArgs: '',
      },
      api: {
        apiBase: legacyBase,
        model: '',
        apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
      },
      autoTranslate:
        typeof raw.autoTranslate === 'boolean'
          ? raw.autoTranslate
          : def.autoTranslate,
      persistCache:
        typeof raw.persistCache === 'boolean'
          ? raw.persistCache
          : def.persistCache,
      glossary: [...DEFAULT_GLOSSARY],
    };
  } catch {
    return def;
  }
}

function getActiveEndpoint(cfg) {
  if (cfg.providerMode === 'api') {
    return {
      mode: 'api',
      apiBase: cfg.api.apiBase || '',
      model: cfg.api.model || '',
      apiKey: cfg.api.apiKey || '',
    };
  }
  const file = cfg.local.modelFile || defaultLocalModelFile(cfg.local.modelsDir);
  return {
    mode: 'local',
    apiBase: `http://127.0.0.1:${parsePort(cfg.local.port, 9000)}`,
    model: file ? file.replace(/\.gguf$/i, '') : '',
    apiKey: '',
  };
}

function publicConfig(cfg) {
  const active = getActiveEndpoint(cfg);
  return {
    providerMode: cfg.providerMode,
    local: {
      llamaDir: cfg.local.llamaDir || '',
      modelsDir: cfg.local.modelsDir || '',
      port: cfg.local.port,
      modelFile: cfg.local.modelFile,
      autoStart: cfg.local.autoStart,
      accelMode: normalizeAccelMode(cfg.local.accelMode),
      extraArgs: cfg.local.extraArgs || '',
      defaultArgsPreview: defaultArgsPreview(),
    },
    api: {
      apiBase: cfg.api.apiBase,
      model: cfg.api.model,
      hasApiKey: Boolean(cfg.api.apiKey),
    },
    autoTranslate: cfg.autoTranslate,
    persistCache: cfg.persistCache,
    glossary: cfg.glossary,
    activeApiBase: active.apiBase,
    activeModel: active.model,
  };
}

let config = loadConfig();

function loadCache() {
  const map = new Map();
  if (!config.persistCache) return map;
  try {
    const parsed = JSON.parse(readFileSync(CACHE_PATH, 'utf-8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) {
        if (
          Array.isArray(item) &&
          typeof item[0] === 'string' &&
          item[1] &&
          typeof item[1].translation === 'string'
        ) {
          map.set(item[0], item[1]);
        }
      }
    }
  } catch {
    // fresh cache
  }
  while (map.size > MAX_CACHE_ENTRIES) {
    map.delete(map.keys().next().value);
  }
  return map;
}

const cache = loadCache();
let cacheSaveTimer = null;

function scheduleCacheSave() {
  if (!config.persistCache) return;
  if (cacheSaveTimer) return;
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null;
    if (!config.persistCache) return;
    atomicWriteJson(CACHE_PATH, { entries: [...cache.entries()] });
  }, 400);
  cacheSaveTimer.unref?.();
}

function cacheKeyFor(model, thinking, matchedTerms) {
  const termSig = Array.isArray(matchedTerms) ? matchedTerms.join(',') : '';
  return sha256(`${model}\0${termSig}\0${thinking}`);
}

function cacheGet(key) {
  const val = cache.get(key);
  if (!val) return null;
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function cacheSet(key, val) {
  cache.delete(key);
  cache.set(key, val);
  while (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
  scheduleCacheSave();
}

// ---------------------------------------------------------------------------
// Managed Local llama-server Process Lifecycle
// ---------------------------------------------------------------------------

let managedProc = null;
let managedBinPath = '';
let managedModelPath = '';
let managedModelFile = '';
let managedPort = null;
let managedAccelMode = 'auto';
let managedActualBackend = 'cpu';
let managedExtraArgs = '';
let managedFallbackNote = '';
let managedState = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
let managedError = null;
let managedStderrTail = '';
let startPromise = null;
let launchGen = 0;
let pickerActive = false;

const deviceProbeCache = new Map();

function parseListDevicesOutput(output) {
  const devices = [];
  const lines = String(output ?? '').split(/\r?\n/);
  const re = /^\s*([A-Za-z0-9_-]+):\s+(.+?)(?:\s+\((\d+)\s*MiB(?:,\s*(\d+)\s*MiB\s+free)?\))?\s*$/;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const id = m[1];
    if (/^cpu\d*$/i.test(id)) continue;
    if (/^available$/i.test(id)) continue;
    devices.push({
      id,
      name: m[2].trim(),
      totalMiB: m[3] ? Number(m[3]) : null,
      freeMiB: m[4] ? Number(m[4]) : null,
    });
  }
  return devices;
}

async function probeLlamaDevices(binPath) {
  if (!binPath || !existsSync(binPath)) return { ok: false, devices: [] };
  const cached = deviceProbeCache.get(binPath);
  if (cached && Date.now() - cached.at < DEVICE_PROBE_TTL_MS) {
    return cached.result;
  }
  const result = await new Promise((resolve) => {
    let output = '';
    let settled = false;
    let proc;
    try {
      proc = spawn(binPath, ['--list-devices'], {
        cwd: dirname(binPath),
        windowsHide: true,
        shell: IS_WIN && /\.(cmd|bat)$/i.test(binPath),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, devices: [] });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({ ok: false, devices: [] });
    }, DEVICE_PROBE_TIMEOUT_MS);
    proc.stdout.on('data', (d) => { output += String(d ?? ''); });
    proc.stderr.on('data', (d) => { output += String(d ?? ''); });
    proc.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, devices: [] });
    });
    proc.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        devices: parseListDevicesOutput(output),
      });
    });
  });
  deviceProbeCache.set(binPath, { at: Date.now(), result });
  return result;
}

function appendStderrTail(chunk) {
  managedStderrTail = (managedStderrTail + String(chunk ?? '')).slice(-2048);
}

async function probeModelsEndpoint(apiBase, apiKey = '', timeoutMs = HEALTH_TIMEOUT_MS) {
  const endpoint = buildEndpointUrl(apiBase, 'models');
  if (!endpoint) {
    return { online: false, models: [], error: '未配置 API Base URL' };
  }
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, { headers, signal: controller.signal });
    if (!res.ok) return { online: false, models: [], error: `HTTP ${res.status}` };
    const data = await res.json();
    const models = Array.isArray(data?.data)
      ? data.data.map((m) => m?.id).filter((id) => typeof id === 'string')
      : [];
    return { online: true, models, error: null };
  } catch (err) {
    return {
      online: false,
      models: [],
      error: err?.name === 'AbortError' ? '连接超时' : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForHealth(port, procRef) {
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (managedProc !== procRef || procRef.exitCode !== null) {
      return false;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) return true;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function stopManagedServer() {
  launchGen += 1;
  const proc = managedProc;
  managedProc = null;
  managedState = 'stopped';
  managedError = null;
  managedFallbackNote = '';
  if (!proc || proc.exitCode !== null) {
    managedBinPath = '';
    managedModelPath = '';
    managedModelFile = '';
    managedPort = null;
    managedAccelMode = 'auto';
    managedActualBackend = 'cpu';
    managedExtraArgs = '';
    return { ok: true, state: 'stopped' };
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const killTimeout = IS_WIN ? 1500 : 3000;
    const killTimer = setTimeout(() => {
      try {
        if (IS_WIN && proc.pid) {
          spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } else {
          proc.kill('SIGKILL');
        }
      } catch {
        // already exited
      }
      finish();
    }, killTimeout);
    proc.once('exit', () => {
      clearTimeout(killTimer);
      finish();
    });
    try {
      if (IS_WIN) {
        proc.kill();
      } else {
        proc.kill('SIGTERM');
      }
    } catch {
      clearTimeout(killTimer);
      finish();
    }
  });
  managedBinPath = '';
  managedModelPath = '';
  managedModelFile = '';
  managedPort = null;
  managedAccelMode = 'auto';
  managedActualBackend = 'cpu';
  managedExtraArgs = '';
  return { ok: true, state: 'stopped' };
}

function killManagedSync() {
  if (!managedProc) return;
  try {
    if (IS_WIN) {
      managedProc.kill();
    } else {
      managedProc.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
  managedProc = null;
}

process.on('exit', killManagedSync);
process.on('SIGTERM', () => {
  killManagedSync();
  process.exit(0);
});
process.on('SIGINT', () => {
  killManagedSync();
  process.exit(0);
});

function buildFullLlamaArgs({ fullPath, port, modelAlias, profile, extraArgsList }) {
  return [
    '-m',
    fullPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    ...buildDefaultLlamaArgs(profile),
    '--alias',
    modelAlias,
    ...extraArgsList,
  ];
}

function killProcSafe(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (IS_WIN) {
      proc.kill();
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

async function waitForProcExit(proc, timeoutMs = 2000) {
  if (!proc || proc.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (IS_WIN && proc.pid) {
        try {
          spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch {
          // ignore
        }
      } else {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      resolve();
    }, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    killProcSafe(proc);
  });
}

function spawnManagedAttempt(binPath, args, myGen, allowFallbackRef) {
  const proc = spawn(binPath, args, {
    cwd: dirname(binPath),
    windowsHide: true,
    shell: IS_WIN && /\.(cmd|bat)$/i.test(binPath),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  managedProc = proc;
  let spawnErr = null;
  let exited = false;
  let exitInfo = '';

  proc.stdout.on('data', () => {
    // drain stdout
  });
  proc.stderr.on('data', appendStderrTail);
  proc.once('error', (err) => {
    spawnErr = String(err?.message || err);
    if (myGen === launchGen && managedProc === proc && !allowFallbackRef.active) {
      managedProc = null;
      managedState = 'error';
      managedError = spawnErr;
    }
  });
  proc.once('exit', (code, signal) => {
    exited = true;
    exitInfo = `进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
      managedStderrTail ? `: ${managedStderrTail.trim().split('\n').slice(-2).join(' | ')}` : ''
    }`;
    if (myGen === launchGen && managedProc === proc) {
      if (allowFallbackRef.active && managedState === 'starting') {
        // Let startPromise perform automatic GPU -> CPU fallback
        return;
      }
      managedProc = null;
      if (managedState === 'starting' || managedState === 'running') {
        managedState = 'error';
        managedError = exitInfo;
      } else {
        managedState = 'stopped';
      }
      managedBinPath = '';
      managedModelPath = '';
      managedModelFile = '';
      managedPort = null;
      managedAccelMode = 'auto';
      managedActualBackend = 'cpu';
      managedExtraArgs = '';
    }
  });

  return {
    proc,
    getFailure: () => spawnErr || (exited ? exitInfo : null),
  };
}

async function startManagedServer(
  requestedFile,
  requestedPort,
  requestedLlamaDir,
  requestedModelsDir,
  requestedAccelMode,
  requestedExtraArgs,
) {
  const accelMode =
    typeof requestedAccelMode === 'string' && VALID_ACCEL_MODES.has(requestedAccelMode)
      ? requestedAccelMode
      : normalizeAccelMode(config.local.accelMode);
  const rawExtra =
    typeof requestedExtraArgs === 'string' ? requestedExtraArgs : config.local.extraArgs;
  const parsedExtra = parseExtraArgs(rawExtra);
  if (!parsedExtra.ok) {
    return { ok: false, error: parsedExtra.error };
  }

  const llamaDirRaw =
    typeof requestedLlamaDir === 'string' ? requestedLlamaDir : config.local.llamaDir;
  const modelsDirRaw =
    typeof requestedModelsDir === 'string' ? requestedModelsDir : config.local.modelsDir;
  const llamaDirNorm = normalizeDirPath(llamaDirRaw);
  const modelsDirNorm = normalizeDirPath(modelsDirRaw);
  if (llamaDirNorm === null) {
    return { ok: false, error: 'llama.cpp 文件夹路径包含非法字符' };
  }
  if (modelsDirNorm === null) {
    return { ok: false, error: '模型文件夹路径包含非法字符' };
  }

  const binInfo = resolveLlamaBinary(llamaDirNorm);
  if (!binInfo.found) {
    return {
      ok: false,
      error: `无法启动本地模型：${binInfo.reason}（请在设置中选择 llama.cpp 文件夹）`,
    };
  }
  if (!modelsDirNorm || !isDirSync(modelsDirNorm)) {
    return {
      ok: false,
      error: '未找到模型文件夹（请在设置中选择 GGUF 模型文件夹）',
    };
  }

  const modelFile = isSafeGgufName(requestedFile)
    ? requestedFile
    : config.local.modelFile || defaultLocalModelFile(modelsDirNorm);
  if (!isSafeGgufName(modelFile)) {
    return { ok: false, error: '未找到可用的本地 .gguf 模型文件' };
  }
  const fullPath = join(modelsDirNorm, modelFile);
  if (!existsSync(fullPath)) {
    return { ok: false, error: `未找到模型文件: ${modelFile}` };
  }

  const port = parsePort(requestedPort, config.local.port || 9000);
  const modelAlias = modelFile.replace(/\.gguf$/i, '');

  // Switch active mode to local WITHOUT touching config.api
  config = {
    ...config,
    providerMode: 'local',
    local: {
      ...config.local,
      llamaDir: llamaDirNorm,
      modelsDir: modelsDirNorm,
      port,
      modelFile,
      accelMode,
      extraArgs: parsedExtra.raw,
    },
  };

  if (
    managedProc &&
    managedProc.exitCode === null &&
    managedBinPath === binInfo.binPath &&
    managedModelPath === fullPath &&
    managedPort === port &&
    managedAccelMode === accelMode &&
    managedExtraArgs === parsedExtra.raw &&
    (managedState === 'running' || managedState === 'starting')
  ) {
    return {
      ok: true,
      state: managedState,
      modelFile,
      model: modelAlias,
      port,
      accelMode,
      actualBackend: managedActualBackend,
      extraArgs: managedExtraArgs,
      fallbackNote: managedFallbackNote,
      pid: managedProc.pid,
    };
  }

  if (managedProc && managedProc.exitCode === null) {
    await stopManagedServer();
  } else {
    const ext = await probeModelsEndpoint(`http://127.0.0.1:${port}`, '', 1200);
    if (ext.online) {
      return {
        ok: false,
        error: `端口 ${port} 已被外部服务占用，请先停止外部 llama-server 或修改本地端口`,
      };
    }
  }

  let initialProfile = 'cpu';
  let actualBackend = 'cpu';
  let allowFallback = false;
  let fallbackNote = '';

  if (accelMode === 'gpu') {
    initialProfile = 'gpu';
    actualBackend = 'gpu';
  } else if (accelMode === 'cpu') {
    initialProfile = 'cpu';
    actualBackend = 'cpu';
  } else {
    const devProbe = await probeLlamaDevices(binInfo.binPath);
    const gpuDevices = devProbe.devices || [];
    if (gpuDevices.length === 0) {
      initialProfile = 'cpu';
      actualBackend = 'cpu';
      fallbackNote = '未检测到 GPU 设备，已自动使用 CPU';
    } else {
      let modelMiB = 0;
      try {
        modelMiB = statSync(fullPath).size / (1024 * 1024);
      } catch {
        modelMiB = 0;
      }
      const reqMiB = Math.ceil(modelMiB * 1.35) + 300;
      const best = gpuDevices.reduce((acc, d) => {
        if (!acc) return d;
        const aFree = acc.freeMiB ?? Number.POSITIVE_INFINITY;
        const dFree = d.freeMiB ?? Number.POSITIVE_INFINITY;
        return dFree > aFree ? d : acc;
      }, null);
      if (best && (best.freeMiB === null || best.freeMiB >= reqMiB)) {
        initialProfile = 'gpu-auto';
        actualBackend = 'gpu';
        allowFallback = true;
      } else {
        initialProfile = 'cpu';
        actualBackend = 'cpu';
        fallbackNote = `可用显存不足（需约 ${reqMiB} MiB），已自动使用 CPU`;
      }
    }
  }

  launchGen += 1;
  const myGen = launchGen;
  managedStderrTail = '';
  managedError = null;
  managedBinPath = binInfo.binPath;
  managedModelPath = fullPath;
  managedModelFile = modelFile;
  managedPort = port;
  managedAccelMode = accelMode;
  managedActualBackend = actualBackend;
  managedExtraArgs = parsedExtra.raw;
  managedFallbackNote = fallbackNote;
  managedState = 'starting';

  const allowFallbackRef = { active: allowFallback };
  const initialArgs = buildFullLlamaArgs({
    fullPath,
    port,
    modelAlias,
    profile: initialProfile,
    extraArgsList: parsedExtra.args,
  });
  const attempt = spawnManagedAttempt(binInfo.binPath, initialArgs, myGen, allowFallbackRef);

  startPromise = (async () => {
    const ok = await waitForHealth(port, attempt.proc);
    if (myGen !== launchGen) return false;
    if (ok) {
      allowFallbackRef.active = false;
      managedState = 'running';
      managedError = null;
      return true;
    }

    if (allowFallbackRef.active) {
      allowFallbackRef.active = false;
      await waitForProcExit(attempt.proc, 1800);
      if (myGen !== launchGen) return false;
      managedStderrTail = '';
      managedError = null;
      managedActualBackend = 'cpu';
      managedFallbackNote = 'GPU 启动失败，已自动回退 CPU';
      managedState = 'starting';
      const cpuArgs = buildFullLlamaArgs({
        fullPath,
        port,
        modelAlias,
        profile: 'cpu',
        extraArgsList: parsedExtra.args,
      });
      const cpuFallbackRef = { active: false };
      const cpuAttempt = spawnManagedAttempt(binInfo.binPath, cpuArgs, myGen, cpuFallbackRef);
      const cpuOk = await waitForHealth(port, cpuAttempt.proc);
      if (myGen !== launchGen) return false;
      if (cpuOk) {
        managedState = 'running';
        managedError = null;
        return true;
      }
      if (managedProc === cpuAttempt.proc) {
        managedState = 'error';
        managedError =
          cpuAttempt.getFailure() ||
          `GPU 与 CPU 回退启动均失败 (${Math.round(SERVER_START_TIMEOUT_MS / 1000)}s)`;
        killProcSafe(cpuAttempt.proc);
      }
      return false;
    }

    if (managedProc === attempt.proc) {
      managedState = 'error';
      managedError =
        attempt.getFailure() ||
        `等待模型加载超时 (${Math.round(SERVER_START_TIMEOUT_MS / 1000)}s)`;
      killProcSafe(attempt.proc);
    }
    return false;
  })().finally(() => {
    if (myGen === launchGen) startPromise = null;
  });

  return {
    ok: true,
    state: 'starting',
    modelFile,
    model: modelAlias,
    port,
    accelMode,
    actualBackend: managedActualBackend,
    extraArgs: managedExtraArgs,
    fallbackNote: managedFallbackNote,
    pid: attempt.proc.pid,
  };
}

// ---------------------------------------------------------------------------
// Native Cross-Platform Folder Picker
// ---------------------------------------------------------------------------

function resolvePickerStartDir(raw) {
  const norm = normalizeDirPath(raw);
  if (!norm || !existsSync(norm)) return '';
  try {
    const st = statSync(norm);
    if (st.isDirectory()) return norm;
    if (st.isFile()) return dirname(norm);
  } catch {
    return '';
  }
  return '';
}

function runPickerProcess(cmd, args, envExtra = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let proc;
    try {
      proc = spawn(cmd, args, {
        env: { ...process.env, ...envExtra },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message || err), enoent: err?.code === 'ENOENT' });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({ code: -1, stdout: '', stderr: '选择对话框超时', enoent: false });
    }, PICKER_TIMEOUT_MS);

    proc.stdout.on('data', (d) => {
      stdout += String(d ?? '');
    });
    proc.stderr.on('data', (d) => {
      stderr += String(d ?? '');
    });
    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err?.message || err), enoent: err?.code === 'ENOENT' });
    });
    proc.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, enoent: false });
    });
  });
}

async function pickFolderNative(title, initialDir) {
  const safeTitle = String(title || '选择文件夹').slice(0, 120);
  const startDir = resolvePickerStartDir(initialDir);

  if (IS_WIN) {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      '$owner.WindowState = "Minimized"',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = $env:THINK_PICK_TITLE',
      '$dlg.ShowNewFolderButton = $false',
      'if ($env:THINK_PICK_INIT -and (Test-Path -LiteralPath $env:THINK_PICK_INIT -PathType Container)) { $dlg.SelectedPath = $env:THINK_PICK_INIT }',
      '$res = $dlg.ShowDialog($owner)',
      '$owner.Dispose()',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Out.Write($dlg.SelectedPath) }',
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const envExtra = { THINK_PICK_TITLE: safeTitle, THINK_PICK_INIT: startDir };
    const tools = ['powershell.exe', 'pwsh.exe'];
    let allEnoent = true;
    for (const exe of tools) {
      const r = await runPickerProcess(
        exe,
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        envExtra,
      );
      if (r.enoent) continue;
      allEnoent = false;
      const picked = r.stdout.replace(/[\r\n]+$/g, '').trim();
      if (r.code !== 0 || !picked) return { ok: true, cancelled: true, path: '' };
      const norm = normalizeDirPath(picked);
      if (!norm) return { ok: false, error: '所选路径无效' };
      return { ok: true, cancelled: false, path: norm };
    }
    if (allEnoent) {
      return {
        ok: false,
        unsupported: true,
        error: '当前系统缺少图形目录选择工具，请直接粘贴文件夹路径',
      };
    }
    return { ok: true, cancelled: true, path: '' };
  }

  if (process.platform === 'darwin') {
    const script = [
      'on run argv',
      'set p to item 1 of argv',
      'set d to item 2 of argv',
      'if d is not "" then',
      'return POSIX path of (choose folder with prompt p default location (POSIX file d))',
      'else',
      'return POSIX path of (choose folder with prompt p)',
      'end if',
      'end run',
    ].join('\n');
    const r = await runPickerProcess('osascript', ['-e', script, safeTitle, startDir]);
    if (r.enoent) {
      return {
        ok: false,
        unsupported: true,
        error: '当前系统缺少图形目录选择工具，请直接粘贴文件夹路径',
      };
    }
    const picked = r.stdout.replace(/[\r\n]+$/g, '').trim();
    if (r.code !== 0 || !picked) return { ok: true, cancelled: true, path: '' };
    const norm = normalizeDirPath(picked);
    if (!norm) return { ok: false, error: '所选路径无效' };
    return { ok: true, cancelled: false, path: norm };
  }

  // Linux: prefer kdialog on KDE, zenity elsewhere
  const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
  const candidates = desktop.includes('kde')
    ? ['kdialog', 'zenity']
    : ['zenity', 'kdialog'];
  let allEnoent = true;
  for (const tool of candidates) {
    const args =
      tool === 'zenity'
        ? [
            '--file-selection',
            '--directory',
            '--title',
            safeTitle,
            ...(startDir
              ? ['--filename', startDir.endsWith('/') ? startDir : `${startDir}/`]
              : []),
          ]
        : ['--getexistingdirectory', startDir || homedir(), '--title', safeTitle];
    const r = await runPickerProcess(tool, args);
    if (r.enoent) continue;
    allEnoent = false;
    const picked = r.stdout.replace(/[\r\n]+$/g, '').trim();
    if (r.code !== 0 || !picked) return { ok: true, cancelled: true, path: '' };
    const norm = normalizeDirPath(picked);
    if (!norm) return { ok: false, error: '所选路径无效' };
    return { ok: true, cancelled: false, path: norm };
  }
  if (allEnoent) {
    return {
      ok: false,
      unsupported: true,
      error: '当前系统缺少图形目录选择工具，请直接粘贴文件夹路径',
    };
  }
  return { ok: true, cancelled: true, path: '' };
}

function getManagedInfo() {
  return {
    state: managedState,
    modelFile: managedModelFile,
    port: managedPort,
    accelMode: managedAccelMode,
    actualBackend: managedActualBackend,
    extraArgs: managedExtraArgs,
    fallbackNote: managedFallbackNote,
    pid: managedProc?.pid || null,
    error: managedError,
  };
}

// ---------------------------------------------------------------------------
// Transcript Reader (incremental byte-offset, UTF-8 safe)
// ---------------------------------------------------------------------------

const transcriptCache = new Map();

function parseThinkingLines(text, out) {
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line || !line.includes('"thinking"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      obj &&
      obj.type === 'PLANNER_RESPONSE' &&
      typeof obj.thinking === 'string' &&
      obj.thinking.trim().length > 0
    ) {
      const thinking = obj.thinking.trim();
      out.push({
        stepIndex: Number.isFinite(Number(obj.step_index))
          ? Number(obj.step_index)
          : out.length,
        model: typeof obj.model === 'string' ? obj.model : '',
        createdAt: typeof obj.created_at === 'string' ? obj.created_at : '',
        thinking,
        hash: sha256(thinking).slice(0, 16),
      });
    }
  }
}

function readThinkingSteps(appData, convId) {
  const filePath = safeTranscriptPath(appData, convId);
  if (!filePath) return [];
  let st;
  try {
    st = statSync(filePath);
  } catch {
    transcriptCache.delete(filePath);
    return [];
  }

  let entry = transcriptCache.get(filePath);
  if (entry && entry.ino === st.ino && entry.mtimeMs === st.mtimeMs && entry.size === st.size) {
    return entry.ephemeral ? entry.steps.concat(entry.ephemeral) : entry.steps;
  }

  if (!entry || entry.ino !== st.ino || st.size < entry.offset) {
    entry = { ino: st.ino, mtimeMs: 0, size: 0, offset: 0, steps: [], ephemeral: null };
  }

  const delta = st.size - entry.offset;
  let ephemeral = null;
  if (delta > 0) {
    let fd;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(delta);
      let bytesRead = 0;
      while (bytesRead < delta) {
        const n = readSync(fd, buf, bytesRead, delta - bytesRead, entry.offset + bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
      const chunk = bytesRead < delta ? buf.subarray(0, bytesRead) : buf;
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        parseThinkingLines(chunk.subarray(0, lastNl + 1).toString('utf-8'), entry.steps);
        entry.offset += lastNl + 1;
      }
      if (lastNl + 1 < chunk.length) {
        const tail = [];
        parseThinkingLines(chunk.subarray(lastNl + 1).toString('utf-8'), tail);
        if (tail.length > 0) ephemeral = tail;
      }
    } catch {
      return entry.steps;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  entry.mtimeMs = st.mtimeMs;
  entry.size = st.size;
  entry.ephemeral = ephemeral;

  if (!transcriptCache.has(filePath) && transcriptCache.size > 32) {
    transcriptCache.delete(transcriptCache.keys().next().value);
  }
  transcriptCache.set(filePath, entry);
  return ephemeral ? entry.steps.concat(ephemeral) : entry.steps;
}

// ---------------------------------------------------------------------------
// Serial Streaming Translation Queue (single concurrency for --parallel 1)
// ---------------------------------------------------------------------------

const queue = [];
const pendingKeys = new Set();
const partials = new Map();
const errors = new Map();
const seenConvSteps = new Map();
let inFlightKey = null;
let workerRunning = false;
let activeAbortController = null;
let activeCancelRequested = false;

function stripThinkingTags(text) {
  let out = String(text ?? '');
  out = out.replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, '');
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  out = out.replace(/<\/?think>/gi, '');
  return out.trimStart();
}

function enqueueTranslation({ thinking, force = false }) {
  if (!thinking || typeof thinking !== 'string') return false;
  const active = getActiveEndpoint(config);
  if (!active.apiBase || !active.model) return false;
  const matchedTerms = matchGlossaryTerms(thinking, config.glossary);
  const key = cacheKeyFor(active.model, thinking, matchedTerms);

  if (!force && cache.has(key)) return false;
  if (inFlightKey === key || pendingKeys.has(key)) return false;

  errors.delete(key);
  pendingKeys.add(key);
  queue.push({
    key,
    thinking,
    apiBase: active.apiBase,
    model: active.model,
    apiKey: active.apiKey,
    mode: active.mode,
    matchedTerms,
  });
  runWorker();
  return true;
}

async function callChatCompletionsStream(job, includeChatTemplateKwargs, onDelta, externalSignal) {
  const endpoint = buildEndpointUrl(job.apiBase, 'chat/completions');
  const headers = { 'Content-Type': 'application/json' };
  if (job.apiKey) {
    headers.Authorization = `Bearer ${job.apiKey}`;
  }
  const maxTokens = Math.min(4096, Math.max(512, Math.ceil(job.thinking.length * 1.2)));
  const isHyMt = /hy-?mt/i.test(job.model);
  const terms = Array.isArray(job.matchedTerms) ? job.matchedTerms : [];

  let messages;
  if (isHyMt) {
    if (terms.length > 0) {
      const termLines = terms.map((t) => `${t} 翻译成 ${t}`).join('\n');
      messages = [
        {
          role: 'user',
          content: `参考下面的翻译：\n${termLines}\n将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${job.thinking}`,
        },
      ];
    } else {
      messages = [
        {
          role: 'user',
          content: `将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${job.thinking}`,
        },
      ];
    }
  } else {
    const sysPrompt =
      terms.length > 0
        ? `${SYSTEM_PROMPT}\n以下出现在原文中的术语必须原样保留英文，不要翻译：${terms.join(', ')}。`
        : SYSTEM_PROMPT;
    messages = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: job.thinking },
    ];
  }

  const body = isHyMt
    ? {
        model: job.model,
        temperature: 0.3,
        top_p: 0.6,
        top_k: 20,
        repeat_penalty: 1.05,
        max_tokens: maxTokens,
        stream: true,
        messages,
      }
    : {
        model: job.model,
        temperature: 0.2,
        max_tokens: maxTokens,
        stream: true,
        messages,
      };
  if (!isHyMt && includeChatTemplateKwargs) {
    body.chat_template_kwargs = { enable_thinking: false };
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    if (controller.signal.aborted) {
      const abortErr = new Error('翻译已中止');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text();
      const err = new Error(`HTTP ${res.status}: ${errText.slice(0, 240)}`);
      err.status = res.status;
      throw err;
    }

    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('application/json') || !res.body) {
      const data = await res.json();
      if (controller.signal.aborted) {
        const abortErr = new Error('翻译已中止');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const content = stripThinkingTags(data?.choices?.[0]?.message?.content ?? '').trim();
      if (content) onDelta(content);
      return content;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let rawText = '';

    while (true) {
      if (controller.signal.aborted) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        const abortErr = new Error('翻译已中止');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        let chunk;
        try {
          chunk = JSON.parse(dataStr);
        } catch {
          continue;
        }
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          rawText += delta;
          onDelta(stripThinkingTags(rawText));
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().startsWith('data:')) {
      const dataStr = buffer.trim().slice(5).trim();
      if (dataStr && dataStr !== '[DONE]') {
        try {
          const chunk = JSON.parse(dataStr);
          const delta = chunk?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            rawText += delta;
          }
        } catch {
          // ignore trailing partial chunk
        }
      }
    }

    return stripThinkingTags(rawText).trim();
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function ensureServerReadyIfConfigured(job) {
  if (job.mode !== 'local' || !config.local.autoStart) return job;
  const probe = await probeModelsEndpoint(job.apiBase, '', 1200);
  if (probe.online) return job;

  const res = await startManagedServer(
    config.local.modelFile,
    config.local.port,
    config.local.llamaDir,
    config.local.modelsDir,
    config.local.accelMode,
    config.local.extraArgs,
  );
  if (!res.ok) {
    throw new Error(res.error || '自动启动本地模型失败');
  }
  if (startPromise) {
    const ready = await startPromise;
    if (!ready) {
      throw new Error(managedError || '自动启动本地模型超时');
    }
  }
  const active = getActiveEndpoint(config);
  return { ...job, apiBase: active.apiBase, model: active.model };
}

async function runWorker() {
  if (workerRunning) return;
  workerRunning = true;
  try {
    while (queue.length > 0) {
      const origJob = queue.shift();
      pendingKeys.delete(origJob.key);
      inFlightKey = origJob.key;
      activeCancelRequested = false;
      activeAbortController = new AbortController();
      const start = Date.now();
      partials.set(origJob.key, { text: '', startedAt: start });
      try {
        const job = await ensureServerReadyIfConfigured(origJob);
        if (activeCancelRequested) continue;
        let translation;
        try {
          translation = await callChatCompletionsStream(
            job,
            true,
            (partial) => {
              partials.set(origJob.key, { text: partial, startedAt: start });
            },
            activeAbortController.signal,
          );
        } catch (err) {
          if (activeCancelRequested) continue;
          if (err && err.status === 400) {
            translation = await callChatCompletionsStream(
              job,
              false,
              (partial) => {
                partials.set(origJob.key, { text: partial, startedAt: start });
              },
              activeAbortController.signal,
            );
          } else {
            throw err;
          }
        }
        if (activeCancelRequested) continue;
        if (!translation) {
          throw new Error('模型返回了空译文');
        }
        const latencyMs = Date.now() - start;
        cacheSet(origJob.key, {
          translation,
          model: job.model,
          matchedTerms: job.matchedTerms,
          latencyMs,
          updatedAt: new Date().toISOString(),
        });
        errors.delete(origJob.key);
      } catch (err) {
        if (!activeCancelRequested) {
          const msg =
            err?.name === 'AbortError'
              ? `翻译超时 (${Math.round(REQUEST_TIMEOUT_MS / 1000)}s)`
              : String(err?.message || err);
          errors.set(origJob.key, { message: msg, at: Date.now() });
        }
      } finally {
        partials.delete(origJob.key);
        inFlightKey = null;
        activeAbortController = null;
        activeCancelRequested = false;
      }
    }
  } finally {
    workerRunning = false;
  }
}

function maybeAutoEnqueue(convId, steps) {
  if (!config.autoTranslate || !convId || steps.length === 0) return;
  let seen = seenConvSteps.get(convId);
  if (!seen) {
    seen = new Set(steps.map((s) => s.hash));
    seenConvSteps.set(convId, seen);
    const latest = steps[steps.length - 1];
    enqueueTranslation({ thinking: latest.thinking, force: false });
    return;
  }
  for (const s of steps) {
    if (!seen.has(s.hash)) {
      seen.add(s.hash);
      enqueueTranslation({ thinking: s.thinking, force: false });
    }
  }
}

function buildStepsResponse(steps) {
  const active = getActiveEndpoint(config);
  return steps.map((s) => {
    const matchedTerms = matchGlossaryTerms(s.thinking, config.glossary);
    const key = cacheKeyFor(active.model, s.thinking, matchedTerms);
    const cached = cacheGet(key);
    let status = 'idle';
    let translation = null;
    let streaming = false;
    let latencyMs = null;
    let error = null;
    let translatedModel = null;

    if (inFlightKey === key) {
      status = 'translating';
      streaming = true;
      const partial = partials.get(key)?.text || '';
      if (partial) {
        translation = partial;
      } else if (cached) {
        translation = cached.translation;
        latencyMs = cached.latencyMs;
        translatedModel = cached.model;
      }
    } else if (pendingKeys.has(key)) {
      status = 'queued';
      if (cached) {
        translation = cached.translation;
        latencyMs = cached.latencyMs;
        translatedModel = cached.model;
      }
    } else if (cached) {
      status = 'done';
      translation = cached.translation;
      latencyMs = cached.latencyMs;
      translatedModel = cached.model;
    } else if (errors.has(key)) {
      status = 'error';
      error = errors.get(key).message;
    }

    return {
      stepIndex: s.stepIndex,
      model: s.model,
      createdAt: s.createdAt,
      thinking: s.thinking,
      hash: s.hash,
      matchedTerms,
      status,
      streaming,
      translation,
      translatedModel,
      latencyMs,
      error,
    };
  });
}

function parsePayload(data) {
  if (!data) return {};
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return {};
    }
  }
  return data;
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, type]] of Object.entries(STATIC)) {
  app.api(
    route,
    () =>
      new Response(readFileSync(join(__dirname, file), 'utf-8'), {
        contentType: type,
      }),
    'GET',
  );
}

app.api(
  '/api/thinking',
  (raw) => {
    const data = parsePayload(raw);
    const convId = data.conversationId || app.config?.conversationId || '';
    const cfg = publicConfig(config);
    if (!convId || !isValidId(convId)) {
      const etag = sha256(`empty|${JSON.stringify(cfg)}`).slice(0, 16);
      if (data.etag && data.etag === etag) {
        return { unchanged: true, etag };
      }
      return {
        conversationId: convId || null,
        steps: [],
        config: cfg,
        queueSize: queue.length,
        inFlight: Boolean(inFlightKey),
        etag,
      };
    }

    const rawSteps = readThinkingSteps(APP_DATA, convId);
    maybeAutoEnqueue(convId, rawSteps);
    const steps = buildStepsResponse(rawSteps);
    const digestInput = JSON.stringify({
      convId,
      cfg,
      queueSize: queue.length,
      inFlight: Boolean(inFlightKey),
      steps: steps.map((s) => [
        s.stepIndex,
        s.hash,
        s.status,
        s.streaming ? 1 : 0,
        s.latencyMs,
        s.error,
        s.translation?.length || 0,
        s.matchedTerms.length,
      ]),
    });
    const etag = sha256(digestInput).slice(0, 20);
    if (data.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }
    return {
      conversationId: convId,
      steps,
      config: cfg,
      queueSize: queue.length,
      inFlight: Boolean(inFlightKey),
      etag,
    };
  },
  'GET',
);

app.api(
  '/api/health',
  async () => {
    const active = getActiveEndpoint(config);
    const probe = await probeModelsEndpoint(active.apiBase, active.apiKey, HEALTH_TIMEOUT_MS);
    const modelsDir = normalizeDirPath(config.local.modelsDir) || '';
    const modelsDirExists = Boolean(modelsDir && isDirSync(modelsDir));
    const localGgufs = listLocalGgufs(modelsDir);
    const binInfo = resolveLlamaBinary(config.local.llamaDir);
    const gpuDevices = binInfo.found
      ? (await probeLlamaDevices(binInfo.binPath)).devices
      : [];
    const managed = getManagedInfo();
    let serverMode;
    if (config.providerMode === 'api') {
      serverMode = probe.online ? 'api_online' : 'api_offline';
    } else if (managed.state === 'starting') {
      serverMode = 'starting';
    } else if (managed.state === 'running' && managedProc) {
      serverMode = probe.online ? 'managed' : 'starting';
    } else if (probe.online) {
      serverMode = 'external';
    } else {
      serverMode = 'offline';
    }
    return {
      platform: process.platform,
      providerMode: config.providerMode,
      online: probe.online,
      models: probe.models,
      activeApiBase: active.apiBase,
      activeModel: active.model,
      error:
        config.providerMode === 'local' && managed.state === 'error' && managed.error
          ? managed.error
          : probe.error,
      localGgufs,
      gpuDevices,
      localPaths: {
        llamaDir: binInfo.dir || '',
        llamaBinPath: binInfo.binPath || '',
        llamaBinFound: binInfo.found,
        llamaBinError: binInfo.reason || '',
        modelsDir,
        modelsDirExists,
        modelsDirCount: localGgufs.length,
      },
      managed,
      serverMode,
    };
  },
  'GET',
);

app.api(
  '/api/pick-folder',
  async (raw) => {
    if (pickerActive) {
      return new Response(
        JSON.stringify({ ok: false, error: '已有一个目录选择对话框正在打开' }),
        { status: 409, contentType: 'application/json' },
      );
    }
    const data = parsePayload(raw);
    pickerActive = true;
    try {
      const result = await pickFolderNative(data.title, data.initialDir);
      if (result.unsupported) {
        return new Response(JSON.stringify(result), {
          status: 501,
          contentType: 'application/json',
        });
      }
      if (!result.ok) {
        return new Response(JSON.stringify(result), {
          status: 400,
          contentType: 'application/json',
        });
      }
      return result;
    } finally {
      pickerActive = false;
    }
  },
  'POST',
);

app.api(
  '/api/probe',
  async (raw) => {
    const data = parsePayload(raw);
    const normalized = normalizeApiBase(data.apiBase);
    if (!normalized) {
      return new Response(
        JSON.stringify({
          ok: false,
          online: false,
          models: [],
          error: 'API Base URL 必须以 http:// 或 https:// 开头',
        }),
        { status: 400, contentType: 'application/json' },
      );
    }
    let key = typeof data.apiKey === 'string' && data.apiKey.trim() ? data.apiKey.trim() : '';
    if (!key && data.useSavedKey && normalized === config.api.apiBase) {
      key = config.api.apiKey || '';
    }
    const probe = await probeModelsEndpoint(normalized, key, PROBE_TIMEOUT_MS);
    return {
      ok: probe.online,
      online: probe.online,
      models: probe.models,
      apiBase: normalized,
      error: probe.error,
    };
  },
  'POST',
);

app.api(
  '/api/server/start',
  async (raw) => {
    const data = parsePayload(raw);
    const result = await startManagedServer(
      data.modelFile,
      data.port,
      data.llamaDir,
      data.modelsDir,
      data.accelMode !== undefined
        ? normalizeAccelMode(data.accelMode)
        : typeof data.gpuAccel === 'boolean'
          ? (data.gpuAccel ? 'gpu' : 'cpu')
          : undefined,
      data.extraArgs,
    );
    if (!result.ok) {
      return new Response(JSON.stringify(result), {
        status: 409,
        contentType: 'application/json',
      });
    }
    return result;
  },
  'POST',
);

app.api(
  '/api/server/stop',
  async () => {
    return stopManagedServer();
  },
  'POST',
);

app.api(
  '/api/translate',
  (raw) => {
    const data = parsePayload(raw);
    const convId = data.conversationId || app.config?.conversationId || '';
    if (!convId || !isValidId(convId)) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: '无效的 conversationId',
          queued: 0,
          queueSize: queue.length,
        }),
        { status: 400, contentType: 'application/json' },
      );
    }
    const steps = readThinkingSteps(APP_DATA, convId);
    const force = Boolean(data.force);
    let queued = 0;

    if (data.all) {
      for (let i = steps.length - 1; i >= 0; i--) {
        if (enqueueTranslation({ thinking: steps[i].thinking, force })) {
          queued += 1;
        }
      }
    } else if (
      data.stepIndex !== undefined &&
      data.stepIndex !== null &&
      data.stepIndex !== ''
    ) {
      const targetIdx = Number(data.stepIndex);
      const target = steps.find((s) => s.stepIndex === targetIdx);
      if (!target) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: `未找到 Step #${targetIdx}`,
            queued: 0,
            queueSize: queue.length,
          }),
          { status: 404, contentType: 'application/json' },
        );
      }
      if (enqueueTranslation({ thinking: target.thinking, force })) {
        queued = 1;
      }
    } else if (steps.length > 0) {
      const latest = steps[steps.length - 1];
      if (enqueueTranslation({ thinking: latest.thinking, force })) {
        queued = 1;
      }
    }

    return { ok: true, queued, queueSize: queue.length, inFlight: Boolean(inFlightKey) };
  },
  'POST',
);

app.api(
  '/api/translate/cancel',
  () => {
    const clearedQueue = queue.length;
    queue.length = 0;
    pendingKeys.clear();
    const cancelledInFlight = Boolean(inFlightKey);
    if (cancelledInFlight) {
      activeCancelRequested = true;
      activeAbortController?.abort();
    }
    return {
      ok: true,
      cancelledInFlight,
      clearedQueue,
      queueSize: 0,
      inFlight: false,
    };
  },
  'POST',
);

app.api(
  '/api/config',
  (raw) => {
    const data = parsePayload(raw);
    const next = {
      ...config,
      local: { ...config.local },
      api: { ...config.api },
      glossary: [...config.glossary],
    };

    if (data.providerMode === 'local' || data.providerMode === 'api') {
      next.providerMode = data.providerMode;
    }

    if (data.local && typeof data.local === 'object') {
      const prevModelsDir = next.local.modelsDir;
      let modelsDirChanged = false;

      if (data.local.llamaDir !== undefined) {
        if (typeof data.local.llamaDir !== 'string') {
          return new Response(
            JSON.stringify({ ok: false, error: 'llama.cpp 文件夹路径必须是字符串' }),
            { status: 400, contentType: 'application/json' },
          );
        }
        const norm = normalizeDirPath(data.local.llamaDir);
        if (norm === null) {
          return new Response(
            JSON.stringify({ ok: false, error: 'llama.cpp 文件夹路径包含非法字符' }),
            { status: 400, contentType: 'application/json' },
          );
        }
        next.local.llamaDir = norm;
      }

      if (data.local.modelsDir !== undefined) {
        if (typeof data.local.modelsDir !== 'string') {
          return new Response(
            JSON.stringify({ ok: false, error: '模型文件夹路径必须是字符串' }),
            { status: 400, contentType: 'application/json' },
          );
        }
        const norm = normalizeDirPath(data.local.modelsDir);
        if (norm === null) {
          return new Response(
            JSON.stringify({ ok: false, error: '模型文件夹路径包含非法字符' }),
            { status: 400, contentType: 'application/json' },
          );
        }
        next.local.modelsDir = norm;
        modelsDirChanged = norm !== prevModelsDir;
      }

      if (
        data.local.autoDetectModelsDir === true &&
        next.local.llamaDir &&
        (!next.local.modelsDir || !isDirSync(next.local.modelsDir))
      ) {
        const autoDir = detectDefaultModelsDir(next.local.llamaDir);
        if (autoDir) {
          next.local.modelsDir = autoDir;
          modelsDirChanged = autoDir !== prevModelsDir;
        }
      }

      if (data.local.port !== undefined) {
        const p = Number(data.local.port);
        if (!Number.isInteger(p) || p < 1024 || p > 65535) {
          return new Response(
            JSON.stringify({ ok: false, error: '本地端口必须是 1024–65535 之间的整数' }),
            { status: 400, contentType: 'application/json' },
          );
        }
        next.local.port = p;
      }

      if (data.local.modelFile === '') {
        next.local.modelFile = '';
      } else if (
        typeof data.local.modelFile === 'string' &&
        isSafeGgufName(data.local.modelFile)
      ) {
        next.local.modelFile = data.local.modelFile;
      }

      // Sync selected GGUF if modelsDir changed or saved file is absent there
      if (
        modelsDirChanged ||
        !next.local.modelFile ||
        !next.local.modelsDir ||
        !existsSync(join(next.local.modelsDir, next.local.modelFile))
      ) {
        const validRequested =
          next.local.modelsDir &&
          isSafeGgufName(data.local.modelFile) &&
          existsSync(join(next.local.modelsDir, data.local.modelFile));
        if (!validRequested) {
          next.local.modelFile = defaultLocalModelFile(next.local.modelsDir);
        }
      }

      if (typeof data.local.autoStart === 'boolean') {
        next.local.autoStart = data.local.autoStart;
      }

      if (data.local.accelMode !== undefined) {
        if (typeof data.local.accelMode !== 'string' || !VALID_ACCEL_MODES.has(data.local.accelMode)) {
          return new Response(
            JSON.stringify({ ok: false, error: 'accelMode 必须是 auto / gpu / cpu' }),
            { status: 400, contentType: 'application/json' },
          );
        }
        next.local.accelMode = data.local.accelMode;
      } else if (typeof data.local.gpuAccel === 'boolean') {
        next.local.accelMode = data.local.gpuAccel ? 'gpu' : 'cpu';
      }

      if (data.local.extraArgs !== undefined) {
        const parsed = parseExtraArgs(data.local.extraArgs);
        if (!parsed.ok) {
          return new Response(
            JSON.stringify({ ok: false, error: parsed.error }),
            { status: 400, contentType: 'application/json' },
          );
        }
        next.local.extraArgs = parsed.raw;
      }
    }

    if (data.api && typeof data.api === 'object') {
      if (data.api.apiBase !== undefined) {
        const trimmed = String(data.api.apiBase ?? '').trim();
        if (!trimmed) {
          next.api.apiBase = '';
        } else {
          const normalized = normalizeApiBase(trimmed);
          if (!normalized) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: 'API Base URL 必须以 http:// 或 https:// 开头',
              }),
              { status: 400, contentType: 'application/json' },
            );
          }
          next.api.apiBase = normalized;
        }
      }
      if (typeof data.api.model === 'string') {
        next.api.model = data.api.model.trim();
      }
      if (data.api.clearApiKey) {
        next.api.apiKey = '';
      } else if (typeof data.api.apiKey === 'string' && data.api.apiKey.trim()) {
        next.api.apiKey = data.api.apiKey.trim();
      }
    }

    if (typeof data.autoTranslate === 'boolean') {
      next.autoTranslate = data.autoTranslate;
    }

    if (typeof data.persistCache === 'boolean') {
      next.persistCache = data.persistCache;
    }

    if (data.resetGlossary) {
      next.glossary = [...DEFAULT_GLOSSARY];
    } else if (data.glossary !== undefined) {
      next.glossary = normalizeGlossary(data.glossary);
    }

    config = next;
    atomicWriteJson(CONFIG_PATH, config, { mode: 0o600 });

    return { ok: true, config: publicConfig(config) };
  },
  'POST',
);

app.run();
