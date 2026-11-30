import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGraph, diffGraphs, findOwners, runDiff } from './graph.mjs';

const GRAPH_BIN = join(dirname(fileURLToPath(import.meta.url)), 'graph.mjs');

function makeTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'construct-graph-'));
  writeFiles(dir, files);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

describe('graph.mjs --diff', () => {
  it('detects new import cycles without re-reporting pre-existing ones', () => {
    const dir = makeTempRepo({
      'src/old/x.ts': "import { y } from './y.js';\nexport const x = y;\n",
      'src/old/y.ts': "import { x } from './x.js';\nexport const y = x;\n",
      'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/b.ts': "import { c } from './c';\nexport const b = c;\n",
      'src/c.ts': 'export const c = 1;\n',
    });
    try {
      // Introduce cycle a -> b -> c -> a
      writeFiles(dir, { 'src/c.ts': "import { a } from './a';\nexport const c = a;\n" });
      const res = runDiff(dir, null, 5);
      assert.equal(res.newCycles.length, 1);
      assert.deepEqual(res.newCycles[0], ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/a.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects new cross-module edges only when a boundary is crossed for the first time', () => {
    const dir = makeTempRepo({
      'src/ui/button.ts': "import { core } from '../core/state';\nexport const btn = core;\n",
      'src/ui/panel.ts': 'export const panel = 1;\n',
      'src/core/state.ts': 'export const core = 1;\n',
      'src/billing/charge.ts': 'export const charge = 1;\n',
    });
    try {
      // ui -> core already exists (should NOT be reported); ui -> billing is new (SHOULD be reported)
      writeFiles(dir, {
        'src/ui/panel.ts': "import { core } from '../core/state';\nimport { charge } from '../billing/charge';\nexport const panel = [core, charge];\n",
      });
      const res = runDiff(dir, null, 5);
      assert.equal(res.newCrossModuleEdges.length, 1);
      assert.equal(res.newCrossModuleEdges[0].boundary, 'src/ui -> src/billing');
      assert.deepEqual(res.newCrossModuleEdges[0].examples, ['src/ui/panel.ts -> src/billing/charge.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports high fan-in hubs touched by the diff', () => {
    const dir = makeTempRepo({
      'src/hub.ts': 'export const hub = 1;\n',
      'src/leaf.ts': 'export const leaf = 1;\n',
      'src/c1.ts': "import { hub } from './hub';\nexport const c1 = hub;\n",
      'src/c2.ts': "import { hub } from './hub';\nexport const c2 = hub;\n",
      'src/c3.ts': "import { hub } from './hub';\nexport const c3 = hub;\n",
      'src/c4.ts': "import { hub } from './hub';\nexport const c4 = hub;\n",
      'src/c5.ts': "import { hub } from './hub';\nexport const c5 = hub;\n",
    });
    try {
      writeFiles(dir, {
        'src/hub.ts': 'export const hub = 2;\n',
        'src/leaf.ts': 'export const leaf = 2;\n',
      });
      const res = runDiff(dir, null, 5);
      assert.equal(res.hubs.length, 1);
      assert.equal(res.hubs[0].file, 'src/hub.ts');
      assert.equal(res.hubs[0].dependents, 5);
      assert.equal(res.hubs[0].sample.length, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to HEAD~1..HEAD when working tree is clean and prints clean when nothing noteworthy', () => {
    const dir = makeTempRepo({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      writeFiles(dir, { 'src/a.ts': 'export const a = 2;\n' });
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'second'], { cwd: dir });
      const out = execFileSync(process.execPath, [GRAPH_BIN, '--diff'], { cwd: dir, encoding: 'utf8' }).trim();
      assert.equal(out, 'clean');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits non-zero on invalid CLI usage', () => {
    assert.throws(() => execFileSync(process.execPath, [GRAPH_BIN, '--bogus'], { stdio: 'pipe' }));
    assert.throws(() => execFileSync(process.execPath, [GRAPH_BIN, '--owners'], { stdio: 'pipe' }));
  });
});

describe('graph.mjs --owners', () => {
  it('ranks and groups matching files and exported symbols across languages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-owners-'));
    try {
      writeFiles(dir, {
        'src/auth/token.ts': 'export function refreshToken() {}\nexport const TOKEN_TTL = 60;\n',
        'src/misc/notes.ts': 'export function formatNote() {}\n',
        'pkg/session.py': 'def validate_token():\n    pass\n',
        'internal/auth/store.go': 'package auth\nfunc LoadToken() {}\n',
        'crates/core/src/token.rs': 'pub struct TokenCache {}\npub fn issue_token() {}\n',
      });
      const matches = findOwners(dir, ['token']);
      assert.equal(matches.length, 4);
      assert.ok(matches.slice(0, 2).some((m) => m.file === 'src/auth/token.ts' && m.exports.includes('refreshToken')));
      assert.ok(matches.some((m) => m.file === 'pkg/session.py' && m.exports.includes('validate_token')));
      assert.ok(matches.some((m) => m.file === 'internal/auth/store.go' && m.exports.includes('LoadToken')));
      assert.ok(matches.some((m) => m.file === 'crates/core/src/token.rs' && m.exports.includes('TokenCache')));

      const multi = findOwners(dir, ['auth', 'token']);
      assert.equal(multi[0].file, 'src/auth/token.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('multi-language import parsing', () => {
  it('resolves JS/TS relative, index, TS .js->.ts, and ignores comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-js-'));
    try {
      const files = {
        'src/a.ts': "// import { ghost } from './ghost';\nimport { b } from './b.js';\nimport { idx } from './sub';\n",
        'src/b.ts': 'export const b = 1;\n',
        'src/sub/index.ts': 'export const idx = 2;\n',
        'src/ghost.ts': 'export const ghost = 3;\n',
      };
      writeFiles(dir, files);
      const g = buildGraph(dir, Object.keys(files));
      assert.deepEqual([...g.get('src/a.ts')].sort(), ['src/b.ts', 'src/sub/index.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves Python relative and package imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-py-'));
    try {
      const files = {
        'app/__init__.py': '',
        'app/main.py': 'from . import (\n  helper,\n)\nimport app.db\n',
        'app/helper.py': 'from ..app import db\n',
        'app/db.py': 'def connect(): pass\n',
      };
      writeFiles(dir, files);
      const g = buildGraph(dir, Object.keys(files));
      assert.deepEqual([...g.get('app/main.py')].sort(), ['app/db.py', 'app/helper.py']);
      assert.deepEqual([...g.get('app/helper.py')].sort(), ['app/db.py']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves Go local package imports via go.mod', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-go-'));
    try {
      const files = {
        'go.mod': 'module example.com/demo\n\ngo 1.22\n',
        'cmd/app/main.go': 'package main\nimport (\n  "fmt"\n  "example.com/demo/pkg/store"\n)\nfunc main() {}\n',
        'pkg/store/store.go': 'package store\nfunc Open() {}\n',
      };
      writeFiles(dir, files);
      const srcFiles = ['cmd/app/main.go', 'pkg/store/store.go'];
      const g = buildGraph(dir, srcFiles);
      assert.deepEqual([...g.get('cmd/app/main.go')], ['pkg/store/store.go']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves Rust mod and use crate::/super:: imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-rs-'));
    try {
      const files = {
        'src/lib.rs': 'mod auth;\nmod net;\n',
        'src/auth.rs': 'use crate::net::client::send;\n',
        'src/net/mod.rs': 'pub mod client;\n',
        'src/net/client.rs': 'use super::super::auth;\n',
      };
      writeFiles(dir, files);
      const g = buildGraph(dir, Object.keys(files));
      assert.deepEqual([...g.get('src/lib.rs')].sort(), ['src/auth.rs', 'src/net/mod.rs']);
      assert.deepEqual([...g.get('src/auth.rs')], ['src/net/client.rs']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
