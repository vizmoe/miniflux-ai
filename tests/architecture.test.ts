import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

interface SourceEntry {
  file: string;
  text: string;
}

interface ImportEdge {
  file: string;
  specifier: string;
  target: string | null;
  typeOnly: boolean;
}

interface GraphReport {
  fileCycles: string[];
  moduleCycles: string[];
  undeclaredModules: string[];
  forbiddenEdges: string[];
  browserRuntimeImports: string[];
}

const MAX_PRODUCTION_FILE_LINES = 450;

/**
 * Generated files exempt from the hand-written line ceiling.
 * Remove an entry if the generator is retired or split.
 */
const SIZE_EXEMPT_FILES = new Set<string>(['src/lang/registry.ts']);

/**
 * Authoritative acyclic cross-module dependency matrix for `src/` and `admin/`.
 * Every production module must appear here, and cross-module imports must follow
 * this downward DAG.
 */
const ALLOWED_MODULE_DEPENDENCIES: Record<string, readonly string[]> = {
  // Tier 0: zero-dependency foundation
  'src/shared': [],

  // Tier 1: core substrates & external protocol adapters
  'src/config': ['src/shared'],
  'src/db': ['src/shared'],
  'src/html': ['src/shared'],
  'src/scheduler': ['src/shared'],
  'src/miniflux': ['src/config', 'src/shared'],
  'src/ai': ['src/config', 'src/html', 'src/shared'],

  // Tier 2: domain services & platform subsystems
  'src/source': ['src/db', 'src/html', 'src/miniflux', 'src/shared'],
  'src/lang': ['src/ai', 'src/html', 'src/shared'],
  'src/queue': ['src/db', 'src/shared'],
  'src/generation': ['src/ai', 'src/shared'],
  'src/admin': ['src/ai', 'src/config', 'src/db', 'src/shared'],
  'src/obs': ['src/db', 'src/lang', 'src/shared'],
  'src/render': [
    'src/db',
    'src/html',
    'src/miniflux',
    'src/shared',
    'src/source',
  ],

  // Tier 3: vertical features & ingestion pipelines (no cross-feature edges)
  'src/features/translation': [
    'src/ai',
    'src/generation',
    'src/html',
    'src/shared',
  ],
  'src/features/summary': [
    'src/ai',
    'src/generation',
    'src/html',
    'src/shared',
  ],
  'src/features/digest': [
    'src/ai',
    'src/config',
    'src/db',
    'src/generation',
    'src/html',
    'src/miniflux',
    'src/queue',
    'src/shared',
    'src/source',
  ],
  'src/ingest': [
    'src/config',
    'src/db',
    'src/html',
    'src/lang',
    'src/miniflux',
    'src/shared',
    'src/source',
  ],

  // Tier 4: composition root, HTTP transport & CLI entrypoints
  'src/runtime': [
    'src/admin',
    'src/ai',
    'src/config',
    'src/db',
    'src/features/digest',
    'src/features/summary',
    'src/features/translation',
    'src/generation',
    'src/html',
    'src/ingest',
    'src/lang',
    'src/miniflux',
    'src/obs',
    'src/queue',
    'src/render',
    'src/scheduler',
    'src/shared',
    'src/source',
  ],
  'src/server': [
    'src/admin',
    'src/config',
    'src/features/digest',
    'src/obs',
    'src/runtime',
    'src/shared',
  ],
  'src/main.ts': ['src/config', 'src/runtime', 'src/server'],
  'src/healthcheck.ts': ['src/config'],

  // Browser console (type-only imports from src/admin)
  admin: ['src/admin'],
};

function toPosix(path: string): string {
  return path.replaceAll('\\', '/');
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : [toPosix(join(dir, entry.name))],
  );
}

function loadProductionEntries(): SourceEntry[] {
  return [...files('src'), ...files('admin')]
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))
    .sort()
    .map((file) => ({ file, text: readFileSync(file, 'utf8') }));
}

function moduleOf(file: string): string {
  const normalized = toPosix(file);
  if (normalized.startsWith('src/features/'))
    return normalized.split('/').slice(0, 3).join('/');
  if (normalized.startsWith('src/'))
    return normalized.split('/').slice(0, 2).join('/');
  return 'admin';
}

function resolveTarget(file: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  return toPosix(
    normalize(join(dirname(file), specifier.replace(/\.js$/, '.ts'))),
  );
}

function isTypeOnlyImport(statement: ts.ImportDeclaration): boolean {
  const clause = statement.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0
  ) {
    return clause.namedBindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExport(statement: ts.ExportDeclaration): boolean {
  if (statement.isTypeOnly) return true;
  if (
    statement.exportClause &&
    ts.isNamedExports(statement.exportClause) &&
    statement.exportClause.elements.length > 0
  ) {
    return statement.exportClause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function extractImports(entry: SourceEntry): ImportEdge[] {
  const source = ts.createSourceFile(
    entry.file,
    entry.text,
    ts.ScriptTarget.Latest,
  );
  const edges: ImportEdge[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      edges.push({
        file: entry.file,
        specifier,
        target: resolveTarget(entry.file, specifier),
        typeOnly: isTypeOnlyImport(node),
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      edges.push({
        file: entry.file,
        specifier,
        target: resolveTarget(entry.file, specifier),
        typeOnly: isTypeOnlyExport(node),
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const specifier = node.arguments[0].text;
      edges.push({
        file: entry.file,
        specifier,
        target: resolveTarget(entry.file, specifier),
        typeOnly: false,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edges;
}

function findCycles(graph: Map<string, Iterable<string>>): string[] {
  const visited = new Set<string>();
  const active = new Set<string>();
  const cycles: string[] = [];
  const visit = (node: string, trail: string[]) => {
    visited.add(node);
    active.add(node);
    for (const next of graph.get(node) ?? []) {
      if (active.has(next)) {
        cycles.push([...trail.slice(trail.indexOf(next)), next].join(' -> '));
      } else if (!visited.has(next)) {
        visit(next, [...trail, next]);
      }
    }
    active.delete(node);
  };
  for (const node of [...graph.keys()].sort())
    if (!visited.has(node)) visit(node, [node]);
  return cycles;
}

function findGraphViolations(
  entries: SourceEntry[],
  allowedDependencies: Record<string, readonly string[]>,
): GraphReport {
  const fileGraph = new Map<string, string[]>();
  const moduleGraph = new Map<string, Set<string>>();
  const undeclared = new Set<string>();
  const forbidden: string[] = [];
  const browserRuntimeImports: string[] = [];

  for (const entry of entries) {
    const edges = extractImports(entry);
    const relativeTargets = edges
      .map((edge) => edge.target)
      .filter((target): target is string => target !== null);
    fileGraph.set(entry.file, relativeTargets);

    const fromModule = moduleOf(entry.file);
    if (!moduleGraph.has(fromModule)) moduleGraph.set(fromModule, new Set());
    const allowed = allowedDependencies[fromModule];
    if (!allowed) undeclared.add(fromModule);

    for (const edge of edges) {
      if (!edge.target) continue;
      const toModule = moduleOf(edge.target);
      if (toModule === fromModule) continue;
      moduleGraph.get(fromModule)!.add(toModule);
      if (allowed && !allowed.includes(toModule)) {
        forbidden.push(
          `${entry.file} (${fromModule}) -> ${edge.target} (${toModule})`,
        );
      }
      if (
        fromModule === 'admin' &&
        toModule.startsWith('src/') &&
        !edge.typeOnly
      ) {
        browserRuntimeImports.push(`${entry.file} -> ${edge.target}`);
      }
    }
  }

  return {
    fileCycles: findCycles(fileGraph),
    moduleCycles: findCycles(moduleGraph),
    undeclaredModules: [...undeclared].sort(),
    forbiddenEdges: forbidden.sort(),
    browserRuntimeImports: browserRuntimeImports.sort(),
  };
}

function findSqlBoundaryViolations(entries: SourceEntry[]): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    if (!entry.file.startsWith('src/') || entry.file.startsWith('src/db/'))
      continue;
    for (const edge of extractImports(entry)) {
      if (
        edge.specifier === 'better-sqlite3' ||
        edge.specifier === 'drizzle-orm' ||
        edge.specifier.startsWith('drizzle-orm/')
      ) {
        violations.push(`${entry.file} imports ${edge.specifier}`);
      }
    }
    if (/\bdb\.(?:get|all|run)\s*[<(]/.test(entry.text)) {
      violations.push(`${entry.file} calls raw database query method`);
    }
    if (
      /['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE)\s+.+?\b(?:FROM|INTO|SET)\b/i.test(
        entry.text,
      )
    ) {
      violations.push(`${entry.file} embeds SQL statement`);
    }
  }
  return violations;
}

function findWriteBackAndSourceViolations(entries: SourceEntry[]): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    if (!entry.file.startsWith('src/')) continue;
    if (
      !['src/render/index.ts', 'src/miniflux/client.ts'].includes(entry.file) &&
      /\.updateEntry\s*\(/.test(entry.text)
    ) {
      violations.push(
        `${entry.file} calls updateEntry outside render/miniflux`,
      );
    }
    if (
      (entry.file.startsWith('src/features/') ||
        entry.file.startsWith('src/generation/') ||
        entry.file.startsWith('src/server/')) &&
      /\.getEntry\s*\(|projectSource\s*\(|mfai-v1-(?:translation|summary)-/.test(
        entry.text,
      )
    ) {
      violations.push(
        `${entry.file} accesses raw entry projection or ownership markers`,
      );
    }
    if (
      /fetch-content|readability|postgres(?:ql)?:\/\/|mysql:\/\//i.test(
        entry.text,
      )
    ) {
      violations.push(
        `${entry.file} references prohibited extraction or alternate storage`,
      );
    }
  }
  return violations;
}

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function findFileSizeViolations(
  entries: SourceEntry[],
  maxLines: number,
  exemptFiles: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  const existing = new Set(entries.map((entry) => entry.file));
  for (const exempt of exemptFiles) {
    if (!existing.has(exempt))
      violations.push(`stale size exemption: ${exempt}`);
  }
  for (const entry of entries) {
    if (exemptFiles.has(entry.file)) continue;
    const lines = lineCount(entry.text);
    if (lines > maxLines) {
      violations.push(
        `${entry.file} has ${lines} lines (limit ${maxLines} lines)`,
      );
    }
  }
  return violations;
}

describe('executable architecture boundaries', () => {
  const productionEntries = loadProductionEntries();

  it('declares an acyclic layered module dependency matrix with isolated features', () => {
    const matrixGraph = new Map<string, readonly string[]>(
      Object.entries(ALLOWED_MODULE_DEPENDENCIES),
    );
    expect(findCycles(matrixGraph), 'cycles in declared matrix').toEqual([]);
    expect(ALLOWED_MODULE_DEPENDENCIES['src/shared']).toEqual([]);

    for (const feature of ['translation', 'summary', 'digest']) {
      const allowed = ALLOWED_MODULE_DEPENDENCIES[`src/features/${feature}`];
      for (const other of ['translation', 'summary', 'digest'].filter(
        (candidate) => candidate !== feature,
      )) {
        expect(allowed).not.toContain(`src/features/${other}`);
      }
    }
    for (const restricted of ['src/generation', 'src/ingest', 'src/queue']) {
      const allowed = ALLOWED_MODULE_DEPENDENCIES[restricted];
      expect(allowed.some((dep) => dep.startsWith('src/features/'))).toBe(
        false,
      );
    }
    expect(ALLOWED_MODULE_DEPENDENCIES['src/ingest']).not.toContain(
      'src/scheduler',
    );
    expect(ALLOWED_MODULE_DEPENDENCIES['src/queue']).not.toContain(
      'src/scheduler',
    );
  });

  it('enforces zero cycles, declared cross-module edges, and type-only browser imports', () => {
    const report = findGraphViolations(
      productionEntries,
      ALLOWED_MODULE_DEPENDENCIES,
    );
    expect(report.fileCycles, 'file-level cycles').toEqual([]);
    expect(report.moduleCycles, 'module-level cycles').toEqual([]);
    expect(report.undeclaredModules, 'undeclared modules').toEqual([]);
    expect(report.forbiddenEdges, 'forbidden cross-module imports').toEqual([]);
    expect(
      report.browserRuntimeImports,
      'browser runtime imports from src/',
    ).toEqual([]);
  });

  it('confines direct SQL, raw database queries, and SQLite drivers strictly to src/db/', () => {
    expect(findSqlBoundaryViolations(productionEntries)).toEqual([]);
  });

  it('enforces single-owner write-back, source projection, and storage constraints', () => {
    expect(findWriteBackAndSourceViolations(productionEntries)).toEqual([]);
    expect(JSON.parse(readFileSync('package.json', 'utf8')).private).toBe(true);
    expect(
      relative(process.cwd(), join(process.cwd(), 'data/miniflux-ai.db')),
    ).toBe('data/miniflux-ai.db');
  });

  it('enforces the shrink-only production file size ceiling', () => {
    expect(
      findFileSizeViolations(
        productionEntries,
        MAX_PRODUCTION_FILE_LINES,
        SIZE_EXEMPT_FILES,
      ),
    ).toEqual([]);
  });
});

describe('architecture guard negative controls', () => {
  it('detects file cycles, module cycles, undeclared modules, and forbidden edges', () => {
    const planted: SourceEntry[] = [
      { file: 'src/config/a.ts', text: "import { b } from './b.js';\n" },
      { file: 'src/config/b.ts', text: "import { a } from './a.js';\n" },
      {
        file: 'src/shared/leak.ts',
        text: "import { parseConfig } from '../config/index.js';\n",
      },
      {
        file: 'src/features/translation/cross.ts',
        text: "import { run } from '../summary/index.js';\n",
      },
      {
        file: 'src/rogue/index.ts',
        text: 'export const x = 1;\n',
      },
      {
        file: 'src/db/cycle.ts',
        text: "import { a } from '../config/a.js';\n",
      },
      {
        file: 'src/config/cycle.ts',
        text: "import { c } from '../db/cycle.js';\n",
      },
    ];
    const report = findGraphViolations(planted, ALLOWED_MODULE_DEPENDENCIES);
    expect(report.fileCycles.length).toBeGreaterThan(0);
    expect(report.moduleCycles.length).toBeGreaterThan(0);
    expect(report.undeclaredModules).toEqual(['src/rogue']);
    expect(report.forbiddenEdges).toEqual(
      expect.arrayContaining([
        expect.stringContaining('src/shared/leak.ts'),
        expect.stringContaining('src/features/translation/cross.ts'),
      ]),
    );
  });

  it('detects browser runtime imports from src/ while allowing type-only imports', () => {
    const planted: SourceEntry[] = [
      {
        file: 'admin/ok.ts',
        text: "import type { ModelSettings } from '../src/admin/model.js';\n",
      },
      {
        file: 'admin/bad.ts',
        text: "import { listEntries } from '../src/admin/queries.js';\n",
      },
      {
        file: 'admin/bad-dynamic.ts',
        text: "export const load = () => import('../src/admin/model.js');\n",
      },
    ];
    const report = findGraphViolations(planted, ALLOWED_MODULE_DEPENDENCIES);
    expect(report.browserRuntimeImports).toEqual([
      'admin/bad-dynamic.ts -> src/admin/model.ts',
      'admin/bad.ts -> src/admin/queries.ts',
    ]);
  });

  it('detects SQL statements, raw db queries, and SQLite imports outside src/db/', () => {
    const planted: SourceEntry[] = [
      {
        file: 'src/db/allowed.ts',
        text: "import Sqlite from 'better-sqlite3';\nconst sql = 'SELECT id FROM entries';\n",
      },
      {
        file: 'src/server/leak-driver.ts',
        text: "import { sql } from 'drizzle-orm';\n",
      },
      {
        file: 'src/runtime/leak-call.ts',
        text: 'const row = repo.db.get("ok");\n',
      },
      {
        file: 'src/admin/leak-sql.ts',
        text: "const q = 'SELECT id FROM tasks WHERE id = ?';\n",
      },
    ];
    const violations = findSqlBoundaryViolations(planted);
    expect(violations).toEqual([
      'src/server/leak-driver.ts imports drizzle-orm',
      'src/runtime/leak-call.ts calls raw database query method',
      'src/admin/leak-sql.ts embeds SQL statement',
    ]);
  });

  it('detects unauthorized write-back, marker leakage, and prohibited storage paths', () => {
    const planted: SourceEntry[] = [
      {
        file: 'src/features/translation/bad.ts',
        text: "const marker = 'mfai-v1-translation-start';\n",
      },
      {
        file: 'src/server/bad.ts',
        text: 'await client.updateEntry(1, {});\n',
      },
      {
        file: 'src/ingest/bad.ts',
        text: "const dbUrl = 'postgresql://localhost/miniflux';\n",
      },
    ];
    expect(findWriteBackAndSourceViolations(planted)).toHaveLength(3);
  });

  it('detects oversized non-exempt files and stale exemptions while allowing exempt generated files', () => {
    const oversized = Array.from({ length: 451 }, (_, i) => `// ${i}`).join(
      '\n',
    );
    const planted: SourceEntry[] = [
      { file: 'src/lang/registry.ts', text: oversized },
      { file: 'src/server/monolith.ts', text: oversized },
    ];
    expect(
      findFileSizeViolations(
        planted,
        MAX_PRODUCTION_FILE_LINES,
        new Set(['src/lang/registry.ts', 'src/lang/deleted.ts']),
      ),
    ).toEqual([
      'stale size exemption: src/lang/deleted.ts',
      'src/server/monolith.ts has 451 lines (limit 450 lines)',
    ]);
  });
});
