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
const git = (cwd, args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });

export function scanFiles(root) {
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
    || base === 'tests.rs';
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
    const clean = src.replace(/#[^\n]*/g, '');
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
    for (const m of clean.matchAll(/\bmod\s+(\w+)\s*;/g)) {
      const name = m[1];
      const bases = stem === 'mod' || stem === 'lib' || stem === 'main' ? [dir] : [dir, dir === '.' ? stem : `${dir}/${stem}`];
      let found = false;
      for (const b of bases) {
        const p = b === '.' ? name : `${b}/${name}`;
        if (ctx.files.has(`${p}.rs`)) { add(`${p}.rs`); found = true; break; }
        if (ctx.files.has(`${p}/mod.rs`)) { add(`${p}/mod.rs`); found = true; break; }
      }
      if (!found) recordUnresolved(`mod ${name}`);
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
    graph.set(f, src == null ? new Set() : extractImports(f, src, ctx, opts));
  }
  return graph;
}

function buildDualGraphs(root, files) {
  const ctx = makeCtx(files, root);
  const valueGraph = new Map();
  const fullGraph = new Map();
  const unresolved = [];
  for (const f of files) {
    const src = readFileSync(join(root, f), 'utf8');
    valueGraph.set(f, extractImports(f, src, ctx, { includeTypeOnly: false }));
    fullGraph.set(f, extractImports(f, src, ctx, { includeTypeOnly: true, unresolved: isTestFile(f) ? null : unresolved }));
  }
  return { valueGraph, fullGraph, unresolved };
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

export function diffGraphs(baseGraph, currGraph, changedFiles, fanInThreshold = 5, root = null, hubGraph = currGraph, renameMap = new Map()) {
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
    .map(([boundary, examples]) => ({ boundary, count: examples.length, examples: examples.slice(0, 3) }));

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
    hubs.push({ file: f, dependents: deps.length, sample: deps.slice(0, 4) });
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

function parseNameStatus(out, changed, renameMap) {
  for (const line of out.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    const code = parts[0];
    if (code.startsWith('R') && parts.length >= 3) {
      const oldP = toPosix(parts[1]), newP = toPosix(parts[2]);
      renameMap.set(oldP, newP);
      changed.add(oldP);
      changed.add(newP);
    } else if (parts[1]) {
      changed.add(toPosix(parts[1]));
    }
  }
}

export function runDiff(cwd, baseArg, fanInThreshold = 5) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  let baseRef = baseArg;
  let baseLabel = baseArg || '';
  const changed = new Set();
  const renameMap = new Map();

  if (baseRef) {
    git(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
    try {
      const mb = git(root, ['merge-base', baseRef, 'HEAD']).trim();
      baseLabel = `${baseArg} (merge-base)`;
      baseRef = mb;
    } catch {}
    parseNameStatus(git(root, ['diff', '-M', '--name-status', baseRef]), changed, renameMap);
    for (const f of git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) changed.add(toPosix(f));
  } else {
    const dirty = git(root, ['status', '--porcelain']).trim();
    if (dirty) {
      baseRef = 'HEAD';
      baseLabel = 'HEAD (uncommitted)';
      parseNameStatus(git(root, ['diff', '-M', '--name-status', 'HEAD']), changed, renameMap);
      for (const f of git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) changed.add(toPosix(f));
    } else {
      const headSha = git(root, ['rev-parse', 'HEAD']).trim();
      const defBranch = resolveDefaultBranch(root);
      let mb = null;
      if (defBranch) {
        try { mb = git(root, ['merge-base', 'HEAD', defBranch]).trim(); } catch {}
      }
      if (mb && mb !== headSha) {
        baseRef = mb;
        baseLabel = `${defBranch} (merge-base)`;
        parseNameStatus(git(root, ['diff', '-M', '--name-status', baseRef, 'HEAD']), changed, renameMap);
      } else {
        try {
          git(root, ['rev-parse', '--verify', 'HEAD~1^{commit}']);
          baseRef = 'HEAD~1';
          baseLabel = 'HEAD~1';
          parseNameStatus(git(root, ['diff', '-M', '--name-status', 'HEAD~1', 'HEAD']), changed, renameMap);
        } catch {
          return { base: null, baseLabel: 'initial commit', changedCount: 0, newCycles: [], resolvedCycles: [], newCrossModuleEdges: [], hubs: [], unresolved: [] };
        }
      }
    }
  }

  const currFiles = scanFiles(root);
  const { valueGraph: currGraph, fullGraph: currFullGraph, unresolved } = buildDualGraphs(root, currFiles);

  const baseTree = git(root, ['ls-tree', '-r', '--name-only', baseRef]).split('\n').filter(Boolean).map(toPosix);
  const baseFiles = baseTree.filter((f) => SRC_EXTS.has(extname(f)) && !f.split('/').some((p) => IGNORE.has(p) || (p.startsWith('.') && p !== '.claude-plugin')));
  const baseFileSet = new Set(baseFiles);
  const baseCtx = makeCtx(baseFiles, root);

  const changedInBase = [...changed].filter((f) => baseFileSet.has(f));
  const baseContents = readGitBatch(root, baseRef, changedInBase);
  const baseGraph = new Map();
  for (const f of baseFiles) {
    if (changed.has(f)) {
      const src = baseContents.get(f);
      baseGraph.set(f, src == null ? new Set() : extractImports(f, src, baseCtx, { includeTypeOnly: false }));
    } else {
      const edges = new Set();
      for (const t of currGraph.get(f) || []) if (baseFileSet.has(t)) edges.add(t);
      baseGraph.set(f, edges);
    }
  }

  const changedSrc = [...changed].filter((f) => SRC_EXTS.has(extname(f)));
  return {
    base: baseRef,
    baseLabel,
    changedCount: changedSrc.length,
    ...diffGraphs(baseGraph, currGraph, changedSrc, fanInThreshold, root, currFullGraph, renameMap),
    unresolved,
  };
}

export function findImpact(root, rawFiles) {
  const files = scanFiles(root);
  const fileSet = new Set(files);
  const targets = rawFiles.map((f) => {
    const abs = resolve(root, f);
    const rel = toPosix(relative(root, abs));
    if (rel.startsWith('..') || !existsSync(abs)) throw new Error(`File not found in repo: ${f}`);
    if (statSync(abs).isDirectory()) throw new Error(`Target is a directory, not a source file: ${f}`);
    if (!SRC_EXTS.has(extname(rel))) throw new Error(`Unsupported non-source file: ${f}`);
    if (!fileSet.has(rel)) throw new Error(`File is outside or ignored by the graph: ${f}`);
    return rel;
  });
  const unresolved = [];
  const graph = buildGraph(root, files, { includeTypeOnly: true, unresolved });
  const prodRev = new Map();
  const testRev = new Map();
  for (const [u, deps] of graph) {
    const uTest = isTestFile(u);
    for (const v of deps) {
      if (isTestFile(v)) continue;
      const targetMap = uTest ? testRev : prodRev;
      if (!targetMap.has(v)) targetMap.set(v, []);
      targetMap.get(v).push(u);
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
    const visited = new Set([file]);
    const q = [...direct];
    for (const d of direct) visited.add(d);
    for (let i = 0; i < q.length; i++) {
      for (const nxt of prodRev.get(q[i]) || []) {
        if (!visited.has(nxt)) { visited.add(nxt); q.push(nxt); }
      }
    }
    const directTests = [...new Set(testRev.get(file) || [])].sort();
    const directTestSet = new Set(directTests);
    const transTestSet = new Set();
    for (const dep of visited) {
      if (dep === file) continue;
      for (const t of testRev.get(dep) || []) {
        if (!directTestSet.has(t)) transTestSet.add(t);
      }
    }
    const tests = [...directTests, ...[...transTestSet].sort()];
    return { file, direct, twoHop, transitiveCount: visited.size - 1, tests };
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

function formatUnresolvedNote(unresolved) {
  if (!unresolved || !unresolved.length) return null;
  const sample = unresolved.slice(0, 3).map((u) => `${u.file}: ${u.spec}`).join(', ');
  const more = unresolved.length > 3 ? `, +${unresolved.length - 3} more` : '';
  return `note: ${unresolved.length} unresolved local/alias imports (${sample}${more})`;
}

function formatDiff(res, showAll = false) {
  const { base, baseLabel, changedCount = 0, newCycles, resolvedCycles = [], newCrossModuleEdges, hubs, unresolved = [] } = res;
  const label = baseLabel || base || 'base';
  const header = `diff vs ${label} (${changedCount} changed)`;
  const note = formatUnresolvedNote(unresolved);
  if (!newCycles.length && !resolvedCycles.length && !newCrossModuleEdges.length && !hubs.length) {
    return note ? `${header}: clean\n${note}` : `${header}: clean`;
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
  if (note) lines.push(note);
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
  const note = formatUnresolvedNote(unresolved);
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
  const note = formatUnresolvedNote(entries.unresolved);
  const lines = [];
  let truncated = false;
  for (const e of entries) {
    const tests = e.tests || [];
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
                              else 2-segment dir), and high fan-in hubs (>= --fan-in
                              prod dependents) touched by the diff.
                              Default: uncommitted changes vs HEAD; on a clean tree,
                              merge-base with default branch (falling back to HEAD~1).
  --impact <file> [file2...]  Pre-edit blast radius: direct, 2-hop (dependents of
                              direct dependents), transitive prod dependents, plus
                              direct and transitive test dependents.
  --owners <term> [term2...]  Existing files and exported symbols matching terms
                              (ORs terms, splits camelCase; one distinctive word works best).
  --cycles                    All current runtime import cycles (ignores type-only imports).

Options:
  --cwd <dir>     Run against another directory or repo (default: current dir)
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
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--all') showAll = true;
    else if (a === '--fan-in') { fanIn = Number(args[++i]); if (!Number.isInteger(fanIn) || fanIn < 1) { console.error('--fan-in requires a positive integer'); process.exit(1); } }
    else if (a === '--cwd') { cwd = resolve(args[++i] || ''); }
    else if (a === '--diff') { mode = 'diff'; if (args[i + 1] && !args[i + 1].startsWith('-')) baseArg = args[++i]; }
    else if (a === '--cycles') { mode = 'cycles'; }
    else if (a === '--owners') { mode = 'owners'; while (args[i + 1] && !args[i + 1].startsWith('-')) terms.push(args[++i]); }
    else if (a === '--impact') { mode = 'impact'; while (args[i + 1] && !args[i + 1].startsWith('-')) terms.push(args[++i]); }
    else { console.error(`Unknown argument: ${a}`); process.exit(1); }
  }
  if (!mode || ((mode === 'owners' || mode === 'impact') && !terms.length)) {
    console.error('Specify --diff [base], --owners <term> [term2 ...], --impact <file> [file2 ...], or --cycles');
    process.exit(1);
  }
  try {
    if (mode === 'diff') {
      const res = runDiff(cwd, baseArg, fanIn);
      console.log(json ? JSON.stringify(res, null, 2) : formatDiff(res, showAll));
    } else {
      let root = cwd;
      try { root = git(cwd, ['rev-parse', '--show-toplevel']).trim(); } catch {}
      if (mode === 'cycles') {
        const unresolved = [];
        const cycles = findCycles(buildGraph(root, scanFiles(root), { includeTypeOnly: false, unresolved }));
        const prodUnresolved = unresolved.filter((u) => !isTestFile(u.file));
        console.log(json ? JSON.stringify({ cycles, unresolved: prodUnresolved }, null, 2) : formatCycles(cycles, prodUnresolved, showAll));
      } else if (mode === 'owners') {
        const allMatches = findOwners(root, terms, Infinity);
        const shown = showAll ? allMatches : allMatches.slice(0, 15);
        console.log(json ? JSON.stringify(shown, null, 2) : formatOwners(shown, allMatches.length));
      } else {
        const entries = findImpact(root, terms);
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
