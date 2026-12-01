#!/usr/bin/env node
// Fast, zero-dep codebase graph microscope: facts, not verdicts.
// Usage:
//   node graph.mjs --diff [base] [--fan-in <n>] [--json]
//   node graph.mjs --owners <term> [term2 ...] [--json]
//   node graph.mjs --impact <file> [file2 ...] [--all] [--json]
//   node graph.mjs --cycles [--json]
import { readFileSync, readdirSync, existsSync, realpathSync, statSync } from 'node:fs';
import { join, extname, posix, resolve, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'builds', 'target', '.venv', 'venv', '__pycache__', 'vendor', '.next', 'coverage']);
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const SRC_EXTS = new Set([...JS_EXTS, '.py', '.go', '.rs']);
const JS_SET = new Set(JS_EXTS);
const JS_TO_TS = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

const toPosix = (p) => p.split('\\').join('/');
const git = (cwd, args, input) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', input, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });

const isIgnoredPath = (rel) => rel.split('/').some((p) => IGNORE.has(p) || (p.startsWith('.') && p !== '.claude-plugin'));

export function scanFiles(root) {
  try {
    const top = git(root, ['rev-parse', '--show-toplevel']).trim();
    if (realpathSync(top) === realpathSync(root)) {
      const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
      const out = [];
      for (const raw of listed) {
        const rel = toPosix(raw);
        if (!SRC_EXTS.has(extname(rel)) || isIgnoredPath(rel)) continue;
        const full = join(root, rel);
        try { if (statSync(full).isFile()) out.push(rel); } catch {}
      }
      return [...new Set(out)].sort();
    }
  } catch {}
  const out = [];
  const walk = (dir, rel) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') && ent.name !== '.claude-plugin') continue;
      if (IGNORE.has(ent.name)) continue;
      const full = join(dir, ent.name);
      const next = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, next);
      else if (ent.isFile() && SRC_EXTS.has(extname(ent.name))) out.push(next);
    }
  };
  walk(root, '');
  return out.sort();
}

export function isTestFile(file) {
  const parts = file.split('/');
  if (parts.some((p) => p === '__tests__' || p === 'tests' || p === 'testing' || p === '__mocks__')) return true;
  const base = parts[parts.length - 1];
  return /\.(?:test|spec|node-test)\.[^.]+$/.test(base)
    || /_test\.go$/.test(base)
    || /^test_.*\.py$/.test(base)
    || /_test\.py$/.test(base)
    || base === 'tests.rs'
    || /_tests?\.rs$/.test(base);
}

const STOP_TOKENS = new Set(['is', 'to', 'on', 'in', 'of', 'by', 'at', 'or', 'as', 'no', 'do', 'go']);

function tokenize(str) {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const ASSET_EXTS = new Set(['.json', '.css', '.scss', '.sass', '.less', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.md', '.txt', '.html', '.wasm', '.yaml', '.yml', '.toml', '.graphql', '.gql']);
const REGEX_PREV_WORDS = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'else', 'new', 'do']);

function sanitizeJs(src, keepStrings = false) {
  let out = '';
  let lastCh = '', lastWord = '';
  const n = src.length;
  for (let i = 0; i < n; i++) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
      if (i < n) out += '\n';
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i++;
      out += ' ';
      continue;
    }
    if (c === '`') {
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\\') i++;
        else if (src[i] === '\n') out += '\n';
        i++;
      }
      out += '``';
      lastCh = '`'; lastWord = '';
      continue;
    }
    if (c === '\'' || c === '"') {
      const q = c;
      let j = i + 1;
      while (j < n && src[j] !== q) {
        if (src[j] === '\\') j++;
        j++;
      }
      const lit = src.slice(i, j + 1);
      const inner = src.slice(i + 1, j);
      const looksLikeImportSpec = !keepStrings && (lastWord === 'from' || lastWord === 'import' || lastCh === '(')
        && !/[\n\r]/.test(inner) && !/\b(?:import|export|require)\b/.test(inner);
      out += (keepStrings || looksLikeImportSpec) ? lit : '""';
      i = j;
      lastCh = q; lastWord = '';
      continue;
    }
    if (c === '/' && (lastCh === '' || '([{:;,!?=&|^~+-*%<>'.includes(lastCh) || REGEX_PREV_WORDS.has(lastWord))) {
      let j = i + 1, inClass = false;
      while (j < n && (inClass || src[j] !== '/') && src[j] !== '\n') {
        if (src[j] === '\\') j++;
        else if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        j++;
      }
      if (j < n && src[j] === '/') {
        while (j + 1 < n && /[a-z]/i.test(src[j + 1])) j++;
        out += ' / / ';
        i = j;
        lastCh = '/'; lastWord = '';
        continue;
      }
    }
    out += c;
    if (!/\s/.test(c)) {
      if (/[A-Za-z0-9_$]/.test(c)) {
        lastWord = /[A-Za-z0-9_$]/.test(lastCh) ? lastWord + c : c;
      } else {
        lastWord = '';
      }
      lastCh = c;
    }
  }
  return out;
}

function stripCComments(src) {
  return src.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, q) => (q === '`' ? '``' : q ? m : ' '));
}

function readWorkspacePackages(root, files) {
  const pkgMap = new Map(); // pkgName -> { dir, mainEntries, exportsMap }
  const seenDirs = new Set();
  for (const f of files) {
    let d = posix.dirname(f);
    while (d && d !== '.' && !seenDirs.has(d)) {
      seenDirs.add(d);
      const p = join(root, d, 'package.json');
      if (existsSync(p)) {
        try {
          const pkg = JSON.parse(readFileSync(p, 'utf8'));
          if (pkg && typeof pkg.name === 'string' && pkg.name) {
            const pickExport = (v) => {
              if (typeof v === 'string') return [v];
              if (v && typeof v === 'object') {
                return ['import', 'default', 'types', 'require'].flatMap((k) => (typeof v[k] === 'string' ? [v[k]] : []));
              }
              return [];
            };
            const mainEntries = [];
            const exportsMap = new Map();
            if (typeof pkg.exports === 'string') mainEntries.push(pkg.exports);
            else if (pkg.exports && typeof pkg.exports === 'object') {
              for (const [k, v] of Object.entries(pkg.exports)) {
                const cands = pickExport(v);
                if (k === '.') mainEntries.push(...cands);
                else if (k.startsWith('./') && cands.length) exportsMap.set(k.slice(2), cands);
              }
            }
            for (const field of [pkg.module, pkg.main, pkg.types]) if (typeof field === 'string') mainEntries.push(field);
            pkgMap.set(pkg.name, { dir: d, mainEntries, exportsMap });
          }
        } catch {}
      }
      const parent = posix.dirname(d);
      if (parent === d) break;
      d = parent;
    }
  }
  return pkgMap;
}

function readTsPaths(root) {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const p = join(root, name);
    if (!existsSync(p)) continue;
    try {
      const stripped = sanitizeJs(readFileSync(p, 'utf8'), true).replace(/,\s*([}\]])/g, '$1');
      const cfg = JSON.parse(stripped);
      const co = cfg?.compilerOptions || {};
      const baseUrl = co.baseUrl ? toPosix(co.baseUrl).replace(/^\.\//, '').replace(/\/+$/, '') : '';
      const paths = [];
      for (const [pat, targets] of Object.entries(co.paths || {})) {
        if (!Array.isArray(targets) || !targets.length) continue;
        const star = pat.indexOf('*');
        paths.push({
          prefix: star >= 0 ? pat.slice(0, star) : pat,
          suffix: star >= 0 ? pat.slice(star + 1) : '',
          wildcard: star >= 0,
          targets: targets.map((t) => toPosix(String(t)).replace(/^\.\//, '')),
        });
      }
      return { baseUrl, paths };
    } catch {}
  }
  return { baseUrl: '', paths: [] };
}

function readGoModule(root) {
  const p = join(root, 'go.mod');
  if (!existsSync(p)) return null;
  const m = readFileSync(p, 'utf8').match(/^module\s+(\S+)/m);
  return m ? m[1] : null;
}

function readRustCrates(root, files) {
  const crates = new Map(); // crate_name -> { srcDir, entry }
  const srcRoots = [];      // [{ srcDir, entry }] sorted longest srcDir first
  const byDir = new Map();
  for (const f of files) {
    if (!f.endsWith('/src/lib.rs') && !f.endsWith('/src/main.rs') && f !== 'src/lib.rs' && f !== 'src/main.rs') continue;
    const srcDir = posix.dirname(f);
    const prev = byDir.get(srcDir);
    if (!prev || f.endsWith('/lib.rs') || f === 'src/lib.rs') byDir.set(srcDir, f);
  }
  for (const [srcDir, entry] of byDir) {
    srcRoots.push({ srcDir, entry });
    const crateDir = srcDir === 'src' ? '.' : posix.dirname(srcDir);
    const tomlPath = join(root, crateDir, 'Cargo.toml');
    if (!existsSync(tomlPath)) continue;
    const toml = readFileSync(tomlPath, 'utf8');
    const pkgSec = toml.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
    const libSec = toml.match(/\[lib\]([\s\S]*?)(?:\n\[|$)/);
    const rawName = (libSec && libSec[1].match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1])
      || (pkgSec && pkgSec[1].match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]);
    if (rawName) crates.set(rawName.replaceAll('-', '_'), { srcDir, entry });
  }
  srcRoots.sort((a, b) => b.srcDir.length - a.srcDir.length);
  return { crates, srcRoots };
}

function expandRustUse(expr) {
  const out = [];
  const walk = (prefix, body) => {
    const s = body.trim();
    if (!s) return;
    let depth = 0, start = 0;
    const parts = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}') depth--;
      else if (s[i] === ',' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
    }
    parts.push(s.slice(start));
    for (const raw of parts) {
      const item = raw.trim();
      if (!item) continue;
      const brace = item.indexOf('{');
      if (brace >= 0 && item.endsWith('}')) {
        const head = item.slice(0, brace).replace(/::\s*$/, '').trim();
        const nextPfx = head ? (prefix ? `${prefix}::${head}` : head) : prefix;
        walk(nextPfx, item.slice(brace + 1, -1));
      } else {
        const clean = item.split(/\s+as\s+/)[0].replace(/^::/, '').trim();
        if (clean === 'self') { if (prefix) out.push(prefix); }
        else if (clean && clean !== '*') out.push(prefix ? `${prefix}::${clean}` : clean);
      }
    }
  };
  walk('', expr);
  return out;
}

export function extractImports(file, src, ctx, opts = {}) {
  const includeTypeOnly = Boolean(opts.includeTypeOnly);
  const unresolved = opts.unresolved || null;
  const ext = extname(file);
  const dir = posix.dirname(file);
  const targets = new Set();
  const add = (cand) => { if (cand && ctx.files.has(cand) && cand !== file) { targets.add(cand); return true; } return false; };
  const recordUnresolved = (spec) => { if (unresolved) unresolved.push({ file, spec }); };

  if (JS_SET.has(ext)) {
    const clean = sanitizeJs(src, false);
    const resolveJsBase = (base) => {
      const norm = base.replace(/\/+$/, '');
      if (ctx.files.has(norm)) return add(norm) || norm === file;
      const specExt = posix.extname(norm);
      if (JS_TO_TS[specExt]) {
        const stem = norm.slice(0, -specExt.length);
        const hit = JS_TO_TS[specExt].map((e) => stem + e).find((c) => ctx.files.has(c));
        if (hit) return add(hit) || hit === file;
      }
      for (const e of JS_EXTS) {
        if (ctx.files.has(norm + e)) return add(norm + e) || (norm + e) === file;
        if (ctx.files.has(`${norm}/index${e}`)) return add(`${norm}/index${e}`) || `${norm}/index${e}` === file;
      }
      return false;
    };
    const handleSpec = (spec) => {
      if (!spec) return;
      const specExt = posix.extname(spec);
      if (ASSET_EXTS.has(specExt)) return;
      if (spec.startsWith('.')) {
        const base = posix.normalize(dir === '.' ? spec : `${dir}/${spec}`);
        if (!resolveJsBase(base)) recordUnresolved(spec);
        return;
      }
      let matchedAlias = false;
      for (const p of ctx.tsPaths.paths) {
        let rest = null;
        if (p.wildcard && spec.startsWith(p.prefix) && spec.endsWith(p.suffix)) {
          rest = spec.slice(p.prefix.length, p.suffix ? -p.suffix.length : undefined);
        } else if (!p.wildcard && spec === p.prefix) {
          rest = '';
        }
        if (rest === null) continue;
        matchedAlias = true;
        for (const t of p.targets) {
          const mapped = p.wildcard ? t.replace('*', rest) : t;
          const full = posix.normalize(ctx.tsPaths.baseUrl ? `${ctx.tsPaths.baseUrl}/${mapped}` : mapped);
          if (resolveJsBase(full)) return;
        }
      }
      if (ctx.tsPaths.baseUrl) {
        const full = posix.normalize(`${ctx.tsPaths.baseUrl}/${spec}`);
        if (resolveJsBase(full)) return;
      }
      if (ctx.workspacePkgs && ctx.workspacePkgs.size) {
        let wsPkg = ctx.workspacePkgs.get(spec);
        let sub = '';
        if (!wsPkg) {
          for (const [name, info] of ctx.workspacePkgs) {
            if (spec.startsWith(`${name}/`)) { wsPkg = info; sub = spec.slice(name.length + 1); break; }
          }
        }
        if (wsPkg) {
          const tryRel = (rel) => {
            const cleanRel = toPosix(rel).replace(/^\.\//, '');
            if (resolveJsBase(posix.normalize(`${wsPkg.dir}/${cleanRel}`))) return true;
            if (cleanRel.startsWith('dist/')) {
              if (resolveJsBase(posix.normalize(`${wsPkg.dir}/src/${cleanRel.slice(5)}`))) return true;
            }
            return false;
          };
          if (!sub) {
            for (const e of wsPkg.mainEntries) if (tryRel(e)) return;
            if (tryRel('src/index') || tryRel('index')) return;
          } else {
            for (const e of wsPkg.exportsMap.get(sub) || []) if (tryRel(e)) return;
            if (tryRel(sub) || tryRel(`src/${sub}`)) return;
          }
          recordUnresolved(spec);
          return;
        }
      }
      if (matchedAlias || spec.startsWith('@/') || spec.startsWith('~/') || spec.startsWith('#')) {
        recordUnresolved(spec);
      }
    };

    const fromRe = /(?:^|[;\n])\s*(?:import|export)\s+(type\s+)?(\*(?:\s+as\s+\w+)?|\{[^}]*\}|\w+(?:\s*,\s*(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?))?)\s+from\s+['"]([^'"]+)['"]/g;
    for (const m of clean.matchAll(fromRe)) {
      if (!includeTypeOnly) {
        if (m[1]) continue;
        const braces = m[2].match(/^\{([^}]*)\}$/);
        if (braces) {
          const items = braces[1].split(',').map((s) => s.trim()).filter(Boolean);
          if (items.length && items.every((s) => /^type\s+/.test(s))) continue;
        }
      }
      handleSpec(m[3]);
    }
    for (const m of clean.matchAll(/(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g)) handleSpec(m[1]);
    for (const m of clean.matchAll(/\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) handleSpec(m[1]);
  } else if (ext === '.py') {
    let clean = src.replace(/\r\n?/g, '\n').replace(/#[^\n]*/g, '');
    if (!includeTypeOnly) {
      const pyLines = clean.split('\n');
      const kept = [];
      let skipIndent = null;
      for (const line of pyLines) {
        if (skipIndent !== null) {
          if (line.trim() === '') { kept.push(''); continue; }
          const ind = line.match(/^(\s*)/)[1].length;
          if (ind > skipIndent) { kept.push(''); continue; }
          skipIndent = null;
        }
        const tc = line.match(/^(\s*)if\s+(?:typing\.)?TYPE_CHECKING\s*:/);
        if (tc) { skipIndent = tc[1].length; kept.push(''); continue; }
        kept.push(line);
      }
      clean = kept.join('\n');
    }
    const resolvePyFrom = (base, namesStr, prefixes, isRel) => {
      const imported = (namesStr || '').split(',').map((s) => s.trim().split(/\s+/)[0]).filter((s) => /^\w+$/.test(s));
      let anyMatched = false;
      for (const pfx of prefixes) {
        const rootBase = base ? `${pfx}${base}` : pfx.replace(/\/$/, '');
        let matched = false, unresolvedNames = 0;
        for (const name of imported) {
          const sub = rootBase ? `${rootBase}/${name}` : name;
          if (ctx.files.has(`${sub}.py`)) { add(`${sub}.py`); matched = true; }
          else if (ctx.files.has(`${sub}/__init__.py`)) { add(`${sub}/__init__.py`); matched = true; }
          else unresolvedNames++;
        }
        if (rootBase && ctx.files.has(`${rootBase}.py`)) { add(`${rootBase}.py`); matched = true; }
        else if (rootBase && ctx.files.has(`${rootBase}/__init__.py`) && (unresolvedNames > 0 || imported.length === 0)) { add(`${rootBase}/__init__.py`); matched = true; }
        if (matched) { anyMatched = true; break; }
      }
      if (isRel && !anyMatched) recordUnresolved(`.${base || ''}`);
    };
    for (const m of clean.matchAll(/^\s*from\s+(\.+)([\w.]*)\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/gm)) {
      const dots = m[1].length;
      const mod = m[2] ? m[2].split('.') : [];
      const parts = dir === '.' ? [] : dir.split('/');
      const up = parts.slice(0, Math.max(0, parts.length - (dots - 1)));
      resolvePyFrom([...up, ...mod].join('/'), m[3] || m[4], [''], true);
    }
    for (const m of clean.matchAll(/^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/gm)) {
      resolvePyFrom(m[1].replaceAll('.', '/'), m[2] || m[3], ['', 'src/'], false);
    }
    for (const m of clean.matchAll(/^\s*import\s+([A-Za-z_][\w.]*)/gm)) {
      const mod = m[1].replaceAll('.', '/');
      for (const pfx of ['', 'src/']) {
        if (ctx.files.has(`${pfx}${mod}.py`)) { add(`${pfx}${mod}.py`); break; }
        if (ctx.files.has(`${pfx}${mod}/__init__.py`)) { add(`${pfx}${mod}/__init__.py`); break; }
      }
    }
  } else if (ext === '.go' && ctx.goModule) {
    const clean = stripCComments(src);
    const specs = [];
    for (const m of clean.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
      for (const s of m[1].matchAll(/"([^"]+)"/g)) specs.push(s[1]);
    }
    for (const m of clean.matchAll(/\bimport\s+(?:[\w.]+\s+)?"([^"]+)"/g)) specs.push(m[1]);
    const pfx = ctx.goModule + '/';
    for (const spec of specs) {
      if (!spec.startsWith(pfx)) continue;
      const pkgDir = spec.slice(pfx.length);
      if (pkgDir === dir) continue;
      const pkgFiles = ctx.goPkgFiles.get(pkgDir);
      if (pkgFiles && pkgFiles.length) {
        for (const f of pkgFiles) add(f);
      } else {
        recordUnresolved(spec);
      }
    }
  } else if (ext === '.rs') {
    const clean = stripCComments(src);
    const stem = posix.basename(file, '.rs');
    const resolveRsMod = (start, segs) => {
      for (let len = segs.length; len >= 1; len--) {
        const rel = segs.slice(0, len).join('/');
        const p = start === '.' ? rel : `${start}/${rel}`;
        if (ctx.files.has(`${p}.rs`)) { add(`${p}.rs`); return true; }
        if (ctx.files.has(`${p}/mod.rs`)) { add(`${p}/mod.rs`); return true; }
      }
      return false;
    };
    const pathResolvedMods = clean.replace(/#\[\s*path\s*=\s*"([^"]+)"\s*\](?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/g, (_, relPath, name) => {
      if (!opts.forCycles) {
        const norm = posix.normalize(dir === '.' ? toPosix(relPath) : `${dir}/${toPosix(relPath)}`);
        if (!add(norm)) recordUnresolved(`#[path = "${relPath}"] mod ${name}`);
      }
      return ' ';
    });
    if (!opts.forCycles) {
      // Track inline `mod foo { ... }` blocks so nested `mod bar;` resolves `dir/foo/bar.rs`
      const modStack = [];
      let braceDepth = 0;
      const tokRe = /\bmod\s+(\w+)\s*(;|(?=\{))|\{|\}/g;
      for (const m of pathResolvedMods.matchAll(tokRe)) {
        if (m[0] === '{') { braceDepth++; continue; }
        if (m[0] === '}') {
          while (modStack.length && modStack[modStack.length - 1].depth === braceDepth) modStack.pop();
          braceDepth = Math.max(0, braceDepth - 1);
          continue;
        }
        const name = m[1];
        if (m[2] !== ';') {
          modStack.push({ name, depth: braceDepth + 1 });
          continue;
        }
        const inlineSub = modStack.map((s) => s.name).join('/');
        const bases = [];
        if (inlineSub) {
          bases.push(dir === '.' ? inlineSub : `${dir}/${inlineSub}`);
          if (stem !== 'mod' && stem !== 'lib' && stem !== 'main') {
            bases.push(dir === '.' ? `${stem}/${inlineSub}` : `${dir}/${stem}/${inlineSub}`);
          }
        }
        bases.push(dir);
        if (stem !== 'mod' && stem !== 'lib' && stem !== 'main') bases.push(dir === '.' ? stem : `${dir}/${stem}`);
        let found = false;
        for (const b of bases) {
          const p = b === '.' ? name : `${b}/${name}`;
          if (ctx.files.has(`${p}.rs`)) { add(`${p}.rs`); found = true; break; }
          if (ctx.files.has(`${p}/mod.rs`)) { add(`${p}/mod.rs`); found = true; break; }
        }
        if (!found) recordUnresolved(`mod ${name}`);
      }
    }
    const owner = ctx.rustSrcRoots.find((r) => file === r.entry || file.startsWith(`${r.srcDir}/`));
    const crateRoot = owner ? owner.srcDir : (ctx.files.has('src/lib.rs') || ctx.files.has('src/main.rs') ? 'src' : dir.split('/')[0]);
    for (const m of clean.matchAll(/\buse\s+([^;]+);/g)) {
      for (const path of expandRustUse(m[1])) {
        const segs = path.split('::').filter(Boolean);
        if (!segs.length) continue;
        const head = segs[0];
        if (head === 'crate') {
          if (!resolveRsMod(crateRoot, segs.slice(1)) && owner) add(owner.entry);
        } else if (head === 'super') {
          let upDir = dir, i = (stem === 'mod' || stem === 'lib' || stem === 'main') ? 0 : 1;
          while (segs[i] === 'super') { upDir = posix.dirname(upDir); i++; }
          resolveRsMod(upDir, segs.slice(i));
        } else if (head === 'self') {
          resolveRsMod(dir, segs.slice(1));
        } else if (ctx.rustCrates.has(head)) {
          const target = ctx.rustCrates.get(head);
          add(target.entry);
          if (segs.length > 1) resolveRsMod(target.srcDir, segs.slice(1));
        }
      }
    }
  }
  return targets;
}

export function extractExports(file, src) {
  const ext = extname(file);
  const out = new Set();
  if (JS_SET.has(ext)) {
    const clean = stripCComments(src);
    for (const m of clean.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+(\w+)/g)) out.add(m[1]);
    for (const m of clean.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name && /^\w+$/.test(name)) out.add(name);
      }
    }
  } else if (ext === '.py') {
    for (const m of src.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm)) out.add(m[1]);
    for (const m of src.matchAll(/^([A-Z][A-Z0-9_]{2,})\s*=/gm)) out.add(m[1]);
  } else if (ext === '.go') {
    for (const m of stripCComments(src).matchAll(/^(?:func\s+(?:\([^)]*\)\s*)?|type\s+|const\s+|var\s+)([A-Z]\w*)/gm)) out.add(m[1]);
  } else if (ext === '.rs') {
    for (const m of stripCComments(src).matchAll(/\bpub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+(\w+)/g)) out.add(m[1]);
  }
  return [...out];
}

function makeCtx(files, root) {
  const fileSet = new Set(files);
  const goModule = root ? readGoModule(root) : null;
  const goPkgFiles = new Map();
  if (goModule) {
    for (const f of files) {
      if (!f.endsWith('.go') || f.endsWith('_test.go')) continue;
      const d = posix.dirname(f);
      if (!goPkgFiles.has(d)) goPkgFiles.set(d, []);
      goPkgFiles.get(d).push(f);
    }
  }
  const { crates: rustCrates, srcRoots: rustSrcRoots } = root ? readRustCrates(root, files) : { crates: new Map(), srcRoots: [] };
  const tsPaths = root ? readTsPaths(root) : { baseUrl: '', paths: [] };
  const workspacePkgs = root ? readWorkspacePackages(root, files) : new Map();
  return { files: fileSet, goModule, goPkgFiles, rustCrates, rustSrcRoots, tsPaths, workspacePkgs };
}

export function buildGraph(root, files, opts = {}) {
  const ctx = makeCtx(files, root);
  const graph = new Map();
  for (const f of files) {
    const src = opts.readOverride ? opts.readOverride(f) : readFileSync(join(root, f), 'utf8');
    if (opts.sources && src != null) opts.sources.set(f, src);
    graph.set(f, src == null ? new Set() : extractImports(f, src, ctx, opts));
  }
  return graph;
}

function buildDualGraphs(root, files) {
  const ctx = makeCtx(files, root);
  const valueGraph = new Map();
  const fullGraph = new Map();
  const prodSources = new Map();
  const testSources = new Map();
  const unresolved = [];
  for (const f of files) {
    const src = readFileSync(join(root, f), 'utf8');
    if (isTestFile(f)) testSources.set(f, src);
    else if (!f.endsWith('.d.ts')) prodSources.set(f, src);
    valueGraph.set(f, extractImports(f, src, ctx, { includeTypeOnly: false, forCycles: true }));
    fullGraph.set(f, extractImports(f, src, ctx, { includeTypeOnly: true, unresolved: isTestFile(f) ? null : unresolved }));
  }
  return { valueGraph, fullGraph, prodSources, testSources, unresolved };
}

const STD_ENV = new Set([
  'PATH', 'HOME', 'PWD', 'USER', 'USERNAME', 'LOGNAME', 'TERM', 'CI', 'NODE_ENV',
  'TMPDIR', 'TEMP', 'TMP', 'SHELL', 'LANG', 'LC_ALL', 'EDITOR', 'VISUAL',
  'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'DEBUG', 'PORT', 'HOST', 'TZ',
  'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA',
  'OUT_DIR', 'RUST_LOG', 'RUST_BACKTRACE', 'RUSTFLAGS', 'PYTHONPATH',
  'VIRTUAL_ENV', 'GOPATH', 'GOROOT', 'CGO_ENABLED',
]);
const STD_ENV_PREFIX_RE = /^(?:CARGO_|NPM_|GITHUB_|GITLAB_|LC_|XDG_)/;
const isStdEnv = (name) => STD_ENV.has(name) || STD_ENV_PREFIX_RE.test(name);

const GENERIC_DATA_FILES = new Set([
  'package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json',
  'manifest.json', 'settings.json', 'config.json', 'schema.json',
  'Cargo.lock', 'composer.json', 'biome.json', 'deno.json', 'turbo.json', 'nx.json', 'vercel.json',
]);

const BOUNDARY_MAX_FILES = 12;
const BOUNDARY_MAX_MODULES = 5;

const langOf = (file) => {
  const ext = extname(file);
  return JS_SET.has(ext) ? 'js' : ext.slice(1);
};

const blankKeepNewlines = (m) => m.replace(/[^\n]/g, ' ');

function scanSource(file, src) {
  const text = src.replace(/\r\n?/g, '\n');
  const ext = extname(file);
  const isPy = ext === '.py';
  const isRs = ext === '.rs';
  const isGo = ext === '.go';
  const isJs = JS_SET.has(ext);
  const comments = [];
  const out = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let lastCh = '';
  let lastWord = '';

  const countNewlines = (s) => {
    let c = 0;
    for (let k = 0; k < s.length; k++) if (s[k] === '\n') c++;
    return c;
  };
  const emitBlockComment = (raw, startLine) => {
    const parts = raw.split('\n');
    for (let k = 0; k < parts.length; k++) {
      comments.push({ line: startLine + k, text: parts[k].replace(/^\s*\*\s?/, '').trim() });
    }
  };
  const scanJsTemplate = (start) => {
    let j = start + 1;
    while (j < n) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '`') return j + 1;
      if (text[j] === '$' && text[j + 1] === '{') {
        j += 2;
        let depth = 1;
        while (j < n && depth > 0) {
          const ch = text[j];
          if (ch === '\'' || ch === '"') {
            const q = ch;
            j++;
            while (j < n && text[j] !== q) { if (text[j] === '\\') j++; j++; }
            if (j < n) j++;
          } else if (ch === '`') {
            j = scanJsTemplate(j);
          } else if (ch === '/' && text[j + 1] === '/') {
            while (j < n && text[j] !== '\n') j++;
          } else if (ch === '/' && text[j + 1] === '*') {
            j += 2;
            while (j < n && !(text[j] === '*' && text[j + 1] === '/')) j++;
            if (j < n) j += 2;
          } else {
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
            j++;
          }
        }
        continue;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const c = text[i];
    const next = text[i + 1];

    if (isPy) {
      if (c === '#') {
        let j = i + 1;
        while (j < n && text[j] !== '\n') j++;
        comments.push({ line, text: text.slice(i + 1, j).trim() });
        out.push(' ');
        i = j;
        continue;
      }
      if ((c === '"' && next === '"' && text[i + 2] === '"') || (c === '\'' && next === '\'' && text[i + 2] === '\'')) {
        const delim = c + c + c;
        let j = i + 3;
        while (j < n && !text.startsWith(delim, j)) {
          if (text[j] === '\\') j += 2;
          else j++;
        }
        const end = j < n ? j + 3 : n;
        const lit = text.slice(i, end);
        const nl = countNewlines(lit);
        out.push(nl ? blankKeepNewlines(lit) : lit);
        line += nl;
        i = end;
        continue;
      }
      if (c === '\'' || c === '"') {
        let j = i + 1;
        while (j < n && text[j] !== c && text[j] !== '\n') {
          if (text[j] === '\\') j += 2;
          else j++;
        }
        const end = (j < n && text[j] === c) ? j + 1 : j;
        out.push(text.slice(i, end));
        i = end;
        continue;
      }
      if (c === '\n') line++;
      out.push(c);
      i++;
      continue;
    }

    if (c === '/' && next === '/') {
      let j = i + 2;
      while (j < n && text[j] !== '\n') j++;
      comments.push({ line, text: text.slice(i + 2, j).trim() });
      out.push(' ');
      i = j;
      continue;
    }

    if (c === '/' && next === '*') {
      const startLine = line;
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (isRs && text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; }
        else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      const raw = text.slice(i + 2, depth === 0 ? j - 2 : j);
      emitBlockComment(raw, startLine);
      const nl = countNewlines(raw);
      out.push(nl ? '\n'.repeat(nl) : ' ');
      line += nl;
      i = j;
      continue;
    }

    if (isRs && c === 'r') {
      const prev = i > 0 ? text[i - 1] : '';
      const prev2 = i > 1 ? text[i - 2] : '';
      const atBoundary = !/[A-Za-z0-9_]/.test(prev) || ((prev === 'b' || prev === 'c') && !/[A-Za-z0-9_]/.test(prev2));
      if (atBoundary) {
        let k = 0;
        while (text[i + 1 + k] === '#') k++;
        if (text[i + 1 + k] === '"') {
          const closeSeq = '"' + '#'.repeat(k);
          const closeIdx = text.indexOf(closeSeq, i + 2 + k);
          const end = closeIdx >= 0 ? closeIdx + closeSeq.length : n;
          const lit = text.slice(i, end);
          const nl = countNewlines(lit);
          out.push(nl ? blankKeepNewlines(lit) : lit);
          line += nl;
          i = end;
          lastCh = '"'; lastWord = '';
          continue;
        }
      }
    }

    if (isRs && c === '\'') {
      // Distinguish Rust char literal ('x', '\n', '\u{...}') from lifetime (&'a str, 'static)
      let end = -1;
      if (next === '\\') {
        let j = i + 2;
        while (j < n && j < i + 14 && text[j] !== '\n') {
          if (text[j] === '\'') { end = j + 1; break; }
          j++;
        }
      } else if (next && next !== '\n' && next !== '\'' && text[i + 2] === '\'') {
        end = i + 3;
      }
      if (end > 0) {
        out.push(text.slice(i, end));
        i = end;
        lastCh = '\''; lastWord = '';
        continue;
      }
      out.push(c);
      i++;
      lastCh = c; lastWord = '';
      continue;
    }

    if (c === '"' || (!isRs && c === '\'')) {
      let j = i + 1;
      while (j < n && text[j] !== c) {
        if (text[j] === '\\') j += 2;
        else j++;
      }
      const end = j < n ? j + 1 : n;
      const lit = text.slice(i, end);
      const nl = countNewlines(lit);
      out.push(nl ? blankKeepNewlines(lit) : lit);
      line += nl;
      i = end;
      lastCh = c; lastWord = '';
      continue;
    }

    if ((isJs || isGo) && c === '`') {
      let end;
      if (isGo) {
        const closeIdx = text.indexOf('`', i + 1);
        end = closeIdx >= 0 ? closeIdx + 1 : n;
      } else {
        end = scanJsTemplate(i);
      }
      const lit = text.slice(i, end);
      const nl = countNewlines(lit);
      out.push(nl ? blankKeepNewlines(lit) : lit);
      line += nl;
      i = end;
      lastCh = '`'; lastWord = '';
      continue;
    }

    if (isJs && c === '/' && (lastCh === '' || '([{:;,!?=&|^~+-*%<>'.includes(lastCh) || REGEX_PREV_WORDS.has(lastWord))) {
      let j = i + 1, inClass = false;
      while (j < n && (inClass || text[j] !== '/') && text[j] !== '\n') {
        if (text[j] === '\\') j += 2;
        else {
          if (text[j] === '[') inClass = true;
          else if (text[j] === ']') inClass = false;
          j++;
        }
      }
      if (j < n && text[j] === '/') {
        while (j + 1 < n && /[a-z]/i.test(text[j + 1])) j++;
        out.push(text.slice(i, j + 1));
        i = j + 1;
        lastCh = '/'; lastWord = '';
        continue;
      }
    }

    if (c === '\n') line++;
    out.push(c);
    if (!/\s/.test(c)) {
      if (/[A-Za-z0-9_$]/.test(c)) lastWord = /[A-Za-z0-9_$]/.test(lastCh) ? lastWord + c : c;
      else lastWord = '';
      lastCh = c;
    }
    i++;
  }
  return { comments, code: out.join('') };
}

function normalizeContractTarget(file, raw, fileExists = null) {
  const cleaned = raw.trim().replace(/^[\s[\]'"]+|[\s[\]'"]+$/g, '').split(/[:#]/)[0].trim();
  if (!cleaned) return null;
  const p = toPosix(cleaned);
  const dir = posix.dirname(file);
  let resolved;
  if (p.startsWith('./') || p.startsWith('../')) {
    resolved = posix.normalize(dir === '.' ? p : `${dir}/${p}`);
  } else if (p.startsWith('/')) {
    resolved = posix.normalize(p.replace(/^\/+/, ''));
  } else if (fileExists && !p.includes('/') && dir !== '.') {
    const sibling = posix.normalize(`${dir}/${p}`);
    resolved = (!fileExists(p) && fileExists(sibling)) ? sibling : posix.normalize(p);
  } else {
    resolved = posix.normalize(p);
  }
  if (!resolved || resolved === '.' || resolved.startsWith('../') || resolved === '..') return null;
  return resolved;
}

export function extractContracts(file, src, rootOrExists = null) {
  const fileExists = typeof rootOrExists === 'function'
    ? rootOrExists
    : rootOrExists ? (p) => existsSync(join(rootOrExists, p)) : null;
  const { comments } = scanSource(file, src);
  const thenChanges = [];
  const seams = new Set();
  let openIf = null;
  let pendingThen = null;
  let lastCommentLine = -1;

  const commitThen = (rawBody, endLine) => {
    const startLine = openIf ? openIf.startLine : 1;
    const finalEnd = openIf ? endLine : Infinity;
    for (const part of rawBody.split(',')) {
      const target = normalizeContractTarget(file, part, fileExists);
      if (target && target !== file) thenChanges.push({ target, startLine, endLine: finalEnd });
    }
    openIf = null;
  };

  for (const { line: lineNum, text: body } of comments) {
    if (pendingThen !== null) {
      if (lineNum > lastCommentLine + 1) {
        pendingThen = null;
      } else {
        lastCommentLine = lineNum;
        const close = body.indexOf(')');
        if (close >= 0) {
          commitThen(`${pendingThen},${body.slice(0, close)}`, lineNum);
          pendingThen = null;
        } else {
          pendingThen += `,${body}`;
        }
        continue;
      }
    }
    lastCommentLine = lineNum;

    if (/\bLINT\.IfChange\b/.test(body)) {
      openIf = { startLine: lineNum };
    }
    const thenMatch = body.match(/\bLINT\.ThenChange\s*\((.*)$/);
    if (thenMatch) {
      const rest = thenMatch[1];
      const close = rest.indexOf(')');
      if (close >= 0) {
        commitThen(rest.slice(0, close), lineNum);
      } else {
        pendingThen = rest;
      }
    }
    for (const sm of body.matchAll(/(?:^|\s)@seam\s+([A-Za-z0-9._:/-]+)/g)) {
      seams.add(sm[1]);
    }
  }
  return { thenChanges, seams: [...seams] };
}

function buildContractIndex(sources, rootOrExists = null) {
  const thenChanges = new Map();
  const reverseThen = new Map();
  const seamsById = new Map();
  const seamsByFile = new Map();

  for (const [file, src] of sources) {
    const { thenChanges: tcs, seams } = extractContracts(file, src, rootOrExists);
    if (tcs.length) {
      thenChanges.set(file, tcs);
      for (const tc of tcs) {
        if (!reverseThen.has(tc.target)) reverseThen.set(tc.target, new Set());
        reverseThen.get(tc.target).add(file);
      }
    }
    if (seams.length) {
      seamsByFile.set(file, new Set(seams));
      for (const id of seams) {
        if (!seamsById.has(id)) seamsById.set(id, new Set());
        seamsById.get(id).add(file);
      }
    }
  }

  const peersOf = (file) => {
    const seen = new Set();
    const out = [];
    const add = (peer, via) => {
      if (peer === file) return;
      const k = `${peer}\0${via}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ file: peer, via });
    };
    for (const tc of thenChanges.get(file) || []) add(tc.target, 'LINT.ThenChange');
    for (const rev of reverseThen.get(file) || []) add(rev, 'LINT.ThenChange');
    for (const id of seamsByFile.get(file) || []) {
      for (const peer of seamsById.get(id) || []) add(peer, `@seam ${id}`);
    }
    return out.sort((a, b) => a.file.localeCompare(b.file) || a.via.localeCompare(b.via));
  };

  return { thenChanges, seamsById, seamsByFile, peersOf };
}

export function extractBoundaryTokens(file, src) {
  const ext = extname(file);
  const { code: clean } = scanSource(file, src);
  const tokens = new Set();
  const addEnv = (v) => { if (v && !isStdEnv(v)) tokens.add(`env:${v}`); };

  const envRe = /(?:(?:process|import\.meta|Bun)\.env(?:\??\.([A-Z][A-Z0-9_]{2,})|\??\[['"]([A-Z][A-Z0-9_]{2,})['"]\])|(?:Deno\.env\.(?:get|set)|os\.environ(?:\.(?:get|pop|setdefault))?|os\.(?:getenv|putenv|Getenv|LookupEnv|Setenv|Unsetenv)|(?:std::)?env::(?:var|var_os|set_var)|option_env!|env!|\.env)\s*(?:\(|\[)\s*['"]([A-Z][A-Z0-9_]{2,})['"])/g;
  for (const m of clean.matchAll(envRe)) addEnv(m[1] || m[2] || m[3]);

  // File-local constant folding for env-var names passed into env APIs (e.g. const FOO_ENV = "APP_FOO"; env::var(FOO_ENV))
  const localConst = new Map();
  for (const m of clean.matchAll(/\b(?:const|let|var|static)\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g)) {
    localConst.set(m[1], m[2]);
  }
  if (ext === '.py') {
    for (const m of clean.matchAll(/^([A-Z][A-Z0-9_]*)\s*=\s*['"]([A-Z][A-Z0-9_]{2,})['"]/gm)) localConst.set(m[1], m[2]);
  }
  if (localConst.size) {
    const idEnvRe = /(?:(?:process|import\.meta|Bun)\.env\??\[|Deno\.env\.(?:get|set)\(|os\.environ(?:\.(?:get|pop|setdefault))?(?:\(|\[)|os\.(?:getenv|putenv|Getenv|LookupEnv|Setenv|Unsetenv)\(|(?:std::)?env::(?:var|var_os|set_var)\(|\.env\()\s*([A-Za-z_]\w*)\b/g;
    for (const m of clean.matchAll(idEnvRe)) {
      const resolved = localConst.get(m[1]);
      if (resolved) addEnv(resolved);
    }
  }

  const litRe = /(['"`])([^\n\r'"`]{1,200})\1/g;
  const tailRe = /(?:^|[\\/}])([a-zA-Z0-9._-]*[a-zA-Z0-9_-]+\.(?:json|jsonl|ndjson|sock|pid|lock|db|sqlite|sqlite3))$/i;
  for (const m of clean.matchAll(litRe)) {
    const raw = m[2];
    if (raw.includes('://') || raw.startsWith('./') || raw.startsWith('../') || /\s/.test(raw)) continue;
    const tm = raw.match(tailRe);
    if (!tm) continue;
    const base = tm[1];
    if (!base || GENERIC_DATA_FILES.has(base)) continue;
    tokens.add(`file:${base}`);
  }

  return tokens;
}

function buildBoundaryIndex(root, prodSources, testSources, modCache) {
  const fileTokens = new Map();
  const tokenFiles = new Map();
  const tokenModules = new Map();
  const tokenLangs = new Map();
  const testTokenFiles = new Map();

  for (const [file, src] of prodSources) {
    const toks = extractBoundaryTokens(file, src);
    if (!toks.size) continue;
    fileTokens.set(file, toks);
    const mod = moduleOf(file, root, modCache);
    const lang = langOf(file);
    for (const tok of toks) {
      if (!tokenFiles.has(tok)) tokenFiles.set(tok, new Set());
      tokenFiles.get(tok).add(file);
      if (!tokenModules.has(tok)) tokenModules.set(tok, new Set());
      tokenModules.get(tok).add(mod);
      if (!tokenLangs.has(tok)) tokenLangs.set(tok, new Set());
      tokenLangs.get(tok).add(lang);
    }
  }
  for (const [file, src] of testSources) {
    const toks = extractBoundaryTokens(file, src);
    if (!toks.size) continue;
    fileTokens.set(file, toks);
    for (const tok of toks) {
      if (!testTokenFiles.has(tok)) testTokenFiles.set(tok, new Set());
      testTokenFiles.get(tok).add(file);
    }
  }
  return { fileTokens, tokenFiles, tokenModules, tokenLangs, testTokenFiles };
}

function makeReachability(graph) {
  const cache = new Map();
  const reaches = (start) => {
    if (cache.has(start)) return cache.get(start);
    const seen = new Set([start]);
    const q = [start];
    for (let i = 0; i < q.length; i++) {
      for (const v of graph.get(q[i]) || []) {
        if (!seen.has(v)) { seen.add(v); q.push(v); }
      }
    }
    cache.set(start, seen);
    return seen;
  };
  return { reaches, connected: (a, b) => reaches(a).has(b) || reaches(b).has(a) };
}

export function mineCoChange(root, prodFileSet, ref = 'HEAD', maxCommits = 600, maxFiles = 15, initialAlias = null) {
  const fileCommits = new Map();
  const peersByFile = new Map();
  if (!ref || !prodFileSet.size) return { fileCommits, peersByFile };
  let rawLog;
  try {
    rawLog = execFileSync('git', [
      '-c', 'core.quotepath=false', 'log', ref, '--no-merges', '-M', '--name-status', '--format=@@@%H', '-n', String(maxCommits),
    ], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    return { fileCommits, peersByFile };
  }

  const alias = new Map(initialAlias || []);
  const canon = (p) => {
    let cur = toPosix(p);
    let hops = 0;
    while (alias.has(cur) && hops++ < 25) cur = alias.get(cur);
    return cur;
  };

  const commits = [];
  let cur = null;
  for (const line of rawLog.split('\n')) {
    if (line.startsWith('@@@')) {
      if (cur && cur.size >= 1 && cur.size <= maxFiles) commits.push([...cur]);
      cur = new Set();
      continue;
    }
    if (!cur || !line) continue;
    const parts = line.split('\t');
    const code = parts[0];
    if (code.startsWith('R') && parts.length >= 3) {
      const next = canon(parts[2]);
      alias.set(toPosix(parts[1]), next);
      if (prodFileSet.has(next)) cur.add(next);
    } else if (parts[1]) {
      const p = canon(parts[1]);
      if (prodFileSet.has(p)) cur.add(p);
    }
  }
  if (cur && cur.size >= 1 && cur.size <= maxFiles) commits.push([...cur]);

  for (const fs of commits) {
    for (const f of fs) fileCommits.set(f, (fileCommits.get(f) || 0) + 1);
    if (fs.length < 2) continue;
    for (let i = 0; i < fs.length; i++) {
      const a = fs[i];
      if (!peersByFile.has(a)) peersByFile.set(a, new Map());
      const ma = peersByFile.get(a);
      for (let j = i + 1; j < fs.length; j++) {
        const b = fs[j];
        ma.set(b, (ma.get(b) || 0) + 1);
        if (!peersByFile.has(b)) peersByFile.set(b, new Map());
        peersByFile.get(b).set(a, (peersByFile.get(b).get(a) || 0) + 1);
      }
    }
  }
  return { fileCommits, peersByFile };
}

function readDiffHunks(root, baseRef, endRef, changedFiles, reverseRename, untrackedSet, allSources) {
  const hunks = new Map();
  let diffError = null;
  const ensure = (f) => {
    if (!hunks.has(f)) hunks.set(f, { ranges: [], lines: [], isUntracked: false, isDeleted: false });
    return hunks.get(f);
  };
  const trackedSpecs = new Set();
  for (const f of changedFiles) {
    if (untrackedSet.has(f)) continue;
    trackedSpecs.add(f);
    if (reverseRename.has(f)) trackedSpecs.add(reverseRename.get(f));
  }
  if (trackedSpecs.size) {
    const args = [
      '-c', 'core.quotepath=false', 'diff', '-U0', '-M', '--no-color', '--no-ext-diff',
      '--src-prefix=a/', '--dst-prefix=b/', baseRef,
    ];
    if (endRef) args.push(endRef);
    args.push('--', ...trackedSpecs);
    try {
      const out = execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
      let curFile = null;
      let oldFile = null;
      const stripHeaderPath = (s) => toPosix(s.replace(/\t$/, ''));
      for (const line of out.split('\n')) {
        if (line.startsWith('diff --git ')) { curFile = null; oldFile = null; continue; }
        if (line.startsWith('rename to ')) { curFile = stripHeaderPath(line.slice(10)); ensure(curFile); continue; }
        if (line.startsWith('--- a/')) { oldFile = stripHeaderPath(line.slice(6)); continue; }
        if (line.startsWith('+++ b/')) { curFile = stripHeaderPath(line.slice(6)); ensure(curFile); continue; }
        if (line.startsWith('+++ /dev/null')) {
          if (oldFile) { curFile = oldFile; ensure(curFile).isDeleted = true; }
          continue;
        }
        if (!curFile) continue;
        if (line.startsWith('@@ ')) {
          const hm = line.match(/\+(\d+)(?:,(\d+))?/);
          if (hm) {
            const start = Number(hm[1]);
            const count = hm[2] === undefined ? 1 : Number(hm[2]);
            ensure(curFile).ranges.push(count === 0 ? { start, end: start, isDeletion: true } : { start, end: start + count - 1, isDeletion: false });
          }
          continue;
        }
        if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
          ensure(curFile).lines.push(line.slice(1));
        }
      }
    } catch (err) {
      diffError = err.message || 'git diff failed';
    }
  }
  for (const f of changedFiles) {
    if (untrackedSet.has(f) && allSources.has(f)) {
      const src = allSources.get(f);
      hunks.set(f, { ranges: [{ start: 1, end: Infinity, isDeletion: false }], lines: src.split('\n'), isUntracked: true, isDeleted: false });
    }
  }
  return { hunks, diffError };
}

function tarjanScc(graph) {
  let idx = 0, nextScc = 0;
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], sccId = new Map();
  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    const frames = [{ v: root, neighbors: [...(graph.get(root) || [])], i: 0 }];
    index.set(root, idx); low.set(root, idx); idx++;
    stack.push(root); onStack.add(root);
    while (frames.length) {
      const top = frames[frames.length - 1];
      if (top.i < top.neighbors.length) {
        const w = top.neighbors[top.i++];
        if (!index.has(w)) {
          index.set(w, idx); low.set(w, idx); idx++;
          stack.push(w); onStack.add(w);
          frames.push({ v: w, neighbors: [...(graph.get(w) || [])], i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.v, Math.min(low.get(top.v), index.get(w)));
        }
      } else {
        frames.pop();
        if (frames.length) {
          const parent = frames[frames.length - 1].v;
          low.set(parent, Math.min(low.get(parent), low.get(top.v)));
        }
        if (low.get(top.v) === index.get(top.v)) {
          const id = nextScc++;
          while (true) {
            const w = stack.pop(); onStack.delete(w); sccId.set(w, id);
            if (w === top.v) break;
          }
        }
      }
    }
  }
  return sccId;
}

function shortestPath(graph, start, goal, allowed) {
  const prev = new Map([[start, null]]);
  const q = [start];
  for (let i = 0; i < q.length; i++) {
    const u = q[i];
    for (const w of graph.get(u) || []) {
      if (w === goal) {
        const path = [goal];
        for (let cur = u; cur !== null; cur = prev.get(cur)) path.push(cur);
        return path.reverse();
      }
      if (!prev.has(w) && allowed.has(w)) { prev.set(w, u); q.push(w); }
    }
  }
  return null;
}

function canonicalCycle(nodes) {
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i++) if (nodes[i] < nodes[minIdx]) minIdx = i;
  const rot = [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)];
  return [...rot, rot[0]];
}

const PKG_MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml'];

export function moduleOf(file, root = null, cache = null) {
  const dir = posix.dirname(file);
  if (dir === '.') return '.';
  if (cache?.has(dir)) return cache.get(dir);
  let res = null;
  if (root) {
    const parts = dir.split('/');
    for (let i = parts.length; i >= 1; i--) {
      const cand = parts.slice(0, i).join('/');
      if (PKG_MANIFESTS.some((m) => existsSync(join(root, cand, m)))) { res = cand; break; }
    }
  }
  if (!res) res = dir.split('/').slice(0, 2).join('/');
  if (cache) cache.set(dir, res);
  return res;
}

export function findCycles(graph) {
  const scc = tarjanScc(graph);
  const members = new Map();
  for (const [n, id] of scc) {
    if (!members.has(id)) members.set(id, new Set());
    members.get(id).add(n);
  }
  const seen = new Set();
  const cycles = [];
  for (const [u, targets] of graph) {
    for (const v of targets) {
      if (u === v) {
        const key = `${u} -> ${u}`;
        if (!seen.has(key)) { seen.add(key); cycles.push([u, u]); }
        continue;
      }
      if (scc.get(u) !== scc.get(v)) continue;
      const path = shortestPath(graph, v, u, members.get(scc.get(u)));
      if (!path) continue;
      const cyc = canonicalCycle(path);
      const key = cyc.join(' -> ');
      if (!seen.has(key)) { seen.add(key); cycles.push(cyc); }
    }
  }
  return cycles.sort((a, b) => a.length - b.length || a.join(' -> ').localeCompare(b.join(' -> ')));
}

export function diffGraphs(baseGraph, currGraph, changedFiles, fanInThreshold = 5, root = null, hubGraph = currGraph, renameMap = new Map(), showAll = false) {
  const modCache = new Map();
  const mod = (f) => moduleOf(f, root, modCache);
  const baseScc = tarjanScc(baseGraph);
  const currScc = tarjanScc(currGraph);
  const mappedBaseScc = new Map();
  for (const [n, id] of baseScc) mappedBaseScc.set(renameMap.get(n) || n, id);
  const baseSccMembers = new Map();
  for (const [n, id] of baseScc) {
    if (!baseSccMembers.has(id)) baseSccMembers.set(id, new Set());
    baseSccMembers.get(id).add(n);
  }
  const sccMembers = new Map();
  for (const [n, id] of currScc) {
    if (!sccMembers.has(id)) sccMembers.set(id, new Set());
    sccMembers.get(id).add(n);
  }

  const seenCycles = new Set();
  const newCycles = [];
  for (const [u, targets] of currGraph) {
    for (const v of targets) {
      if (baseGraph.get(u)?.has(v)) continue;
      if (u === v) {
        const key = `${u} -> ${u}`;
        if (!seenCycles.has(key)) { seenCycles.add(key); newCycles.push([u, u]); }
        continue;
      }
      if (currScc.get(u) !== currScc.get(v)) continue;
      if (mappedBaseScc.has(u) && mappedBaseScc.get(u) === mappedBaseScc.get(v)) continue;
      const path = shortestPath(currGraph, v, u, sccMembers.get(currScc.get(u)));
      if (!path) continue;
      const cyc = canonicalCycle(path);
      const key = cyc.join(' -> ');
      if (!seenCycles.has(key)) { seenCycles.add(key); newCycles.push(cyc); }
    }
  }

  const seenResolved = new Set();
  const resolvedCycles = [];
  for (const [u, targets] of baseGraph) {
    const u2 = renameMap.get(u) || u;
    for (const v of targets) {
      const v2 = renameMap.get(v) || v;
      if (u === v) {
        if (!currGraph.get(u2)?.has(u2)) {
          const key = `${u} -> ${u}`;
          if (!seenResolved.has(key)) { seenResolved.add(key); resolvedCycles.push([u, u]); }
        }
        continue;
      }
      if (baseScc.get(u) !== baseScc.get(v)) continue;
      if (currScc.has(u2) && currScc.get(u2) === currScc.get(v2)) continue;
      const path = shortestPath(baseGraph, v, u, baseSccMembers.get(baseScc.get(u)));
      if (!path) continue;
      const cyc = canonicalCycle(path);
      const key = cyc.join(' -> ');
      if (!seenResolved.has(key)) { seenResolved.add(key); resolvedCycles.push(cyc); }
    }
  }

  const baseModEdges = new Set();
  for (const [u, targets] of baseGraph) {
    if (isTestFile(u)) continue;
    const mu = mod(u);
    for (const v of targets) {
      if (isTestFile(v)) continue;
      const mv = mod(v);
      if (mu !== mv) baseModEdges.add(`${mu} -> ${mv}`);
    }
  }
  const newModEdgeMap = new Map();
  for (const [u, targets] of currGraph) {
    if (isTestFile(u)) continue;
    const mu = mod(u);
    for (const v of targets) {
      if (isTestFile(v)) continue;
      const mv = mod(v);
      if (mu === mv) continue;
      const key = `${mu} -> ${mv}`;
      if (baseModEdges.has(key)) continue;
      if (!newModEdgeMap.has(key)) newModEdgeMap.set(key, []);
      newModEdgeMap.get(key).push(`${u} -> ${v}`);
    }
  }
  const newCrossModuleEdges = [...newModEdgeMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([boundary, examples]) => ({ boundary, count: examples.length, examples: showAll ? examples : examples.slice(0, 3) }));

  const dependents = new Map();
  for (const [u, targets] of hubGraph) {
    if (isTestFile(u)) continue;
    for (const v of targets) {
      if (isTestFile(v)) continue;
      if (!dependents.has(v)) dependents.set(v, []);
      dependents.get(v).push(u);
    }
  }
  const hubs = [];
  for (const f of changedFiles) {
    if (isTestFile(f)) continue;
    const deps = dependents.get(f);
    if (!deps || deps.length < fanInThreshold) continue;
    deps.sort();
    hubs.push({ file: f, dependents: deps.length, sample: showAll ? deps : deps.slice(0, 4) });
  }
  hubs.sort((a, b) => b.dependents - a.dependents || a.file.localeCompare(b.file));

  return { newCycles, resolvedCycles, newCrossModuleEdges, hubs };
}

function readGitBatch(root, ref, files) {
  if (!files.length) return new Map();
  const input = files.map((f) => `${ref}:${f}`).join('\n') + '\n';
  const raw = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input, maxBuffer: 64 * 1024 * 1024 });
  const out = new Map();
  let off = 0;
  for (const f of files) {
    const nl = raw.indexOf(10, off);
    if (nl < 0) break;
    const header = raw.subarray(off, nl).toString('utf8');
    off = nl + 1;
    if (header.endsWith(' missing')) continue;
    const size = Number(header.split(' ')[2]);
    out.set(f, raw.subarray(off, off + size).toString('utf8'));
    off += size + 1;
  }
  return out;
}

function resolveDefaultBranch(root) {
  for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
    try { git(root, ['rev-parse', '--verify', `${ref}^{commit}`]); return ref; } catch {}
  }
  return null;
}

function parseNameStatusZ(out, changed, renameMap, pureRenames = null, renamedFrom = null) {
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    if ((code.startsWith('R') || code.startsWith('C')) && i + 2 < parts.length) {
      const oldP = toPosix(parts[++i]), newP = toPosix(parts[++i]);
      if (code.startsWith('R')) {
        renameMap.set(oldP, newP);
        if (renamedFrom) renamedFrom.add(oldP);
        if (pureRenames && code === 'R100') pureRenames.add(newP);
        changed.add(oldP);
      }
      changed.add(newP);
    } else if (i + 1 < parts.length) {
      changed.add(toPosix(parts[++i]));
    }
  }
}

export function runDiff(cwd, baseArg, fanInThreshold = 5, showAll = false) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  let baseRef = baseArg;
  let baseLabel = baseArg || '';
  let diffEndRef = null;
  const changed = new Set();
  const untrackedSet = new Set();
  const renameMap = new Map();
  const pureRenames = new Set();
  const renamedFrom = new Set();

  if (baseRef) {
    const baseArgSha = git(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]).trim();
    try {
      const mb = git(root, ['merge-base', baseRef, 'HEAD']).trim();
      baseLabel = mb === baseArgSha ? baseArg : `${baseArg} (merge-base)`;
      baseRef = mb;
    } catch {}
    parseNameStatusZ(git(root, ['diff', '-M', '-z', '--name-status', baseRef]), changed, renameMap, pureRenames, renamedFrom);
    for (const f of git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean)) {
      const p = toPosix(f);
      changed.add(p);
      untrackedSet.add(p);
    }
  } else {
    const dirtyTracked = git(root, ['diff', '-M', '-z', '--name-status', 'HEAD']);
    const untrackedAll = git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean).map(toPosix);
    const untrackedSrc = untrackedAll.filter((f) => SRC_EXTS.has(extname(f)) && !isIgnoredPath(f));
    if (dirtyTracked.length > 0 || untrackedSrc.length) {
      baseRef = 'HEAD';
      baseLabel = 'HEAD (uncommitted)';
      parseNameStatusZ(dirtyTracked, changed, renameMap, pureRenames, renamedFrom);
      for (const f of untrackedAll) { changed.add(f); untrackedSet.add(f); }
    } else {
      const headSha = git(root, ['rev-parse', 'HEAD']).trim();
      const defBranch = resolveDefaultBranch(root);
      let mb = null;
      if (defBranch) {
        try { mb = git(root, ['merge-base', 'HEAD', defBranch]).trim(); } catch {}
      }
      if (mb && mb !== headSha) {
        baseRef = mb;
        diffEndRef = 'HEAD';
        baseLabel = `${defBranch} (merge-base)`;
        parseNameStatusZ(git(root, ['diff', '-M', '-z', '--name-status', baseRef, 'HEAD']), changed, renameMap, pureRenames, renamedFrom);
      } else {
        try {
          git(root, ['rev-parse', '--verify', 'HEAD~1^{commit}']);
          baseRef = 'HEAD~1';
          diffEndRef = 'HEAD';
          baseLabel = 'HEAD~1';
          parseNameStatusZ(git(root, ['diff', '-M', '-z', '--name-status', 'HEAD~1', 'HEAD']), changed, renameMap, pureRenames, renamedFrom);
        } catch {
          return {
            base: null, baseLabel: 'initial commit', changedCount: 0,
            newCycles: [], resolvedCycles: [], newCrossModuleEdges: [], hubs: [],
            untouchedContracts: [], untouchedCoChanged: [], untouchedBoundaries: [],
            skippedBoundaries: [], unresolved: [],
          };
        }
      }
    }
  }

  const currFiles = scanFiles(root);
  const currFileSet = new Set(currFiles);
  const { valueGraph: currGraph, fullGraph: currFullGraph, prodSources, testSources, unresolved } = buildDualGraphs(root, currFiles);
  const allSources = new Map([...prodSources, ...testSources]);

  const baseTree = git(root, ['ls-tree', '-r', '-z', '--name-only', baseRef]).split('\0').filter(Boolean).map(toPosix);
  const baseTreeSet = new Set(baseTree);
  const baseFiles = baseTree.filter((f) => SRC_EXTS.has(extname(f)) && !isIgnoredPath(f));
  const baseFileSet = new Set(baseFiles);
  const baseCtx = makeCtx(baseFiles, root);

  const changedInBase = [...changed].filter((f) => baseFileSet.has(f));
  const baseContents = readGitBatch(root, baseRef, changedInBase);
  const baseGraph = new Map();
  for (const f of baseFiles) {
    if (changed.has(f)) {
      const src = baseContents.get(f);
      baseGraph.set(f, src == null ? new Set() : extractImports(f, src, baseCtx, { includeTypeOnly: false, forCycles: true }));
    } else {
      const edges = new Set();
      for (const t of currGraph.get(f) || []) if (baseFileSet.has(t)) edges.add(t);
      baseGraph.set(f, edges);
    }
  }

  const changedSrc = [...changed].filter((f) => !renamedFrom.has(f) && (currFileSet.has(f) || baseFileSet.has(f)));
  const prodFileSet = new Set(prodSources.keys());
  const modCache = new Map();
  const reach = makeReachability(currFullGraph);
  const contracts = buildContractIndex(allSources, root);
  const boundaries = buildBoundaryIndex(root, prodSources, testSources, modCache);
  const coChange = mineCoChange(root, prodFileSet, baseRef, 600, 15, renameMap);
  const reverseRename = new Map();
  for (const [oldP, newP] of renameMap) reverseRename.set(newP, oldP);

  const editedSrc = changedSrc.filter((f) => !pureRenames.has(f));
  const { hunks, diffError } = readDiffHunks(root, baseRef, diffEndRef, editedSrc, reverseRename, untrackedSet, allSources);

  const untouchedContracts = [];
  const seenContract = new Set();
  const seenSeamTarget = new Set();
  const addUntouchedContract = (file, target, via) => {
    const k = `${file}\0${target}\0${via}`;
    if (seenContract.has(k)) return;
    seenContract.add(k);
    untouchedContracts.push({ file, target, via });
  };
  const rangeOverlaps = (r, startLine, endLine) => (
    r.isDeletion ? (r.start >= startLine && r.start < endLine) : (r.start <= endLine && r.end >= startLine)
  );
  const isTargetTouched = (target) => changed.has(target) || (renameMap.has(target) && changed.has(renameMap.get(target)));
  const baseExists = (p) => baseTreeSet.has(p);
  for (const file of editedSrc) {
    if (file.endsWith('.d.ts')) continue;
    const h = hunks.get(file);
    const hasContentChange = Boolean(h && (h.ranges.length || h.isDeleted || h.isUntracked));
    const currTcs = contracts.thenChanges.get(file) || [];
    const baseKey = reverseRename.get(file) || file;
    const baseExtracted = baseContents.has(baseKey) ? extractContracts(baseKey, baseContents.get(baseKey), baseExists) : { thenChanges: [], seams: [] };

    if (hasContentChange) {
      for (const tc of currTcs) {
        if (isTargetTouched(tc.target)) continue;
        const wholeFile = tc.startLine === 1 && tc.endLine === Infinity;
        const overlaps = wholeFile || h.isDeleted || h.isUntracked || h.ranges.some((r) => rangeOverlaps(r, tc.startLine, tc.endLine));
        if (overlaps) addUntouchedContract(file, tc.target, 'LINT.ThenChange');
      }
      const currTargets = new Set(currTcs.map((tc) => tc.target));
      for (const btc of baseExtracted.thenChanges) {
        const mapped = renameMap.get(btc.target) || btc.target;
        if (currTargets.has(btc.target) || currTargets.has(mapped) || isTargetTouched(btc.target)) continue;
        addUntouchedContract(file, mapped, 'LINT.ThenChange');
      }

      const seamIds = new Set([...(contracts.seamsByFile.get(file) || []), ...baseExtracted.seams]);
      for (const id of seamIds) {
        for (const peer of contracts.seamsById.get(id) || []) {
          if (peer === file || isTargetTouched(peer)) continue;
          const sk = `${peer}\0${id}`;
          if (seenSeamTarget.has(sk)) continue;
          seenSeamTarget.add(sk);
          addUntouchedContract(file, peer, `@seam ${id}`);
        }
      }
    }
  }
  untouchedContracts.sort((a, b) => a.file.localeCompare(b.file) || a.target.localeCompare(b.target) || a.via.localeCompare(b.via));

  const untouchedCoChanged = [];
  for (const file of editedSrc) {
    if (!prodFileSet.has(file)) continue;
    const h = hunks.get(file);
    if (!h || (!h.ranges.length && !h.isDeleted && !h.isUntracked)) continue;
    const total = coChange.fileCommits.get(file) || 0;
    if (total < 3) continue;
    for (const [peer, shared] of coChange.peersByFile.get(file) || []) {
      if (shared < 3 || changed.has(peer) || !prodFileSet.has(peer)) continue;
      if (reach.connected(file, peer)) continue;
      if (shared / total < 0.4) continue;
      untouchedCoChanged.push({ file, peer, shared, total });
    }
  }
  untouchedCoChanged.sort((a, b) => (b.shared / b.total) - (a.shared / a.total) || b.shared - a.shared || a.file.localeCompare(b.file) || a.peer.localeCompare(b.peer));

  const untouchedBoundaries = [];
  const skippedBoundaryMap = new Map();
  for (const file of editedSrc) {
    if (isTestFile(file) || file.endsWith('.d.ts')) continue;
    const h = hunks.get(file);
    if (!h || !h.lines.length) continue;
    const touchedTokens = extractBoundaryTokens(file, h.lines.join('\n'));
    if (!touchedTokens.size) continue;
    const fileMod = moduleOf(file, root, modCache);
    const fileLang = langOf(file);
    const peerToks = new Map();
    for (const tok of touchedTokens) {
      const holders = boundaries.tokenFiles.get(tok);
      const mods = boundaries.tokenModules.get(tok);
      const testHolders = boundaries.testTokenFiles.get(tok);
      const prodTooCommon = Boolean((holders && holders.size > BOUNDARY_MAX_FILES) || (mods && mods.size > BOUNDARY_MAX_MODULES));
      if (prodTooCommon) {
        skippedBoundaryMap.set(tok, { token: tok, files: (holders?.size || 0) + (testHolders?.size || 0) });
      } else if (holders && holders.size) {
        for (const peer of holders) {
          if (peer === file || changed.has(peer)) continue;
          if (moduleOf(peer, root, modCache) === fileMod && langOf(peer) === fileLang) continue;
          if (reach.reaches(peer).has(file) || currFullGraph.get(file)?.has(peer)) continue;
          if (!peerToks.has(peer)) peerToks.set(peer, new Set());
          peerToks.get(peer).add(tok);
        }
      }
      if (testHolders && testHolders.size) {
        if (testHolders.size > BOUNDARY_MAX_FILES) {
          if (!skippedBoundaryMap.has(tok)) skippedBoundaryMap.set(tok, { token: tok, files: testHolders.size, scope: 'test' });
        } else if (!prodTooCommon) {
          for (const testPeer of testHolders) {
            if (changed.has(testPeer) || reach.reaches(testPeer).has(file)) continue;
            if (!peerToks.has(testPeer)) peerToks.set(testPeer, new Set());
            peerToks.get(testPeer).add(tok);
          }
        }
      }
    }
    for (const [peer, toks] of peerToks) {
      untouchedBoundaries.push({ file, peer, tokens: [...toks].sort() });
    }
  }
  untouchedBoundaries.sort((a, b) => b.tokens.length - a.tokens.length || a.file.localeCompare(b.file) || a.peer.localeCompare(b.peer));
  const skippedBoundaries = [...skippedBoundaryMap.values()].sort((a, b) => b.files - a.files || a.token.localeCompare(b.token));

  return {
    base: baseRef,
    baseLabel,
    changedCount: changedSrc.length,
    ...diffGraphs(baseGraph, currGraph, changedSrc, fanInThreshold, root, currFullGraph, renameMap, showAll),
    untouchedContracts,
    untouchedCoChanged,
    untouchedBoundaries,
    skippedBoundaries,
    ...(diffError ? { diffError } : {}),
    unresolved,
  };
}

export function findImpact(root, rawFiles, callerCwd = root) {
  const realRoot = realpathSync(root);
  const files = scanFiles(root);
  const fileSet = new Set(files);
  const targets = rawFiles.map((f) => {
    let abs = resolve(callerCwd, f);
    if (!existsSync(abs) && callerCwd !== root) abs = resolve(root, f);
    if (!existsSync(abs)) throw new Error(`File not found in repo: ${f}`);
    const realAbs = realpathSync(abs);
    const rel = toPosix(relative(realRoot, realAbs));
    if (rel.startsWith('..')) throw new Error(`File not found in repo: ${f}`);
    if (statSync(realAbs).isDirectory()) throw new Error(`Target is a directory, not a source file: ${f}`);
    if (!SRC_EXTS.has(extname(rel))) throw new Error(`Unsupported non-source file: ${f}`);
    if (!fileSet.has(rel)) throw new Error(`File is outside or ignored by the graph: ${f}`);
    return rel;
  });
  const unresolved = [];
  const allSources = new Map();
  const graph = buildGraph(root, files, { includeTypeOnly: true, unresolved, sources: allSources });
  const prodSources = new Map();
  const testSources = new Map();
  for (const [f, src] of allSources) {
    if (isTestFile(f)) testSources.set(f, src);
    else if (!f.endsWith('.d.ts')) prodSources.set(f, src);
  }
  const prodFileSet = new Set(prodSources.keys());
  const modCache = new Map();
  const reach = makeReachability(graph);
  const contractIdx = buildContractIndex(allSources, root);
  const boundaryIdx = buildBoundaryIndex(root, prodSources, testSources, modCache);
  const coChange = mineCoChange(root, prodFileSet, 'HEAD');

  const prodRev = new Map();
  const testRev = new Map();
  const goTestsByDir = new Map();
  for (const f of files) {
    if (f.endsWith('_test.go')) {
      const d = posix.dirname(f);
      if (!goTestsByDir.has(d)) goTestsByDir.set(d, []);
      goTestsByDir.get(d).push(f);
    }
  }
  for (const [u, deps] of graph) {
    const uTest = isTestFile(u);
    for (const v of deps) {
      if (isTestFile(v)) continue;
      const targetMap = uTest ? testRev : prodRev;
      if (!targetMap.has(v)) targetMap.set(v, []);
      targetMap.get(v).push(u);
    }
  }
  for (const f of files) {
    if (f.endsWith('.go') && !isTestFile(f)) {
      const sameDirTests = goTestsByDir.get(posix.dirname(f));
      if (sameDirTests) {
        if (!testRev.has(f)) testRev.set(f, []);
        for (const t of sameDirTests) testRev.get(f).push(t);
      }
    }
  }
  const entries = targets.map((file) => {
    const direct = [...new Set(prodRev.get(file) || [])].sort();
    const directSet = new Set(direct);
    const twoHopSet = new Set();
    for (const d of direct) {
      for (const d2 of prodRev.get(d) || []) {
        if (d2 !== file && !directSet.has(d2)) twoHopSet.add(d2);
      }
    }
    const twoHop = [...twoHopSet].sort();
    const depth = new Map([[file, 0]]);
    const q = [file];
    for (let i = 0; i < q.length; i++) {
      for (const nxt of prodRev.get(q[i]) || []) {
        if (!depth.has(nxt)) { depth.set(nxt, depth.get(q[i]) + 1); q.push(nxt); }
      }
    }
    const testHops = new Map();
    for (const dep of q) {
      for (const t of testRev.get(dep) || []) {
        if (!testHops.has(t)) testHops.set(t, depth.get(dep));
      }
    }
    const tests = [...testHops.keys()].sort((a, b) => testHops.get(a) - testHops.get(b) || a.localeCompare(b));
    const staticTestSet = new Set(tests);

    const contracts = contractIdx.peersOf(file);

    const coChanged = [];
    const targetCommits = coChange.fileCommits.get(file) || 0;
    if (targetCommits >= 3) {
      for (const [peer, shared] of coChange.peersByFile.get(file) || []) {
        if (shared < 3 || reach.connected(file, peer)) continue;
        const peerCommits = coChange.fileCommits.get(peer) || 0;
        if (peerCommits < 3) continue;
        const pT = shared / targetCommits;
        const pP = shared / peerCommits;
        if (Math.max(pT, pP) < 0.35 || Math.min(pT, pP) < 0.15) continue;
        coChanged.push({ file: peer, shared, targetCommits, peerCommits });
      }
      coChanged.sort((a, b) => ((2 * b.shared) / (b.targetCommits + b.peerCommits)) - ((2 * a.shared) / (a.targetCommits + a.peerCommits))
        || b.shared - a.shared || a.file.localeCompare(b.file));
    }

    const sharedBoundaries = [];
    const boundaryTests = [];
    const skippedBoundaries = [];
    const fileToks = boundaryIdx.fileTokens.get(file);
    if (fileToks && fileToks.size) {
      const fileMod = moduleOf(file, root, modCache);
      const fileLang = langOf(file);
      const peerToks = new Map();
      const testPeerToks = new Map();
      for (const tok of fileToks) {
        const holders = boundaryIdx.tokenFiles.get(tok);
        const mods = boundaryIdx.tokenModules.get(tok);
        const langs = boundaryIdx.tokenLangs.get(tok);
        const testHolders = boundaryIdx.testTokenFiles.get(tok);
        const prodTooCommon = Boolean((holders && holders.size > BOUNDARY_MAX_FILES) || (mods && mods.size > BOUNDARY_MAX_MODULES));
        if (prodTooCommon) {
          skippedBoundaries.push({ token: tok, files: (holders?.size || 0) + (testHolders?.size || 0) });
        } else if (holders && holders.size >= 2 && ((mods && mods.size >= 2) || (langs && langs.size >= 2))) {
          for (const peer of holders) {
            if (peer === file) continue;
            if (moduleOf(peer, root, modCache) === fileMod && langOf(peer) === fileLang) continue;
            if (reach.reaches(peer).has(file) || graph.get(file)?.has(peer)) continue;
            if (!peerToks.has(peer)) peerToks.set(peer, new Set());
            peerToks.get(peer).add(tok);
          }
        }
        if (testHolders && testHolders.size && !isTestFile(file)) {
          if (testHolders.size > BOUNDARY_MAX_FILES) {
            if (!prodTooCommon) skippedBoundaries.push({ token: tok, files: testHolders.size, scope: 'test' });
          } else if (!prodTooCommon) {
            for (const testPeer of testHolders) {
              if (staticTestSet.has(testPeer)) continue;
              if (!testPeerToks.has(testPeer)) testPeerToks.set(testPeer, new Set());
              testPeerToks.get(testPeer).add(tok);
            }
          }
        }
      }
      for (const [peer, toks] of peerToks) sharedBoundaries.push({ file: peer, tokens: [...toks].sort() });
      sharedBoundaries.sort((a, b) => b.tokens.length - a.tokens.length || a.file.localeCompare(b.file));
      for (const [peer, toks] of testPeerToks) boundaryTests.push({ file: peer, tokens: [...toks].sort() });
      boundaryTests.sort((a, b) => b.tokens.length - a.tokens.length || a.file.localeCompare(b.file));
      skippedBoundaries.sort((a, b) => b.files - a.files || a.token.localeCompare(b.token));
    }

    return { file, direct, twoHop, transitiveCount: q.length - 1, tests, boundaryTests, contracts, coChanged, sharedBoundaries, skippedBoundaries };
  });
  entries.unresolved = unresolved.filter((u) => !isTestFile(u.file));
  return entries;
}

export function findOwners(root, terms, limit = 15) {
  const rawNeedles = [...new Set(terms.flatMap(tokenize))];
  const filtered = rawNeedles.filter((t) => !(t.length <= 2 && STOP_TOKENS.has(t)));
  const needles = filtered.length ? filtered : rawNeedles;
  if (!needles.length) return [];
  const files = scanFiles(root);
  const results = [];

  for (const f of files) {
    if (isTestFile(f) || f.endsWith('.d.ts')) continue;
    const baseTokens = tokenize(posix.basename(f, extname(f)));
    const dir = posix.dirname(f);
    const dirTokens = dir === '.' ? [] : tokenize(dir);
    const src = readFileSync(join(root, f), 'utf8');
    const exports = extractExports(f, src);

    let score = 0;
    const matchedTerms = new Set();
    const matchedExports = [];

    for (const exp of exports) {
      const expTokens = tokenize(exp);
      const le = exp.toLowerCase();
      let expScore = 0;
      for (const n of needles) {
        if (le === n) { expScore += 12; matchedTerms.add(n); }
        else if (expTokens.includes(n)) { expScore += 8; matchedTerms.add(n); }
        else if (expTokens.some((t) => t.startsWith(n))) { expScore += 4; matchedTerms.add(n); }
      }
      if (expScore > 0) matchedExports.push({ name: exp, score: expScore });
    }

    for (const n of needles) {
      if (baseTokens.includes(n)) { score += 8; matchedTerms.add(n); }
      else if (baseTokens.some((t) => t.startsWith(n))) { score += 4; matchedTerms.add(n); }
      else if (dirTokens.includes(n)) { score += 2; matchedTerms.add(n); }
      else if (dirTokens.some((t) => t.startsWith(n))) { score += 1; matchedTerms.add(n); }
    }

    matchedExports.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    score += matchedExports.slice(0, 5).reduce((s, e) => s + e.score, 0);
    if (score === 0) continue;
    score += matchedTerms.size * 10 + (matchedTerms.size === needles.length ? 12 : 0);
    results.push({ file: f, dir, score, exports: matchedExports.slice(0, 5).map((e) => e.name) });
  }

  results.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return results.slice(0, limit);
}

function formatCycleLine(cyc, showAll = false) {
  const hops = cyc.length - 1;
  if (!showAll && hops > 10) {
    return `${cyc.slice(0, 4).join(' -> ')} -> ... (${hops - 6} more) -> ${cyc.slice(-3).join(' -> ')}`;
  }
  return cyc.join(' -> ');
}

function formatUnresolvedNote(unresolved, showAll = false) {
  if (!unresolved || !unresolved.length) return null;
  const shown = showAll ? unresolved : unresolved.slice(0, 3);
  const sample = shown.map((u) => `${u.file}: ${u.spec}`).join(', ');
  const more = unresolved.length > shown.length ? `, +${unresolved.length - shown.length} more` : '';
  return `note: ${unresolved.length} unresolved local/alias imports (${sample}${more})`;
}

function formatSkippedBoundaries(skipped, showAll = false) {
  if (!skipped || !skipped.length) return null;
  const shown = showAll ? skipped : skipped.slice(0, 4);
  const items = shown.map((s) => `${s.token} (${s.files}${s.scope === 'test' ? ' test' : ''} files)`).join(', ');
  const more = skipped.length > shown.length ? `, +${skipped.length - shown.length} more` : '';
  return `skipped common boundaries (${skipped.length}): ${items}${more}`;
}

function formatDiff(res, showAll = false) {
  const {
    base, baseLabel, changedCount = 0, newCycles, resolvedCycles = [], newCrossModuleEdges, hubs,
    untouchedContracts = [], untouchedCoChanged = [], untouchedBoundaries = [],
    skippedBoundaries = [], diffError = null, unresolved = [],
  } = res;
  const label = baseLabel || base || 'base';
  const header = `diff vs ${label} (${changedCount} changed)`;
  const notes = [];
  if (diffError) notes.push(`note: diff hunk parse failed (${diffError}); hunk-based checks skipped`);
  const skipLine = formatSkippedBoundaries(skippedBoundaries, showAll);
  if (skipLine) notes.push(`note: ${skipLine}`);
  const unresolvedLine = formatUnresolvedNote(unresolved, showAll);
  if (unresolvedLine) notes.push(unresolvedLine);
  if (!newCycles.length && !resolvedCycles.length && !newCrossModuleEdges.length && !hubs.length
    && !untouchedContracts.length && !untouchedCoChanged.length && !untouchedBoundaries.length) {
    return notes.length ? `${header}: clean\n${notes.join('\n')}` : `${header}: clean`;
  }
  const lines = [`${header}:`];
  const cap = (arr) => (showAll ? arr : arr.slice(0, 20));
  if (newCycles.length) {
    const sorted = [...newCycles].sort((a, b) => a.length - b.length || a.join(' -> ').localeCompare(b.join(' -> ')));
    const shown = cap(sorted);
    lines.push(`new cycles (${newCycles.length}):`);
    for (const c of shown) lines.push(`  ${formatCycleLine(c, showAll)}`);
    if (sorted.length > shown.length) lines.push(`  ... +${sorted.length - shown.length} more (pass --all for full list)`);
  }
  if (resolvedCycles.length) {
    const sorted = [...resolvedCycles].sort((a, b) => a.length - b.length || a.join(' -> ').localeCompare(b.join(' -> ')));
    const shown = cap(sorted);
    lines.push(`resolved cycles (${resolvedCycles.length}):`);
    for (const c of shown) lines.push(`  ${formatCycleLine(c, showAll)}`);
    if (sorted.length > shown.length) lines.push(`  ... +${sorted.length - shown.length} more (pass --all for full list)`);
  }
  if (newCrossModuleEdges.length) {
    const shown = cap(newCrossModuleEdges);
    lines.push(`new cross-module edges (${newCrossModuleEdges.length}):`);
    for (const e of shown) {
      const more = e.count > e.examples.length ? `, +${e.count - e.examples.length} more` : '';
      lines.push(`  ${e.boundary} (${e.examples.join(', ')}${more})`);
    }
    if (newCrossModuleEdges.length > shown.length) lines.push(`  ... +${newCrossModuleEdges.length - shown.length} more (pass --all for full list)`);
  }
  if (hubs.length) {
    const shown = cap(hubs);
    lines.push(`high fan-in hubs touched (${hubs.length}):`);
    for (const h of shown) {
      const more = h.dependents > h.sample.length ? `, +${h.dependents - h.sample.length} more` : '';
      lines.push(`  ${h.file} (${h.dependents} dependents: ${h.sample.join(', ')}${more})`);
    }
    if (hubs.length > shown.length) lines.push(`  ... +${hubs.length - shown.length} more (pass --all for full list)`);
  }
  if (untouchedContracts.length) {
    const shown = cap(untouchedContracts);
    lines.push(`untouched contracts (${untouchedContracts.length}):`);
    for (const c of shown) lines.push(`  ${c.file} -> ${c.target} (${c.via})`);
    if (untouchedContracts.length > shown.length) lines.push(`  ... +${untouchedContracts.length - shown.length} more (pass --all for full list)`);
  }
  if (untouchedCoChanged.length) {
    const shown = cap(untouchedCoChanged);
    lines.push(`untouched co-changed peers (${untouchedCoChanged.length}):`);
    for (const c of shown) lines.push(`  ${c.file} -> ${c.peer} (${c.shared}/${c.total} commits)`);
    if (untouchedCoChanged.length > shown.length) lines.push(`  ... +${untouchedCoChanged.length - shown.length} more (pass --all for full list)`);
  }
  if (untouchedBoundaries.length) {
    const shown = cap(untouchedBoundaries);
    lines.push(`untouched boundary peers (${untouchedBoundaries.length}):`);
    for (const b of shown) lines.push(`  ${b.file} -> ${b.peer} (${b.tokens.join(', ')})`);
    if (untouchedBoundaries.length > shown.length) lines.push(`  ... +${untouchedBoundaries.length - shown.length} more (pass --all for full list)`);
  }
  for (const n of notes) lines.push(n);
  return lines.join('\n');
}

function formatOwners(matches, total = matches.length) {
  if (!matches.length) return 'no matches';
  const byDir = new Map();
  for (const m of matches) {
    if (!byDir.has(m.dir)) byDir.set(m.dir, []);
    byDir.get(m.dir).push(m);
  }
  const lines = [];
  for (const [dir, items] of byDir) {
    lines.push(`${dir}/`);
    for (const it of items) {
      const ex = it.exports.length ? ` [${it.exports.join(', ')}]` : '';
      lines.push(`  ${posix.basename(it.file)}${ex}`);
    }
  }
  if (total > matches.length) lines.push(`... +${total - matches.length} more (pass --all for full list)`);
  return lines.join('\n');
}

function formatCycles(cycles, unresolved = [], showAll = false) {
  const note = formatUnresolvedNote(unresolved, showAll);
  if (!cycles.length) return note ? `clean\n${note}` : 'clean';
  const sorted = [...cycles].sort((a, b) => a.length - b.length || a.join(' -> ').localeCompare(b.join(' -> ')));
  const minHops = sorted[0].length - 1;
  const maxHops = sorted[sorted.length - 1].length - 1;
  const shown = showAll ? sorted : sorted.slice(0, 20);
  const lines = [`cycles: ${sorted.length} total (shortest ${minHops}, longest ${maxHops} hops)`];
  for (const c of shown) lines.push(`  ${formatCycleLine(c, showAll)}`);
  if (sorted.length > shown.length) lines.push(`... +${sorted.length - shown.length} more (pass --all for full list)`);
  if (note) lines.push(note);
  return lines.join('\n');
}

function formatImpact(entries, showAll = false) {
  const note = formatUnresolvedNote(entries.unresolved, showAll);
  const lines = [];
  let truncated = false;
  for (const e of entries) {
    const tests = e.tests || [];
    const boundaryTests = e.boundaryTests || [];
    const contracts = e.contracts || [];
    const coChanged = e.coChanged || [];
    const sharedBoundaries = e.sharedBoundaries || [];
    const skippedBoundaries = e.skippedBoundaries || [];
    lines.push(`${e.file} (${e.direct.length} direct, ${e.twoHop.length} 2-hop, ${e.transitiveCount} transitive)`);
    if (e.direct.length) {
      const shown = showAll ? e.direct : e.direct.slice(0, 20);
      if (e.direct.length > shown.length) truncated = true;
      const more = e.direct.length > shown.length ? `, +${e.direct.length - shown.length} more` : '';
      lines.push(`  direct: ${shown.join(', ')}${more}`);
    }
    if (e.twoHop.length) {
      const shown = showAll ? e.twoHop : e.twoHop.slice(0, 6);
      if (e.twoHop.length > shown.length) truncated = true;
      const more = e.twoHop.length > shown.length ? `, +${e.twoHop.length - shown.length} more` : '';
      lines.push(`  2-hop: ${shown.join(', ')}${more}`);
    }
    if (tests.length) {
      const shown = showAll ? tests : tests.slice(0, 8);
      if (tests.length > shown.length) truncated = true;
      const more = tests.length > shown.length ? `, +${tests.length - shown.length} more` : '';
      lines.push(`  tests (${tests.length}): ${shown.join(', ')}${more}`);
    } else {
      lines.push('  tests (0): none');
    }
    if (boundaryTests.length) {
      const shown = showAll ? boundaryTests : boundaryTests.slice(0, 6);
      if (boundaryTests.length > shown.length) truncated = true;
      const more = boundaryTests.length > shown.length ? `, +${boundaryTests.length - shown.length} more` : '';
      lines.push(`  boundary tests (${boundaryTests.length}): ${shown.map((b) => `${b.file} [${b.tokens.join(', ')}]`).join(', ')}${more}`);
    }
    if (contracts.length) {
      const shown = showAll ? contracts : contracts.slice(0, 6);
      if (contracts.length > shown.length) truncated = true;
      const more = contracts.length > shown.length ? `, +${contracts.length - shown.length} more` : '';
      lines.push(`  contracts (${contracts.length}): ${shown.map((c) => `${c.file} (${c.via})`).join(', ')}${more}`);
    }
    if (coChanged.length) {
      const shown = showAll ? coChanged : coChanged.slice(0, 6);
      if (coChanged.length > shown.length) truncated = true;
      const more = coChanged.length > shown.length ? `, +${coChanged.length - shown.length} more` : '';
      lines.push(`  co-changed (no import) (${coChanged.length}): ${shown.map((c) => `${c.file} (${c.shared}/${c.targetCommits} target, ${c.shared}/${c.peerCommits} peer)`).join(', ')}${more}`);
    }
    if (sharedBoundaries.length) {
      const shown = showAll ? sharedBoundaries : sharedBoundaries.slice(0, 6);
      if (sharedBoundaries.length > shown.length) truncated = true;
      const more = sharedBoundaries.length > shown.length ? `, +${sharedBoundaries.length - shown.length} more` : '';
      lines.push(`  shared boundaries (no import) (${sharedBoundaries.length}): ${shown.map((b) => `${b.file} [${b.tokens.join(', ')}]`).join(', ')}${more}`);
    }
    const skipLine = formatSkippedBoundaries(skippedBoundaries, showAll);
    if (skipLine) lines.push(`  ${skipLine}`);
  }
  if (truncated) lines.push('... pass --all for full list');
  if (note) lines.push(note);
  return lines.join('\n');
}

const HELP = `Usage: node graph.mjs <mode> [options]

Fast, zero-dep codebase graph microscope (JS/TS, Python, Go, Rust).
Prints facts, not verdicts. Paths are repo-root-relative; exit 0 means ran (not "clean").

Modes:
  --diff [base]               New/resolved runtime cycles, first-time cross-module
                              edges (module = nearest package manifest below root,
                              else 2-segment dir), high fan-in hubs (>= --fan-in prod
                              dependents), plus untouched contract tags, co-changed
                              peers (>= 3 shared, >= 40% of changed file's commits),
                              and touched env/data-file boundary peers (including tests).
                              Takes a single base ref (not an A..B range). Default:
                              uncommitted changes vs HEAD; on a clean tree, merge-base
                              with default branch (falling back to HEAD~1).
  --impact <file> [file2...]  Pre-edit blast radius: direct, 2-hop, transitive count,
                              nearest-first tests, boundary-linked tests, plus declared
                              contracts (LINT.IfChange/ThenChange, @seam), non-imported
                              git co-changed peers, and env/data-file boundary peers.
  --owners <term> [term2...]  Existing files and exported symbols matching terms
                              (ORs terms, splits camel/snake/kebab; paths + exports only).
  --cycles                    All current runtime import cycles (ignores type-only imports).

Options:
  --cwd <dir>     Run inside another repo or directory (climbs to git root; default: cwd)
  --fan-in <n>    Hub dependent threshold for --diff (default: 5)
  --all           Show full lists without truncation
  --json          Output structured JSON
  -h, --help      Show this help`;

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  let mode = null, baseArg = null, json = false, showAll = false, fanIn = 5, cwd = process.cwd();
  const terms = [];
  const setMode = (next) => {
    if (mode && mode !== next) { console.error(`Conflicting mode flags: --${mode} and --${next}`); process.exit(1); }
    mode = next;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--all') showAll = true;
    else if (a === '--fan-in') { fanIn = Number(args[++i]); if (!Number.isInteger(fanIn) || fanIn < 1) { console.error('--fan-in requires a positive integer'); process.exit(1); } }
    else if (a === '--cwd') { cwd = resolve(args[++i] || ''); }
    else if (a === '--diff') { setMode('diff'); if (args[i + 1] && !args[i + 1].startsWith('-')) baseArg = args[++i]; }
    else if (a === '--cycles') { setMode('cycles'); }
    else if (a === '--owners') { setMode('owners'); while (args[i + 1] && !args[i + 1].startsWith('-')) terms.push(args[++i]); }
    else if (a === '--impact') { setMode('impact'); while (args[i + 1] && !args[i + 1].startsWith('-')) terms.push(args[++i]); }
    else { console.error(`Unknown argument: ${a}`); process.exit(1); }
  }
  if (!mode || ((mode === 'owners' || mode === 'impact') && !terms.length)) {
    console.error('Specify --diff [base], --owners <term> [term2 ...], --impact <file> [file2 ...], or --cycles');
    process.exit(1);
  }
  try {
    if (mode === 'diff') {
      const res = runDiff(cwd, baseArg, fanIn, showAll);
      console.log(json ? JSON.stringify(res, null, 2) : formatDiff(res, showAll));
    } else {
      let root = cwd;
      try { root = git(cwd, ['rev-parse', '--show-toplevel']).trim(); } catch {}
      if (mode === 'cycles') {
        const unresolved = [];
        const cycles = findCycles(buildGraph(root, scanFiles(root), { includeTypeOnly: false, forCycles: true, unresolved }));
        const prodUnresolved = unresolved.filter((u) => !isTestFile(u.file));
        console.log(json ? JSON.stringify({ cycles, unresolved: prodUnresolved }, null, 2) : formatCycles(cycles, prodUnresolved, showAll));
      } else if (mode === 'owners') {
        const allMatches = findOwners(root, terms, Infinity);
        const shown = showAll ? allMatches : allMatches.slice(0, 15);
        console.log(json ? JSON.stringify(allMatches, null, 2) : formatOwners(shown, allMatches.length));
      } else {
        const entries = findImpact(root, terms, cwd);
        console.log(json ? JSON.stringify(entries, null, 2) : formatImpact(entries, showAll));
      }
    }
  } catch (err) {
    console.error(err.stderr ? err.stderr.toString().trim() : err.message);
    process.exit(1);
  }
}

const isEntry = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) main();
