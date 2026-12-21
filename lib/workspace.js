/**
 * 工作区文件与文本检索。
 *
 * 只接受 Host 从 DSH session header 里收集到的工作区根目录（见 index.js 的
 * knownWorkspaceRoots），不接受浏览器传入任意路径，避免把插件变成任意文件读取器。
 *
 * 文件清单按工作区缓存十几秒：全局命令菜单每次按键都会请求，不缓存的话
 * 每个字符都要重新 readdir 整棵目录。
 */

import { promises as fs } from 'node:fs';
import { basename, extname, relative, resolve, sep } from 'node:path';

export const WORKSPACE_CACHE_TTL_MS = 15_000;
const MAX_SCAN_FILES = 20_000;
const MAX_SCAN_DEPTH = 12;
const MAX_TEXT_FILE_BYTES = 512 * 1024;
const MAX_TEXT_SCAN_FILES = 6_000;
const MAX_MATCHES_PER_FILE = 5;
const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svgz', 'pdf', 'zip', 'gz', 'tgz',
  'bz2', 'xz', '7z', 'rar', 'tar', 'mp3', 'mp4', 'mov', 'avi', 'mkv', 'wav', 'flac',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'wasm', 'exe', 'dll', 'so', 'dylib', 'class',
  'jar', 'db', 'sqlite', 'sqlite3', 'lockb', 'bin', 'dat', 'pack', 'node', 'o', 'a',
]);
const TEXT_EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'json', 'jsonc',
  'md', 'mdx', 'txt', 'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'yml', 'yaml',
  'toml', 'ini', 'conf', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'py', 'rb',
  'php', 'java', 'kt', 'kts', 'go', 'rs', 'c', 'cc', 'cpp', 'cxx', 'h', 'hpp', 'cs',
  'swift', 'm', 'mm', 'dart', 'lua', 'sql', 'graphql', 'gql', 'proto', 'env', 'gitignore',
  'dockerfile', 'makefile', 'gradle', 'properties', 'lock', 'csv', 'tsv',
]);

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.svelte-kit', '.turbo',
  '.cache', '.parcel-cache', '.vite', 'dist', 'build', 'out', 'coverage', '.nyc_output',
  'target', 'vendor', '.idea', '.vscode-test', '.venv', 'venv', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.gradle', 'DerivedData', 'Pods',
]);

function normalizeRoot(path) {
  const resolved = resolve(path);
  return resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
}

function toPosixRelative(root, absolute) {
  const rel = relative(root, absolute);
  return rel.split(sep).join('/');
}

function isProbablyTextFile(name, ext) {
  const lower = name.toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (BINARY_EXTENSIONS.has(ext)) return false;
  if (ext.length > 0) return TEXT_EXTENSIONS.has(ext);
  return true;
}

function matchTypeFilter(name, typeFilter) {
  const filter = (typeFilter ?? '').trim().toLowerCase();
  if (filter.length === 0 || filter === '*' || filter === 'all') return true;
  const lowerName = name.toLowerCase();
  return filter.split(/[\s,]+/).filter(Boolean).some((pattern) => {
    let p = pattern;
    if (p.startsWith('*.')) p = p.slice(2);
    else if (p.startsWith('.')) p = p.slice(1);
    else if (p.startsWith('*')) p = p.slice(1);
    return p.length > 0 && lowerName.endsWith(`.${p}`);
  });
}

function fuzzySubsequence(haystack, needle) {
  let index = 0;
  for (const char of haystack) {
    if (char === needle[index]) index += 1;
    if (index === needle.length) return true;
  }
  return needle.length === 0;
}

function scoreFile(file, query) {
  if (query.length === 0) return 0;
  const lowerName = file.name.toLowerCase();
  const lowerPath = file.path.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  let score = 0;
  for (const token of tokens) {
    if (lowerName === token) score += 160;
    else if (lowerName.startsWith(token)) score += 110;
    else if (lowerName.includes(token)) score += 80;
    else if (lowerPath.includes(token)) score += 45;
    else if (fuzzySubsequence(lowerName, token)) score += 20;
    else if (fuzzySubsequence(lowerPath, token)) score += 8;
    else return -1;
  }
  if (lowerName === query.toLowerCase()) score += 60;
  return score;
}

async function scanWorkspace(root) {
  const files = [];
  let truncated = false;

  async function walk(directory, depth) {
    if (files.length >= MAX_SCAN_FILES) {
      truncated = true;
      return;
    }
    if (depth > MAX_SCAN_DEPTH) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true;
        return;
      }
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;
      const absolute = resolve(directory, name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        await walk(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (name === '.DS_Store' || name.endsWith('.log')) continue;
      let stat;
      try {
        stat = await fs.stat(absolute);
      } catch {
        continue;
      }
      const path = toPosixRelative(root, absolute);
      const ext = extname(name).slice(1).toLowerCase();
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      files.push({
        path,
        absPath: absolute,
        name,
        dir,
        ext,
        size: stat.size,
        mtime: stat.mtimeMs,
      });
    }
  }

  await walk(root, 0);
  return { files, truncated };
}

/**
 * 创建带缓存的搜索器。Host 插件进程内单例即可。
 */
export function createWorkspaceSearch() {
  const cache = new Map();

  async function loadFiles(root) {
    const key = normalizeRoot(root);
    const now = Date.now();
    const hit = cache.get(key);
    if (hit !== undefined && now - hit.builtAt < WORKSPACE_CACHE_TTL_MS) return hit.files;
    if (hit !== undefined && hit.pending !== undefined) return hit.pending;
    const pending = scanWorkspace(key)
      .then(({ files }) => {
        cache.set(key, { files, builtAt: Date.now() });
        return files;
      })
      .catch(() => {
        cache.delete(key);
        return [];
      });
    cache.set(key, { files: hit?.files ?? [], builtAt: 0, pending });
    return pending;
  }

  async function findFiles(root, query, limit = 60) {
    const key = normalizeRoot(root);
    const files = await loadFiles(key);
    const wanted = Math.max(1, Math.min(200, Number(limit) || 60));
    const trimmed = (query ?? '').trim();
    if (trimmed.length === 0) {
      return {
        total: files.length,
        files: [...files]
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, wanted)
          .map((file) => ({
            ...file,
            score: 0,
          })),
      };
    }
    const scored = [];
    for (const file of files) {
      const score = scoreFile(file, trimmed);
      if (score >= 0) scored.push({ ...file, score });
    }
    scored.sort((a, b) => b.score - a.score || b.mtime - a.mtime || a.path.localeCompare(b.path));
    return { total: scored.length, files: scored.slice(0, wanted) };
  }

  async function searchText(root, query, typeFilter, limit = 80, isAborted = () => false) {
    const key = normalizeRoot(root);
    const trimmed = (query ?? '').trim();
    if (trimmed.length === 0) return { total: 0, matches: [], scanned: 0, truncated: false };
    const files = await loadFiles(key);
    if (isAborted()) return { total: 0, matches: [], scanned: 0, truncated: false };
    const candidates = files
      .filter((file) => file.size > 0 && file.size <= MAX_TEXT_FILE_BYTES && isProbablyTextFile(file.name, file.ext) && matchTypeFilter(file.name, typeFilter))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_TEXT_SCAN_FILES);
    const wanted = Math.max(1, Math.min(200, Number(limit) || 80));
    const lowerQuery = trimmed.toLowerCase();
    const tokens = lowerQuery.split(/\s+/).filter(Boolean);
    const matches = [];
    let total = 0;
    let scanned = 0;
    let batch = [];
    const flush = async () => {
      if (batch.length === 0) return;
      const current = batch;
      batch = [];
      await Promise.all(current.map(async (file) => {
        if (isAborted()) return;
        let content;
        try {
          content = await fs.readFile(file.absPath, 'utf8');
        } catch {
          return;
        }
        if (isAborted()) return;
        scanned += 1;
        if (content.includes('\u0000')) return;
        const lines = content.split(/\r?\n/);
        let perFile = 0;
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          const lowerLine = line.toLowerCase();
          if (!lowerLine.includes(lowerQuery)) continue;
          if (tokens.length > 1 && !tokens.every((token) => lowerLine.includes(token))) continue;
          total += 1;
          if (matches.length < wanted && perFile < MAX_MATCHES_PER_FILE) {
            const at = lowerLine.indexOf(lowerQuery);
            const preview = line.trim().slice(0, 240);
            matches.push({
              path: file.path,
              absPath: file.absPath,
              name: file.name,
              dir: file.dir,
              ext: file.ext,
              mtime: file.mtime,
              line: i + 1,
              column: Math.max(1, line.indexOf(line.trimStart()) + at + 1),
              preview,
            });
            perFile += 1;
          }
        }
      }));
    };
    for (const file of candidates) {
      if (isAborted()) break;
      batch.push(file);
      if (batch.length >= 16) await flush();
      if (isAborted() || total > 10000) break;
    }
    if (!isAborted()) await flush();
    return { total, matches, scanned, truncated: candidates.length >= MAX_TEXT_SCAN_FILES };
  }

  return {
    findFiles,
    searchText,
    clear() {
      cache.clear();
    },
  };
}

/**
 * 从 session headers 汇总工作区列表。每个工作区带一个代表性 sessionId，
 * 供前端拼 dsh-resource://file/session/<id>/<path> 打开 DSH 原生预览。
 */
export function collectWorkspaces(headers, limit = 100) {
  const map = new Map();
  const toTime = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  };
  for (const [sessionId, header] of headers) {
    if (typeof header?.cwd !== 'string' || header.cwd.length === 0) continue;
    const root = normalizeRoot(header.cwd);
    let item = map.get(root);
    if (item === undefined) {
      item = {
        cwd: root,
        name: basename(root) || root,
        sessionCount: 0,
        updatedAt: 0,
        sessionId,
      };
      map.set(root, item);
    }
    item.sessionCount += 1;
    const createdAt = toTime(header.createdAt);
    if (createdAt >= item.updatedAt) {
      item.updatedAt = createdAt;
      item.sessionId = sessionId;
    }
  }
  return [...map.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || b.sessionCount - a.sessionCount || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function normalizeWorkspaceRoot(path) {
  return normalizeRoot(path);
}

export function workspaceName(root) {
  const normalized = normalizeRoot(root);
  return basename(normalized) || normalized;
}