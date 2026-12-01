import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGraph, diffGraphs, extractBoundaryTokens, extractContracts, findCycles, findImpact, findOwners, isTestFile, moduleOf, runDiff } from './graph.mjs';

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
      assert.equal(res.resolvedCycles.length, 0);

      // Now break the pre-existing x <-> y cycle and verify resolvedCycles + --cycles
      writeFiles(dir, { 'src/old/y.ts': 'export const y = 1;\n' });
      const res2 = runDiff(dir, null, 5);
      assert.equal(res2.resolvedCycles.length, 1);
      assert.deepEqual(res2.resolvedCycles[0], ['src/old/x.ts', 'src/old/y.ts', 'src/old/x.ts']);

      const cycOut = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles'], { encoding: 'utf8' }).trim();
      assert.ok(cycOut.includes('cycles: 1 total (shortest 3, longest 3 hops)'));
      assert.ok(cycOut.includes('src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts'));

      // Break remaining cycle too -> --cycles prints clean
      writeFiles(dir, { 'src/c.ts': 'export const c = 1;\n' });
      const cleanCyc = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles'], { encoding: 'utf8' }).trim();
      assert.equal(cleanCyc, 'clean');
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
      assert.equal(out, 'diff vs HEAD~1 (1 changed): clean');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes test files from hub counts, hub targets, and cross-module edges', () => {
    const dir = makeTempRepo({
      'src/core/hub.ts': 'export const hub = 1;\n',
      'src/core/__tests__/helper.ts': 'export const h = 1;\n',
      'src/ui/a.test.ts': "import { hub } from '../core/hub';\nexport const a = hub;\n",
      'src/ui/b.test.ts': "import { hub } from '../core/hub';\nexport const b = hub;\n",
      'src/ui/c.test.ts': "import { hub } from '../core/hub';\nexport const c = hub;\n",
      'src/ui/d.test.ts': "import { hub } from '../core/hub';\nexport const d = hub;\n",
      'src/ui/e.test.ts': "import { hub } from '../core/hub';\nexport const e = hub;\n",
      'src/ui/view.ts': 'export const view = 1;\n',
    });
    try {
      // Touch hub (5 test dependents, 0 prod) and add a test-only cross-module edge + prod cross-module edge
      writeFiles(dir, {
        'src/core/hub.ts': 'export const hub = 2;\n',
        'src/ui/view.ts': "import { hub } from '../core/hub';\nexport const view = hub;\n",
      });
      const res = runDiff(dir, null, 5);
      assert.equal(res.hubs.length, 0);
      // Test edges in base must NOT mask the first real prod ui -> core boundary crossing
      assert.equal(res.newCrossModuleEdges.length, 1);
      assert.equal(res.newCrossModuleEdges[0].boundary, 'src/ui -> src/core');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips erased import type / export type for cycles but includes them for hub fan-in and --impact', () => {
    const dir = makeTempRepo({
      'src/types.ts': 'export type Contract = { id: string };\n',
      'src/a.ts': "import { b } from './b';\nimport type { Contract } from './types';\nexport type A = Contract;\nexport const a = b;\n",
      'src/b.ts': "import type { Contract } from './types';\nexport const b = 1;\n",
      'src/c.ts': "import type { Contract } from './types';\nexport const c = 1;\n",
      'src/d.ts': "import type { Contract } from './types';\nexport const d = 1;\n",
      'src/e.ts': "import type { Contract } from './types';\nexport const e = 1;\n",
    });
    try {
      writeFiles(dir, {
        'src/b.ts': "import type { A } from './a';\nimport { type A as A2 } from './a';\nimport type { Contract } from './types';\nconst s = `import { a } from './a'`;\nexport const b: A | A2 | Contract = s;\n",
        'src/types.ts': 'export type Contract = { id: string; v: number };\n',
      });
      const res = runDiff(dir, null, 5);
      assert.equal(res.newCycles.length, 0);
      assert.equal(res.hubs.length, 1);
      assert.equal(res.hubs[0].file, 'src/types.ts');
      assert.equal(res.hubs[0].dependents, 5);

      const [impact] = findImpact(dir, ['src/types.ts']);
      assert.equal(impact.direct.length, 5);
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

  it('tokenizes identifiers, excludes tests, avoids mid-word noise, and weights basenames over ancestor dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-owners-tok-'));
    try {
      writeFiles(dir, {
        'scripts/check-version.mjs': 'export function run() {}\n',
        'src/channel/tools.ts': 'export function slimAck() {}\n',
        'src/ui/fallback.ts': 'export const PANE_FALLBACK = 1;\nexport class ProgressTracker {}\n',
        'src/forge/random.ts': 'export const x = 1;\n',
        'src/other/forge.ts': 'export const y = 1;\n',
        'src/channel/__tests__/tools.test.ts': 'export function slimAckTest() {}\n',
      });
      assert.equal(findOwners(dir, ['check_version'])[0].file, 'scripts/check-version.mjs');
      assert.equal(findOwners(dir, ['checkVersion'])[0].file, 'scripts/check-version.mjs');

      const ackMatches = findOwners(dir, ['ack']);
      assert.deepEqual(ackMatches.map((m) => m.file), ['src/channel/tools.ts']);

      const forgeMatches = findOwners(dir, ['forge']);
      assert.equal(forgeMatches[0].file, 'src/other/forge.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('excludes .d.ts and tests.rs, prints +N more when truncated, and prints no matches on 0 hits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-owners-polish-'));
    try {
      const files = {
        'src/types/widget.d.ts': 'export interface Widget {}\n',
        'crates/app/src/tests.rs': 'pub fn widget_test() {}\n',
      };
      for (let i = 1; i <= 17; i++) files[`src/w${String(i).padStart(2, '0')}.ts`] = `export function widget${i}() {}\n`;
      writeFiles(dir, files);

      const matches = findOwners(dir, ['widget'], Infinity);
      assert.equal(matches.length, 17);
      assert.ok(!matches.some((m) => m.file.endsWith('.d.ts') || m.file.endsWith('tests.rs')));

      const cliOut = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--owners', 'widget'], { encoding: 'utf8' }).trim();
      assert.ok(cliOut.includes('... +2 more (pass --all for full list)'));

      const noneOut = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--owners', 'quantumZork'], { encoding: 'utf8' }).trim();
      assert.equal(noneOut, 'no matches');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops short stop-tokens from multi-token queries like isTerminal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-owners-stop-'));
    try {
      writeFiles(dir, {
        'src/format.ts': 'export function isTerminal() {}\n',
        'src/version.ts': 'export function isNewer() {}\n',
        'src/model.ts': 'export function isClaudeModel() {}\n',
        'src/time.ts': 'export function nowIso() {}\n',
      });
      const matches = findOwners(dir, ['isTerminal']);
      assert.deepEqual(matches.map((m) => m.file), ['src/format.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('multi-language import parsing', () => {
  it('resolves JS/TS relative, index, trailing-slash, TS .js->.ts, and ignores comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-js-'));
    try {
      const files = {
        'src/a.ts': "// import { ghost } from './ghost';\nimport { b } from './b.js';\nimport { idx } from './sub/';\n",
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

  it('resolves Python relative and absolute from-pkg-import-sub imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-py-'));
    try {
      const files = {
        'app/__init__.py': '',
        'app/main.py': 'from . import (\n  helper,\n)\nfrom app import db\n',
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

  it('resolves Go local package imports via go.mod to all non-test files in the package', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-go-'));
    try {
      const files = {
        'go.mod': 'module example.com/demo\n\ngo 1.22\n',
        'cmd/app/main.go': 'package main\nimport (\n  "fmt"\n  "example.com/demo/pkg/store"\n)\nfunc main() {}\n',
        'pkg/store/a.go': 'package store\nfunc Open() {}\n',
        'pkg/store/b.go': 'package store\nfunc Close() {}\n',
        'pkg/store/store_test.go': 'package store\nfunc TestOpen() {}\n',
      };
      writeFiles(dir, files);
      const srcFiles = ['cmd/app/main.go', 'pkg/store/a.go', 'pkg/store/b.go', 'pkg/store/store_test.go'];
      const g = buildGraph(dir, srcFiles);
      assert.deepEqual([...g.get('cmd/app/main.go')].sort(), ['pkg/store/a.go', 'pkg/store/b.go']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves Rust mod, use crate::{...}, super::, and Cargo workspace crate imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-rs-'));
    try {
      const files = {
        'crates/core-lib/Cargo.toml': '[package]\nname = "core-lib"\nversion = "0.1.0"\n',
        'crates/core-lib/src/lib.rs': 'pub mod auth;\npub mod net;\n',
        'crates/core-lib/src/auth.rs': 'use crate::{net::client::send};\n',
        'crates/core-lib/src/net/mod.rs': 'pub mod client;\n',
        'crates/core-lib/src/net/client.rs': 'use super::super::auth;\n',
        'crates/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
        'crates/app/src/main.rs': 'use core_lib::{auth, net::client};\n',
      };
      writeFiles(dir, files);
      const rsFiles = Object.keys(files).filter((f) => f.endsWith('.rs'));
      const g = buildGraph(dir, rsFiles);
      assert.deepEqual([...g.get('crates/core-lib/src/lib.rs')].sort(), ['crates/core-lib/src/auth.rs', 'crates/core-lib/src/net/mod.rs']);
      assert.deepEqual([...g.get('crates/core-lib/src/auth.rs')], ['crates/core-lib/src/net/client.rs']);
      assert.deepEqual([...g.get('crates/core-lib/src/net/client.rs')], ['crates/core-lib/src/auth.rs']);
      assert.deepEqual([...g.get('crates/app/src/main.rs')].sort(), [
        'crates/core-lib/src/auth.rs',
        'crates/core-lib/src/lib.rs',
        'crates/core-lib/src/net/client.rs',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('graph.mjs --impact and package-root grouping', () => {
  it('computes direct, 2-hop, and transitive non-test dependents and returns clean for leaves', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-impact-'));
    try {
      writeFiles(dir, {
        'src/core.ts': 'export const core = 1;\n',
        'src/mid.ts': "import { core } from './core';\nexport const mid = core;\n",
        'src/top.ts': "import { mid } from './mid';\nexport const top = mid;\n",
        'src/app.ts': "import { top } from './top';\nexport const app = top;\n",
        'src/core.test.ts': "import { core } from './core';\nexport const t = core;\n",
      });
      const [res] = findImpact(dir, ['src/core.ts']);
      assert.deepEqual(res.direct, ['src/mid.ts']);
      assert.deepEqual(res.twoHop, ['src/top.ts']);
      assert.equal(res.transitiveCount, 3);

      const leafOut = execFileSync(process.execPath, [GRAPH_BIN, '--impact', 'src/app.ts'], { cwd: dir, encoding: 'utf8' }).trim();
      assert.ok(leafOut.includes('src/app.ts (0 direct, 0 2-hop, 0 transitive)'));
      assert.ok(leafOut.includes('tests (0): none'));

      // >8 direct callers shown without truncation by default (up to 20); --all shows >20
      const many = { 'src/hub.ts': 'export const h = 1;\n' };
      for (let i = 1; i <= 22; i++) many[`src/c${String(i).padStart(2, '0')}.ts`] = "import { h } from './hub';\nexport const c = h;\n";
      writeFiles(dir, many);
      const defaultOut = execFileSync(process.execPath, [GRAPH_BIN, '--impact', 'src/hub.ts'], { cwd: dir, encoding: 'utf8' }).trim();
      assert.ok(defaultOut.includes('src/c10.ts'));
      assert.ok(defaultOut.includes('+2 more'));
      const allOut = execFileSync(process.execPath, [GRAPH_BIN, '--impact', 'src/hub.ts', '--all'], { cwd: dir, encoding: 'utf8' }).trim();
      assert.ok(allOut.includes('src/c22.ts'));
      assert.ok(!allOut.includes('more'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('groups deep monorepo subtrees by nearest package manifest below repo root', () => {
    const dir = makeTempRepo({
      'package.json': '{"name":"root"}\n',
      'the-codes/surfaces/channel/package.json': '{"name":"channel"}\n',
      'the-codes/surfaces/mod/package.json': '{"name":"mod"}\n',
      'the-codes/surfaces/channel/src/a.ts': 'export const a = 1;\n',
      'the-codes/surfaces/mod/hooks/b.ts': 'export const b = 1;\n',
      'src/plain/deep/file.ts': 'export const f = 1;\n',
    });
    try {
      assert.equal(moduleOf('the-codes/surfaces/channel/src/a.ts', dir), 'the-codes/surfaces/channel');
      assert.equal(moduleOf('the-codes/surfaces/mod/hooks/b.ts', dir), 'the-codes/surfaces/mod');
      assert.equal(moduleOf('src/plain/deep/file.ts', dir), 'src/plain');

      writeFiles(dir, {
        'the-codes/surfaces/channel/src/a.ts': "import { b } from '../../mod/hooks/b';\nexport const a = b;\n",
      });
      const res = runDiff(dir, null, 5);
      assert.equal(res.newCrossModuleEdges.length, 1);
      assert.equal(res.newCrossModuleEdges[0].boundary, 'the-codes/surfaces/channel -> the-codes/surfaces/mod');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('errors on --impact for directories, non-source files, and ignored paths, and shows tests separately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-impact-err-'));
    try {
      writeFiles(dir, {
        'package.json': '{"name":"demo"}\n',
        'src/core.ts': 'export const core = 1;\n',
        'src/core.test.ts': "import { core } from './core';\nexport const t = core;\n",
        'build/gen.ts': 'export const g = 1;\n',
      });
      const out = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--impact', 'src/core.ts'], { encoding: 'utf8' }).trim();
      assert.ok(out.includes('tests (1): src/core.test.ts'));
      assert.throws(() => execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--impact', 'src'], { stdio: 'pipe' }));
      assert.throws(() => execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--impact', 'package.json'], { stdio: 'pipe' }));
      assert.throws(() => execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--impact', 'build/gen.ts'], { stdio: 'pipe' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes transitive tests via re-exports in --impact, nearest first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-impact-trans-tests-'));
    try {
      writeFiles(dir, {
        'src/leaf.ts': 'export const leaf = 1;\n',
        'src/barrel.ts': "export { leaf } from './leaf';\n",
        'src/app.ts': "import { leaf } from './barrel';\nexport const app = leaf;\n",
        'src/direct.test.ts': "import { leaf } from './leaf';\nexport const d = leaf;\n",
        'src/consumer.test.ts': "import { leaf } from './barrel';\nexport const c = leaf;\n",
        'src/a-far.test.ts': "import { app } from './app';\nexport const f = app;\n",
      });
      const [imp] = findImpact(dir, ['src/leaf.ts']);
      assert.deepEqual(imp.tests, ['src/direct.test.ts', 'src/consumer.test.ts', 'src/a-far.test.ts']);
      const out = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--impact', 'src/leaf.ts'], { encoding: 'utf8' }).trim();
      assert.ok(out.includes('tests (3): src/direct.test.ts, src/consumer.test.ts, src/a-far.test.ts'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('review hardening: aliases, unresolved notes, merge-base, renames, sanitizer, iterative Tarjan', () => {
  it('resolves tsconfig paths aliases and reports remaining unresolved local/alias imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-alias-'));
    try {
      writeFiles(dir, {
        'tsconfig.json': '{\n  // comment\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } }\n}\n',
        'src/lib/util.ts': 'export const u = 1;\n',
        'src/app.ts': "import { u } from '@/lib/util';\nimport { nope } from '@/lib/missing';\nexport const a = [u, nope];\n",
      });
      const [impact] = findImpact(dir, ['src/lib/util.ts']);
      assert.deepEqual(impact.direct, ['src/app.ts']);
      const out = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles'], { encoding: 'utf8' }).trim();
      assert.ok(out.includes('note: 1 unresolved local/alias imports'));
      assert.ok(out.includes('@/lib/missing'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles semicolon-free files, regex literals with /*, and string/template imports without false edges', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-sanitize-'));
    try {
      const files = {
        'src/a.ts': [
          'export type Foo = number',
          'const re = /\\/\\*/g',
          'const s1 = "import { fake } from \'./fake\'"',
          'const s2 = `import { fake } from "./fake"`',
          "import { b } from './b'",
          'export const a = [re, s1, s2, b]',
        ].join('\n') + '\n',
        'src/b.ts': 'export const b = 1\n',
        'src/fake.ts': 'export const fake = 2\n',
      };
      writeFiles(dir, files);
      const g = buildGraph(dir, Object.keys(files));
      assert.deepEqual([...g.get('src/a.ts')], ['src/b.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses merge-base on feature branches and suppresses false cycles when renaming files in pre-existing cycles', () => {
    const dir = makeTempRepo({
      'src/old1.ts': "import { o2 } from './old2';\nexport const o1 = o2;\n",
      'src/old2.ts': "import { o1 } from './old1';\nexport const o2 = o1;\n",
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    try {
      execFileSync('git', ['branch', '-M', 'main'], { cwd: dir });
      execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: dir });

      // Commit 1 on feat: introduce a <-> b cycle
      writeFiles(dir, {
        'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
        'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
      });
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'add cycle'], { cwd: dir });

      // Commit 2 on feat: rename old1.ts -> old1_renamed.ts (pre-existing cycle) + trivial touch
      execFileSync('git', ['mv', 'src/old1.ts', 'src/old1_renamed.ts'], { cwd: dir });
      writeFiles(dir, { 'src/old2.ts': "import { o1 } from './old1_renamed';\nexport const o2 = o1;\n" });
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'rename in pre-existing cycle'], { cwd: dir });

      // On clean feature branch, default --diff compares merge-base(HEAD, main)..HEAD:
      // must catch Commit 1's a <-> b cycle AND NOT report renamed old1_renamed <-> old2 as new or resolved!
      const res = runDiff(dir, null, 5);
      assert.equal(res.newCycles.length, 1);
      assert.deepEqual(res.newCycles[0], ['src/a.ts', 'src/b.ts', 'src/a.ts']);
      assert.equal(res.resolvedCycles.length, 0);

      // Advance main with an unrelated cycle; --diff main must use merge-base so feat doesn't "resolve" main's cycle
      execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir });
      writeFiles(dir, {
        'src/m1.ts': "import { m2 } from './m2';\nexport const m1 = m2;\n",
        'src/m2.ts': "import { m1 } from './m1';\nexport const m2 = m1;\n",
      });
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'unrelated main cycle'], { cwd: dir });
      execFileSync('git', ['checkout', '-q', 'feat'], { cwd: dir });

      const vsMain = runDiff(dir, 'main', 5);
      assert.equal(vsMain.resolvedCycles.length, 0);
      assert.equal(vsMain.newCycles.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs iterative Tarjan SCC on a 6,000-node import chain without stack overflow', () => {
    const N = 6000;
    const g = new Map();
    for (let i = 0; i < N; i++) {
      g.set(`f${i}.ts`, new Set(i + 1 < N ? [`f${i + 1}.ts`] : []));
    }
    assert.deepEqual(findCycles(g), []);
    // Close a 2-node cycle at the very tail of the 6,000-node chain
    g.get(`f${N - 1}.ts`).add(`f${N - 2}.ts`);
    const cycles = findCycles(g);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], [`f${N - 2}.ts`, `f${N - 1}.ts`, `f${N - 2}.ts`]);
  });

  it('resolves JS/TS workspace packages (@acme/util and subpaths) and counts unresolved subpaths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-ws-'));
    try {
      writeFiles(dir, {
        'package.json': '{"name":"mono","private":true}\n',
        'packages/util/package.json': '{"name":"@acme/util","main":"./dist/index.js","exports":{".":"./src/index.ts","./fmt":"./src/fmt.ts"}}\n',
        'packages/util/src/index.ts': 'export const util = 1;\n',
        'packages/util/src/fmt.ts': 'export const fmt = 2;\n',
        'apps/web/src/app.ts': "import { util } from '@acme/util';\nimport { fmt } from '@acme/util/fmt';\nimport { nope } from '@acme/util/missing';\nexport const x = [util, fmt, nope];\n",
      });
      const [imp1] = findImpact(dir, ['packages/util/src/index.ts']);
      assert.deepEqual(imp1.direct, ['apps/web/src/app.ts']);
      const [imp2] = findImpact(dir, ['packages/util/src/fmt.ts']);
      assert.deepEqual(imp2.direct, ['apps/web/src/app.ts']);
      const out = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles'], { encoding: 'utf8' }).trim();
      assert.ok(out.includes('note: 1 unresolved local/alias imports'));
      assert.ok(out.includes('@acme/util/missing'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints helpful --help documenting all modes, --diff defaults, and flags', () => {
    const out = execFileSync(process.execPath, [GRAPH_BIN, '--help'], { encoding: 'utf8' });
    assert.ok(out.includes('--diff'));
    assert.ok(out.includes('--impact'));
    assert.ok(out.includes('--owners'));
    assert.ok(out.includes('--cycles'));
    assert.ok(out.includes('--cwd'));
    assert.ok(out.includes('--all'));
    assert.ok(out.includes('merge-base'));
  });

  it('caps --cycles at 20 shortest with summary header, collapses >10-hop chains, and expands with --all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'construct-cyc-cap-'));
    try {
      const files = {};
      // 22 distinct 2-node cycles
      for (let i = 1; i <= 22; i++) {
        const k = String(i).padStart(2, '0');
        files[`src/p${k}a.ts`] = `import { b } from './p${k}b';\nexport const a = b;\n`;
        files[`src/p${k}b.ts`] = `import { a } from './p${k}a';\nexport const b = a;\n`;
      }
      // Plus one 12-hop cycle
      for (let i = 0; i < 12; i++) {
        const nxt = (i + 1) % 12;
        files[`src/long${i}.ts`] = `import { v } from './long${nxt}';\nexport const v = ${i};\n`;
      }
      writeFiles(dir, files);

      const bounded = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles'], { encoding: 'utf8' }).trim();
      assert.ok(bounded.startsWith('cycles: 23 total (shortest 2, longest 12 hops)'));
      assert.ok(bounded.includes('... +3 more (pass --all for full list)'));

      const full = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles', '--all'], { encoding: 'utf8' }).trim();
      assert.ok(!full.includes('pass --all'));
      assert.ok(full.includes('src/long11.ts'));

      // Verify >10-hop collapsing when it's in the top 20
      const dir2 = mkdtempSync(join(tmpdir(), 'construct-long-cyc-'));
      try {
        const longFiles = {};
        for (let i = 0; i < 12; i++) {
          const nxt = (i + 1) % 12;
          longFiles[`src/l${i}.ts`] = `import { v } from './l${nxt}';\nexport const v = ${i};\n`;
        }
        writeFiles(dir2, longFiles);
        const collapsed = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir2, '--cycles'], { encoding: 'utf8' }).trim();
        assert.ok(collapsed.includes('... (6 more)'));
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('non-import seams: contracts, git co-change, and env/data-file boundaries', () => {
  it('detects LINT.IfChange/ThenChange block overlap, non-source targets, and bidirectional --impact', () => {
    const dir = makeTempRepo({
      'src/engine.ts': [
        '// LINT.IfChange(wire)',
        'export const SCHEMA_V = 1;',
        'export const FIELD = "status";',
        '// LINT.ThenChange(',
        '//   docs/wire.md,',
        '//   ./ui.ts:wire',
        '// )',
        'export const unrelated = 1;',
      ].join('\n') + '\n',
      'src/ui.ts': 'export const ui = 1;\n',
      'docs/wire.md': '# Wire v1\n',
    });
    try {
      // Bidirectional in --impact: querying src/ui.ts shows src/engine.ts
      const [uiImpact] = findImpact(dir, ['src/ui.ts']);
      assert.deepEqual(uiImpact.contracts, [{ file: 'src/engine.ts', via: 'LINT.ThenChange' }]);

      // Editing outside the IfChange block must NOT trigger untouchedContracts
      writeFiles(dir, {
        'src/engine.ts': [
          '// LINT.IfChange(wire)',
          'export const SCHEMA_V = 1;',
          'export const FIELD = "status";',
          '// LINT.ThenChange(',
          '//   docs/wire.md,',
          '//   ./ui.ts:wire',
          '// )',
          'export const unrelated = 2;',
        ].join('\n') + '\n',
      });
      const outside = runDiff(dir, null, 5);
      assert.equal(outside.untouchedContracts.length, 0);

      // Editing inside the IfChange block flags both untouched targets
      writeFiles(dir, {
        'src/engine.ts': [
          '// LINT.IfChange(wire)',
          'export const SCHEMA_V = 2;',
          'export const FIELD = "status";',
          '// LINT.ThenChange(',
          '//   docs/wire.md,',
          '//   ./ui.ts:wire',
          '// )',
          'export const unrelated = 2;',
        ].join('\n') + '\n',
      });
      const inside = runDiff(dir, null, 5);
      assert.deepEqual(inside.untouchedContracts, [
        { file: 'src/engine.ts', target: 'docs/wire.md', via: 'LINT.ThenChange' },
        { file: 'src/engine.ts', target: 'src/ui.ts', via: 'LINT.ThenChange' },
      ]);

      // Updating docs/wire.md clears only that target
      writeFiles(dir, { 'docs/wire.md': '# Wire v2\n' });
      const partial = runDiff(dir, null, 5);
      assert.deepEqual(partial.untouchedContracts, [
        { file: 'src/engine.ts', target: 'src/ui.ts', via: 'LINT.ThenChange' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('links symmetric @seam tags across languages and ignores @seam inside string literals', () => {
    const dir = makeTempRepo({
      'engine/worker.rs': '// @seam job-format\npub const V: u32 = 1;\n',
      'ui/view.ts': '// @seam job-format\nexport const v = 1;\n',
      'src/noise.ts': 'export const doc = "// @seam job-format";\n',
    });
    try {
      assert.deepEqual(extractContracts('src/noise.ts', 'export const doc = "// @seam job-format";\n').seams, []);
      const [imp] = findImpact(dir, ['engine/worker.rs']);
      assert.deepEqual(imp.contracts, [{ file: 'ui/view.ts', via: '@seam job-format' }]);

      writeFiles(dir, { 'engine/worker.rs': '// @seam job-format\npub const V: u32 = 2;\n' });
      const res = runDiff(dir, null, 5);
      assert.deepEqual(res.untouchedContracts, [
        { file: 'engine/worker.rs', target: 'ui/view.ts', via: '@seam job-format' },
      ]);

      const cli = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--diff'], { encoding: 'utf8' });
      assert.ok(cli.includes('untouched contracts (1):'));
      assert.ok(cli.includes('engine/worker.rs -> ui/view.ts (@seam job-format)'));

      // Editing the twin clears the alert
      writeFiles(dir, { 'ui/view.ts': '// @seam job-format\nexport const v = 2;\n' });
      assert.equal(runDiff(dir, null, 5).untouchedContracts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mines git co-change excluding static links and bulk sweeps, counts solo commits, and flags untouched peers in --diff', () => {
    const dir = makeTempRepo({
      'src/screen.ts': 'export const s = 0;\n',
      'src/engine.ts': 'export const e = 0;\n',
      'src/imported.ts': 'export const i = 0;\n',
      'src/importer.ts': "import { i } from './imported';\nexport const x = i;\n",
    });
    try {
      // 4 commits co-changing screen + engine (no import)
      for (let k = 1; k <= 4; k++) {
        writeFiles(dir, {
          'src/screen.ts': `export const s = ${k};\n`,
          'src/engine.ts': `export const e = ${k};\n`,
        });
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['commit', '-q', '-m', `pair ${k}`], { cwd: dir });
      }
      // 4 separate commits co-changing importer + imported (statically connected)
      for (let k = 1; k <= 4; k++) {
        writeFiles(dir, {
          'src/imported.ts': `export const i = ${k};\n`,
          'src/importer.ts': `import { i } from './imported';\nexport const x = i + ${k};\n`,
        });
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['commit', '-q', '-m', `static pair ${k}`], { cwd: dir });
      }

      // 3 bulk sweeps touching 17 prod files (must be ignored by maxFiles = 15)
      for (let k = 1; k <= 3; k++) {
        const bulk = {};
        for (let b = 0; b < 17; b++) bulk[`src/bulk${b}.ts`] = `export const b = ${k};\n`;
        writeFiles(dir, bulk);
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['commit', '-q', '-m', `sweep ${k}`], { cwd: dir });
      }

      const [screenImpact] = findImpact(dir, ['src/screen.ts']);
      assert.deepEqual(screenImpact.coChanged, [
        { file: 'src/engine.ts', shared: 5, targetCommits: 5, peerCommits: 5 },
      ]);
      // Statically connected pair must NOT appear in coChanged
      const [importerImpact] = findImpact(dir, ['src/importer.ts']);
      assert.ok(!importerImpact.coChanged.some((c) => c.file === 'src/imported.ts'));
      // Bulk sweep files must NOT appear in coChanged
      const [bulkImpact] = findImpact(dir, ['src/bulk0.ts']);
      assert.equal(bulkImpact.coChanged.length, 0);

      // Editing screen alone flags engine in --diff
      writeFiles(dir, { 'src/screen.ts': 'export const s = 99;\n' });
      const diffRes = runDiff(dir, null, 5);
      assert.deepEqual(diffRes.untouchedCoChanged, [
        { file: 'src/screen.ts', peer: 'src/engine.ts', shared: 5, total: 5 },
      ]);
      const diffOut = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--diff'], { encoding: 'utf8' });
      assert.ok(diffOut.includes('untouched co-changed peers (1):'));
      assert.ok(diffOut.includes('src/screen.ts -> src/engine.ts (5/5 commits)'));

      // Editing engine too clears the alert
      writeFiles(dir, { 'src/engine.ts': 'export const e = 99;\n' });
      assert.equal(runDiff(dir, null, 5).untouchedCoChanged.length, 0);

      // Solo commits dilute the ratio accurately: add 9 solo commits to screen -> 5/14 < 0.40
      execFileSync('git', ['checkout', '--', '.'], { cwd: dir });
      for (let k = 10; k < 19; k++) {
        writeFiles(dir, { 'src/screen.ts': `export const s = ${k};\n` });
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['commit', '-q', '-m', `solo ${k}`], { cwd: dir });
      }
      writeFiles(dir, { 'src/screen.ts': 'export const s = 100;\n' });
      assert.equal(runDiff(dir, null, 5).untouchedCoChanged.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects cross-module env and data-file boundaries (including template literals) and flags diff-touched renames', () => {
    const dir = makeTempRepo({
      'pkg/engine/writer.ts': [
        'export const tok = process.env.MY_APP_TOKEN || process.env.PATH;',
        'export const pkg = "package.json";',
        'export const pathOf = (dir: string) => `${dir}/job.json`;',
        'export const unrelated = 1;',
      ].join('\n') + '\n',
      'pkg/ui/reader.py': [
        'import os',
        'tok = os.environ.get("MY_APP_TOKEN")',
        'MANIFEST = "job.json"',
      ].join('\n') + '\n',
      'pkg/worker/run.rs': [
        'pub fn run() { let _ = std::env::var("MY_APP_TOKEN"); }',
      ].join('\n') + '\n',
    });
    try {
      const toks = extractBoundaryTokens('pkg/engine/writer.ts', [
        '// process.env.COMMENTED_OUT',
        'const a = process.env.MY_APP_TOKEN || process.env.PATH;',
        'const b = `${dir}/job.json`;',
        'const c = "package.json";',
      ].join('\n'));
      assert.deepEqual([...toks].sort(), ['env:MY_APP_TOKEN', 'file:job.json']);

      const [imp] = findImpact(dir, ['pkg/engine/writer.ts']);
      assert.deepEqual(imp.sharedBoundaries, [
        { file: 'pkg/ui/reader.py', tokens: ['env:MY_APP_TOKEN', 'file:job.json'] },
        { file: 'pkg/worker/run.rs', tokens: ['env:MY_APP_TOKEN'] },
      ]);

      // Unrelated edit stays quiet in --diff
      writeFiles(dir, {
        'pkg/engine/writer.ts': [
          'export const tok = process.env.MY_APP_TOKEN || process.env.PATH;',
          'export const pkg = "package.json";',
          'export const pathOf = (dir: string) => `${dir}/job.json`;',
          'export const unrelated = 2;',
        ].join('\n') + '\n',
      });
      assert.equal(runDiff(dir, null, 5).untouchedBoundaries.length, 0);

      // Renaming job.json -> task.json in writer without updating reader.py triggers untouchedBoundaries!
      writeFiles(dir, {
        'pkg/engine/writer.ts': [
          'export const tok = process.env.MY_APP_TOKEN || process.env.PATH;',
          'export const pkg = "package.json";',
          'export const pathOf = (dir: string) => `${dir}/task.json`;',
          'export const unrelated = 2;',
        ].join('\n') + '\n',
      });
      const res = runDiff(dir, null, 5);
      assert.deepEqual(res.untouchedBoundaries, [
        { file: 'pkg/engine/writer.ts', peer: 'pkg/ui/reader.py', tokens: ['file:job.json'] },
      ]);
      const cli = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--diff'], { encoding: 'utf8' });
      assert.ok(cli.includes('untouched boundary peers (1):'));
      assert.ok(cli.includes('pkg/engine/writer.ts -> pkg/ui/reader.py (file:job.json)'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes Rust _tests.rs and _test.rs files as tests', () => {
    assert.equal(isTestFile('crates/a/src/flow_tests.rs'), true);
    assert.equal(isTestFile('crates/a/src/unit_test.rs'), true);
    assert.equal(isTestFile('crates/a/src/lib.rs'), false);
  });

  it('handles CRLF, multiline strings/docstrings, bracket lists, anchors, bare siblings, pure deletions, and deleted blocks', () => {
    const dir = makeTempRepo({
      'sub/a.py': [
        '# header 1',
        '# header 2',
        '# header 3',
        '# LINT.IfChange',
        'VAL = 1',
        '# LINT.ThenChange([bare.py, ../docs/spec.md#v1, ../../../escape.txt])',
        '# footer 1',
        '"""',
        '# @seam fake_docstring_seam',
        '# LINT.ThenChange(docs/fake.md)',
        'os.getenv("FAKE_DOCSTRING_ENV")',
        '"""',
        'x = 1 # @seam real-seam',
      ].join('\r\n') + '\r\n',
      'sub/bare.py': 'BARE = 1\r\n# @seam real-seam\r\n',
      'docs/spec.md': '# v1\n',
    });
    try {
      const [imp] = findImpact(dir, ['sub/a.py']);
      assert.deepEqual(imp.contracts, [
        { file: 'docs/spec.md', via: 'LINT.ThenChange' },
        { file: 'sub/bare.py', via: '@seam real-seam' },
        { file: 'sub/bare.py', via: 'LINT.ThenChange' },
      ]);
      assert.deepEqual([...extractBoundaryTokens('sub/a.py', readFileSync(join(dir, 'sub/a.py'), 'utf8'))], []);

      // Pure deletion of line 3 (above IfChange) and line 7 (after ThenChange) must NOT trigger IfChange
      writeFiles(dir, {
        'sub/a.py': [
          '# header 1',
          '# header 2',
          '# LINT.IfChange',
          'VAL = 1',
          '# LINT.ThenChange([bare.py, ../docs/spec.md#v1, ../../../escape.txt])',
          '"""',
          '# @seam fake_docstring_seam',
          '# LINT.ThenChange(docs/fake.md)',
          'os.getenv("FAKE_DOCSTRING_ENV")',
          '"""',
          'x = 1 # @seam real-seam',
        ].join('\r\n') + '\r\n',
      });
      const adjDel = runDiff(dir, null, 5);
      assert.equal(adjDel.untouchedContracts.filter((c) => c.via === 'LINT.ThenChange').length, 0);

      // Deleting the entire IfChange block MUST trigger untouchedContracts
      writeFiles(dir, {
        'sub/a.py': 'x = 1 # @seam real-seam\r\n',
      });
      const delBlock = runDiff(dir, null, 5);
      assert.ok(delBlock.untouchedContracts.some((c) => c.target === 'docs/spec.md' && c.via === 'LINT.ThenChange'));
      assert.ok(delBlock.untouchedContracts.some((c) => c.target === 'sub/bare.py' && c.via === 'LINT.ThenChange'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles pure git mv without false alerts, Unicode paths, .gitignore, Go same-dir tests, Rust #[path]/cycles, and Python TYPE_CHECKING', () => {
    const dir = makeTempRepo({
      '.gitignore': 'ignored_dir/\n',
      'go.mod': 'module example.com/demo\n\ngo 1.22\n',
      'pkg/ledger/ledger.go': 'package ledger\nfunc Calc() int { return 1 }\n',
      'pkg/ledger/ledger_test.go': 'package ledger\nfunc TestCalc() {}\n',
      'crates/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
      'crates/app/src/lib.rs': 'pub mod sub;\n#[path = "alt_mod.rs"]\npub mod alt;\npub mod inner { pub mod leaf; }\n',
      'crates/app/src/sub.rs': 'use crate::alt;\npub fn s() {}\n',
      'crates/app/src/alt_mod.rs': 'pub fn a() {}\n',
      'crates/app/src/inner/leaf.rs': 'pub fn l() {}\n',
      'crates/app/src/runner.rs': 'const ENV_KEY: &str = "CROSS_LANG_FLAG";\npub fn r() { let _ = std::env::var(ENV_KEY); cmd.env("KUMO_OPT", "1"); }\n',
      'crates/app/models/worker.py': 'import os\na = os.getenv("CROSS_LANG_FLAG")\nb = os.environ.get("KUMO_OPT")\n',
      'py/tc_a.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from py import tc_b\n',
      'py/tc_b.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from py import tc_a\n',
      'src/café_a.ts': '// LINT.IfChange\nexport const x = 1;\n// LINT.ThenChange(docs/café.md)\n',
      'docs/café.md': '# cafe\n',
      'src/move_me.ts': '// @seam mv-seam\nexport const v = process.env.MV_TOKEN;\n',
      'other/peer.ts': '// @seam mv-seam\nexport const p = process.env.MV_TOKEN;\n',
    });
    try {
      // Gitignored file must not appear in scanFiles or --diff
      writeFiles(dir, { 'ignored_dir/scratch.ts': "import { x } from '../src/café_a';\nexport const s = x;\n" });
      assert.equal(runDiff(dir, null, 5).newCrossModuleEdges.length, 0);

      // Go same-directory _test.go found in --impact
      const [goImp] = findImpact(dir, ['pkg/ledger/ledger.go']);
      assert.deepEqual(goImp.tests, ['pkg/ledger/ledger_test.go']);

      // Rust #[path] + inline mod resolved with 0 unresolved, and no bogus Rust mod cycles or Python TYPE_CHECKING cycles
      const cycOut = execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles'], { encoding: 'utf8' }).trim();
      assert.equal(cycOut, 'clean');

      // Cross-language same-crate boundary + local const env folding (Rust <-> Python)
      const [pyImp] = findImpact(dir, ['crates/app/models/worker.py']);
      assert.deepEqual(pyImp.sharedBoundaries, [
        { file: 'crates/app/src/runner.rs', tokens: ['env:CROSS_LANG_FLAG', 'env:KUMO_OPT'] },
      ]);

      // Pure git mv must NOT fire false untouched contracts or boundaries
      execFileSync('git', ['mv', 'src/move_me.ts', 'src/moved_me.ts'], { cwd: dir });
      const mvRes = runDiff(dir, null, 5);
      assert.equal(mvRes.changedCount, 1);
      assert.equal(mvRes.untouchedContracts.length, 0);
      assert.equal(mvRes.untouchedBoundaries.length, 0);

      // Unicode filename edit triggers untouchedContracts cleanly
      writeFiles(dir, { 'src/café_a.ts': '// LINT.IfChange\nexport const x = 2;\n// LINT.ThenChange(docs/café.md)\n' });
      const uniRes = runDiff(dir, null, 5);
      assert.ok(uniRes.untouchedContracts.some((c) => c.file === 'src/café_a.ts' && c.target === 'docs/café.md'));

      // Conflicting modes exit non-zero
      assert.throws(() => execFileSync(process.execPath, [GRAPH_BIN, '--cwd', dir, '--cycles', '--owners', 'foo'], { stdio: 'pipe' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles Rust "user"/lifetimes, JS backtick-in-quotes/regexes, Python # in strings/comments, CARGO_* exclusion, boundary tests, and diff config edge cases', () => {
    const dir = makeTempRepo({
      'crates/a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n',
      'crates/a/src/notice.rs': [
        'const LABEL: &str = "user";',
        'const VER: &str = env!("CARGO_PKG_VERSION");',
        '// LINT.IfChange',
        'const FILE: &str = "update-check.json";',
        '// LINT.ThenChange(crates/a/src/peer.rs)',
        'pub fn f<\'a>(x: &\'a str) -> &\'a str { x } // @seam rs-seam',
      ].join('\n') + '\n',
      'crates/a/src/peer.rs': 'pub const VER: &str = env!("CARGO_PKG_VERSION");\n',
      'crates/a/tests/e2e.rs': '// @seam rs-seam\nconst F: &str = "update-check.json";\n',
      'src/js_edge.ts': [
        "const tick = '`';",
        "const re = /'/;",
        '// @seam js-edge',
        'export const v = process.env.JS_EDGE_VAR;',
      ].join('\n') + '\n',
      'src/py_edge.py': [
        '# comment with """triple"""',
        '# @seam py-edge',
        'url = "http://h/#top"; f = "cache.db"',
      ].join('\n') + '\n',
      'my dir/space file.ts': [
        '// LINT.IfChange',
        'export const A = 1;',
        '// LINT.ThenChange(crates/a/src/peer.rs)',
        'export const B = 1;',
      ].join('\n') + '\n',
      'sub/owner.ts': '// LINT.IfChange\nexport const X = 1;\n// LINT.ThenChange(twin.ts)\n',
      'sub/twin.ts': 'export const T = 1;\n',
    });
    try {
      // Scanner correctness across Rust, JS, Python + CARGO_PKG_VERSION filtered out
      const [rsImp] = findImpact(dir, ['crates/a/src/notice.rs']);
      assert.deepEqual(rsImp.sharedBoundaries, []);
      assert.deepEqual(rsImp.boundaryTests, [{ file: 'crates/a/tests/e2e.rs', tokens: ['file:update-check.json'] }]);
      assert.ok(rsImp.contracts.some((c) => c.file === 'crates/a/tests/e2e.rs' && c.via === '@seam rs-seam'));
      assert.ok(rsImp.contracts.some((c) => c.file === 'crates/a/src/peer.rs' && c.via === 'LINT.ThenChange'));

      assert.deepEqual(extractContracts('src/js_edge.ts', readFileSync(join(dir, 'src/js_edge.ts'), 'utf8')).seams, ['js-edge']);
      assert.deepEqual(extractContracts('src/py_edge.py', readFileSync(join(dir, 'src/py_edge.py'), 'utf8')).seams, ['py-edge']);
      assert.deepEqual([...extractBoundaryTokens('src/py_edge.py', readFileSync(join(dir, 'src/py_edge.py'), 'utf8'))], ['file:cache.db']);

      // User git config (mnemonicPrefix, color.ui=always) + spaces in path + mode-only chmod must NOT false-alarm
      execFileSync('git', ['config', 'diff.mnemonicPrefix', 'true'], { cwd: dir });
      execFileSync('git', ['config', 'color.ui', 'always'], { cwd: dir });
      writeFiles(dir, {
        'my dir/space file.ts': [
          '// LINT.IfChange',
          'export const A = 1;',
          '// LINT.ThenChange(crates/a/src/peer.rs)',
          'export const B = 2;',
        ].join('\n') + '\n',
      });
      execFileSync('chmod', ['+x', join(dir, 'crates/a/src/notice.rs')]);
      const quietRes = runDiff(dir, null, 5);
      assert.equal(quietRes.untouchedContracts.length, 0);

      // Renaming update-check.json in notice.rs flags e2e test AND editing inside Rust IfChange after "user" flags peer.rs
      writeFiles(dir, {
        'crates/a/src/notice.rs': [
          'const LABEL: &str = "user";',
          'const VER: &str = env!("CARGO_PKG_VERSION");',
          '// LINT.IfChange',
          'const FILE: &str = "update-check-v2.json";',
          '// LINT.ThenChange(crates/a/src/peer.rs)',
          'pub fn f<\'a>(x: &\'a str) -> &\'a str { x } // @seam rs-seam',
        ].join('\n') + '\n',
      });
      const rsDiff = runDiff(dir, null, 5);
      assert.ok(rsDiff.untouchedContracts.some((c) => c.file === 'crates/a/src/notice.rs' && c.target === 'crates/a/src/peer.rs'));
      assert.ok(rsDiff.untouchedContracts.some((c) => c.file === 'crates/a/src/notice.rs' && c.target === 'crates/a/tests/e2e.rs' && c.via === '@seam rs-seam'));
      assert.ok(rsDiff.untouchedBoundaries.some((b) => b.file === 'crates/a/src/notice.rs' && b.peer === 'crates/a/tests/e2e.rs' && b.tokens.includes('file:update-check.json')));

      // Renaming bare sibling twin.ts -> renamed_twin.ts while updating owner.ts must NOT report nonexistent twin.ts
      execFileSync('git', ['checkout', '--', '.'], { cwd: dir });
      execFileSync('git', ['mv', 'sub/twin.ts', 'sub/renamed_twin.ts'], { cwd: dir });
      writeFiles(dir, { 'sub/owner.ts': '// LINT.IfChange\nexport const X = 2;\n// LINT.ThenChange(renamed_twin.ts)\n' });
      const renRes = runDiff(dir, null, 5);
      assert.equal(renRes.untouchedContracts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
