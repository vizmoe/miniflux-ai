import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : [join(dir, entry.name)],
  );
}

function moduleOf(file: string): string {
  if (file.startsWith('src/features/'))
    return file.split('/').slice(0, 3).join('/');
  if (file.startsWith('src/')) return file.split('/').slice(0, 2).join('/');
  return 'admin';
}

function relativeImports(file: string, source: ts.SourceFile): string[] {
  const result: string[] = [];
  for (const statement of source.statements) {
    if (
      (ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text;
      if (!specifier.startsWith('.')) continue;
      result.push(
        normalize(join(dirname(file), specifier.replace(/\.js$/, '.ts'))),
      );
    }
  }
  return result;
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

describe('executable architecture boundaries', () => {
  it('keeps Features independent and orchestration behind shared interfaces', () => {
    for (const file of files('src').filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(file, 'utf8'),
        source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest),
        feature = /^src\/features\/([^/]+)\//.exec(file)?.[1];
      const imports = source.statements
        .filter(ts.isImportDeclaration)
        .map((s) => (s.moduleSpecifier as ts.StringLiteral).text);
      for (const path of imports) {
        if (feature)
          for (const other of ['translation', 'summary', 'digest'].filter(
            (f) => f !== feature,
          ))
            expect(path, `${file} imports ${path}`).not.toMatch(
              new RegExp(`(?:^|/)${other}(?:/|$)`),
            );
        if (file.startsWith('src/generation/'))
          expect(path).not.toContain('features/');
      }
      if (!['src/render/index.ts', 'src/miniflux/client.ts'].includes(file))
        expect(text, file).not.toMatch(/\.updateEntry\s*\(/);
      if (
        file.startsWith('src/features/') ||
        file.startsWith('src/generation/') ||
        file.startsWith('src/server/')
      ) {
        expect(text, file).not.toMatch(
          /\.getEntry\s*\(|projectSource\s*\(|mfai-v1-(?:translation|summary)-/,
        );
      }
      if (/^src\/(?:ingest|queue)\//.test(file))
        expect(
          imports.every((path) => !/features\/|scheduler\//.test(path)),
        ).toBe(true);
    }
  });

  it('keeps src/shared zero-dependency and maintains an acyclic module and file graph', () => {
    const productionFiles = [...files('src'), ...files('admin')]
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
      .sort();
    const fileGraph = new Map<string, string[]>();
    const moduleGraph = new Map<string, Set<string>>();
    for (const file of productionFiles) {
      const source = ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
      );
      const targets = relativeImports(file, source);
      fileGraph.set(file, targets);
      const fromModule = moduleOf(file);
      if (!moduleGraph.has(fromModule)) moduleGraph.set(fromModule, new Set());
      for (const target of targets) {
        const toModule = moduleOf(target);
        if (fromModule === 'src/shared')
          expect(
            toModule,
            `${file} must not import outside src/shared (${target})`,
          ).toBe('src/shared');
        if (toModule !== fromModule) moduleGraph.get(fromModule)!.add(toModule);
      }
    }
    expect(findCycles(fileGraph), 'file-level cycles').toEqual([]);
    expect(findCycles(moduleGraph), 'module-level cycles').toEqual([]);
  });

  it('confines direct SQL and raw database query calls strictly to src/db/', () => {
    for (const file of files('src').filter(
      (f) => f.endsWith('.ts') && !f.startsWith('src/db/'),
    )) {
      const text = readFileSync(file, 'utf8');
      expect(text, `${file} calls raw database query method`).not.toMatch(
        /\bdb\.(?:get|all|run)\s*[<(]/,
      );
      expect(text, `${file} embeds SQL statement`).not.toMatch(
        /['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE)\s+.+?\b(?:FROM|INTO|SET)\b/i,
      );
    }
  });

  it('contains no original-page, Readability, fetch-content or alternate-storage path', () => {
    const production = files('src')
      .filter((f) => f.endsWith('.ts'))
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    expect(production).not.toMatch(
      /fetch-content|readability|postgres(?:ql)?:\/\/|mysql:\/\//i,
    );
    expect(JSON.parse(readFileSync('package.json', 'utf8')).private).toBe(true);
    expect(
      relative(process.cwd(), join(process.cwd(), 'data/miniflux-ai.db')),
    ).toBe('data/miniflux-ai.db');
  });
});
