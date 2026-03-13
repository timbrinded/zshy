import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as ts from "typescript";
import type { BuildContext } from "./compile.js";
import { isAssetFile, isSourceFile, log, relativePosix } from "./utils.js";

export interface TsgoProjectOptions {
  configPath: string;
  compilerOptions: ts.CompilerOptions & Required<Pick<ts.CompilerOptions, "module" | "moduleResolution" | "outDir">>;
  entryPoints: string[];
  pkgJsonDir: string;
  rootDir: string;
  outDir: string;
  verbose: boolean;
  dryRun: boolean;
}

export async function compileProjectWithTsgo(config: TsgoProjectOptions, ctx: BuildContext): Promise<void> {
  const validationErrors = validateTsgoProject(config);
  if (validationErrors.length > 0) {
    for (const error of validationErrors) {
      log.error(`❌ ${error}`);
    }
    ctx.errorCount += validationErrors.length;
    return;
  }

  const tempDir = path.join(config.pkgJsonDir, ".zshy-tsgo");
  const tempId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const projectPath = path.join(tempDir, `tsconfig.${tempId}.json`);
  const stagingDir = path.join(tempDir, `staging.${tempId}`);
  const declarationStagingDir = path.join(tempDir, `declarations.${tempId}`);
  const declarationDir = path.resolve(config.pkgJsonDir, config.compilerOptions.declarationDir ?? config.outDir);
  const timeoutMs = 30000;

  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.mkdirSync(declarationStagingDir, { recursive: true });

  try {
    const projectConfig = {
      extends: relativePosix(path.dirname(projectPath), config.configPath),
      files: config.entryPoints.map((entryPoint) =>
        relativePosix(path.dirname(projectPath), path.resolve(config.pkgJsonDir, entryPoint))
      ),
      compilerOptions: {
        composite: false,
        declaration: true,
        emitDeclarationOnly: false,
        esModuleInterop: true,
        noEmit: false,
        noEmitOnError: false,
        outDir: relativePosix(path.dirname(projectPath), stagingDir),
        declarationDir: relativePosix(path.dirname(projectPath), declarationStagingDir),
        rewriteRelativeImportExtensions: true,
        rootDir: relativePosix(path.dirname(projectPath), config.rootDir),
        skipLibCheck: true,
        target: serializeScriptTarget(config.compilerOptions.target),
        verbatimModuleSyntax: false,
        module: "esnext",
        moduleResolution: "bundler",
      },
    };

    fs.writeFileSync(projectPath, JSON.stringify(projectConfig, null, 2) + "\n");

    const tsgoBin = resolveTsgoBin(config.pkgJsonDir);
    const result = spawnSync(process.execPath, [tsgoBin, "-p", relativePosix(config.pkgJsonDir, projectPath)], {
      cwd: config.pkgJsonDir,
      encoding: "utf8",
      env: {
        ...process.env,
        LC_ALL: "C.UTF-8",
        LANG: "C.UTF-8",
      },
      timeout: timeoutMs,
    });

    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    const { errors, warnings } = countCompilerDiagnostics(output);
    ctx.errorCount += errors;
    ctx.warningCount += warnings;

    if (output) {
      console.log(output);
    }

    if (result.error) {
      if ("code" in result.error && result.error.code === "ETIMEDOUT") {
        log.error(`tsgo compilation timed out after ${timeoutMs / 1000}s`);
      }
      log.error(`Failed to run tsgo: ${result.error.message}`);
      ctx.errorCount += 1;
      return;
    }

    if ((result.status ?? 0) !== 0) {
      if (errors === 0 && warnings === 0) {
        ctx.errorCount += 1;
      }
      return;
    }

    rewriteTsgoOutputFiles(stagingDir);
    rewriteTsgoOutputFiles(declarationStagingDir);
    trackTsgoOutputs(stagingDir, config.outDir, ctx);
    trackTsgoOutputs(declarationStagingDir, declarationDir, ctx);

    if (!config.dryRun) {
      copyTsgoOutputs(stagingDir, config.outDir);
      copyTsgoOutputs(declarationStagingDir, declarationDir);
    }
  } finally {
    fs.rmSync(projectPath, { force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(declarationStagingDir, { recursive: true, force: true });
    removeDirIfEmpty(tempDir);
  }
}

function validateTsgoProject(config: TsgoProjectOptions): string[] {
  const errors: string[] = [];

  if (config.compilerOptions.paths && Object.keys(config.compilerOptions.paths).length > 0) {
    errors.push(
      'The "experimentalUseTsGo" backend does not yet support tsconfig path aliases. Remove "compilerOptions.paths" or disable "experimentalUseTsGo".'
    );
  }

  if (config.compilerOptions.baseUrl) {
    errors.push(
      'The "experimentalUseTsGo" backend does not yet support "compilerOptions.baseUrl". Remove it or disable "experimentalUseTsGo".'
    );
  }

  if (
    config.compilerOptions.sourceMap ||
    config.compilerOptions.declarationMap ||
    config.compilerOptions.inlineSourceMap
  ) {
    errors.push(
      'The "experimentalUseTsGo" backend does not yet support source maps because zshy rewrites emitted import paths after compilation. Disable "sourceMap", "declarationMap", and "inlineSourceMap" or disable "experimentalUseTsGo".'
    );
  }

  const unsupportedAssetImports = findUnsupportedAssetImports(config);
  if (unsupportedAssetImports.length > 0) {
    errors.push(
      `The "experimentalUseTsGo" backend does not yet support non-JSON asset imports. Found: ${unsupportedAssetImports.join(", ")}`
    );
  }

  return errors;
}

function findUnsupportedAssetImports(config: TsgoProjectOptions): string[] {
  const visited = new Set<string>();
  const queue = config.entryPoints.map((entryPoint) => path.resolve(config.pkgJsonDir, entryPoint));
  const unsupported = new Set<string>();

  while (queue.length > 0) {
    const currentFile = queue.shift()!;
    if (visited.has(currentFile) || !fs.existsSync(currentFile)) {
      continue;
    }
    visited.add(currentFile);

    const sourceText = fs.readFileSync(currentFile, "utf8");
    const preprocessed = ts.preProcessFile(sourceText, true, true);

    for (const importedFile of preprocessed.importedFiles) {
      const specifier = importedFile.fileName;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        continue;
      }

      const specifierExt = path.extname(specifier).toLowerCase();
      if (specifierExt && isAssetFile(specifier) && specifierExt !== ".json") {
        unsupported.add(specifier);
        continue;
      }

      const resolved = ts.resolveModuleName(specifier, currentFile, config.compilerOptions, ts.sys).resolvedModule;
      if (!resolved) {
        continue;
      }

      const resolvedFileName = resolved.resolvedFileName;
      const resolvedExt = path.extname(resolvedFileName).toLowerCase();

      if (resolvedExt && isAssetFile(resolvedFileName) && resolvedExt !== ".json") {
        unsupported.add(relativePosix(config.pkgJsonDir, resolvedFileName));
        continue;
      }

      if (isSourceFile(resolvedFileName)) {
        queue.push(resolvedFileName);
      }
    }
  }

  return [...unsupported].sort();
}

function rewriteTsgoOutputFiles(stagingDir: string): void {
  for (const filePath of listFiles(stagingDir)) {
    if (!filePath.endsWith(".js") && !filePath.endsWith(".d.ts")) {
      continue;
    }

    const scriptKind = filePath.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const lookupExt = filePath.endsWith(".d.ts") ? ".d.ts" : ".js";
    const sourceText = fs.readFileSync(filePath, "utf8");
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
    const transformResult = ts.transform(sourceFile, [createTsgoOutputRewriteTransformer(lookupExt)]);

    try {
      const transformed = transformResult.transformed[0] as ts.SourceFile;
      const printer = ts.createPrinter({
        newLine: ts.NewLineKind.LineFeed,
      });
      fs.writeFileSync(filePath, printer.printFile(transformed));
    } finally {
      transformResult.dispose();
    }
  }
}

function createTsgoOutputRewriteTransformer(lookupExt: ".js" | ".d.ts"): ts.TransformerFactory<ts.SourceFile> {
  return (context) => {
    return (sourceFile) => {
      const visitor = (node: ts.Node): ts.Node => {
        const isImport = ts.isImportDeclaration(node);
        const isExport = ts.isExportDeclaration(node);
        const isDynamicImport = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;

        let originalText: string;
        if (isImport || isExport || isDynamicImport) {
          if (isImport || isExport) {
            if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) {
              return ts.visitEachChild(node, visitor, context);
            }

            originalText = node.moduleSpecifier.text;
          } else if (isDynamicImport) {
            const arg = node.arguments[0]!;
            if (!ts.isStringLiteral(arg)) {
              return ts.visitEachChild(node, visitor, context);
            }

            originalText = arg.text;
          } else {
            return ts.visitEachChild(node, visitor, context);
          }

          if (!originalText.startsWith("./") && !originalText.startsWith("../")) {
            return node;
          }

          const ext = path.extname(originalText).toLowerCase();
          if (ext === ".js" || ext === ".ts") {
            return updateModuleSpecifier(node, originalText.slice(0, -3) + ".js");
          }

          if (ext === "") {
            let newText = originalText + ".js";
            const sourceFileDir = path.dirname(sourceFile.fileName);
            const resolvedPath = path.resolve(sourceFileDir, originalText);
            // Resolve against staged outputs because tsgo may elide some source files entirely.
            const potentialFile = resolvedPath + lookupExt;
            const potentialIndexFile = path.join(resolvedPath, "index" + lookupExt);

            if (fs.existsSync(potentialIndexFile) && !fs.existsSync(potentialFile)) {
              newText = originalText + "/index.js";
            }

            return updateModuleSpecifier(node, newText);
          }
        }

        return ts.visitEachChild(node, visitor, context);
      };

      return ts.visitNode(sourceFile, visitor) as ts.SourceFile;
    };
  };
}

function updateModuleSpecifier(node: ts.Node, newText: string): ts.Node {
  if (ts.isImportDeclaration(node)) {
    return ts.factory.updateImportDeclaration(
      node,
      node.modifiers,
      node.importClause,
      ts.factory.createStringLiteral(newText),
      node.attributes ?? node.assertClause
    );
  }

  if (ts.isExportDeclaration(node)) {
    return ts.factory.updateExportDeclaration(
      node,
      node.modifiers,
      node.isTypeOnly,
      node.exportClause,
      ts.factory.createStringLiteral(newText),
      node.attributes ?? node.assertClause
    );
  }

  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, [
      ts.factory.createStringLiteral(newText),
      ...node.arguments.slice(1),
    ]);
  }

  return node;
}

function trackTsgoOutputs(stagingDir: string, outDir: string, ctx: BuildContext): void {
  for (const emittedFile of listFiles(stagingDir)) {
    const relPath = relativePosix(stagingDir, emittedFile);
    const finalPath = path.join(outDir, relPath);
    ctx.writtenFiles.add(finalPath);
  }
}

function copyTsgoOutputs(stagingDir: string, outDir: string): void {
  fs.mkdirSync(outDir, { recursive: true });

  for (const emittedFile of listFiles(stagingDir)) {
    const relPath = relativePosix(stagingDir, emittedFile);
    const destPath = path.join(outDir, relPath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(emittedFile, destPath);
  }
}

function listFiles(dir: string): string[] {
  const files: string[] = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files.sort();
}

function countCompilerDiagnostics(output: string): { errors: number; warnings: number } {
  return {
    errors: output.match(/\berror TS\d+:/g)?.length ?? 0,
    warnings: output.match(/\bwarning TS\d+:/g)?.length ?? 0,
  };
}

function serializeScriptTarget(target: ts.ScriptTarget | undefined): string {
  if (target === undefined) {
    return "es2020";
  }

  return ts.ScriptTarget[target].toLowerCase();
}

function removeDirIfEmpty(dir: string): void {
  if (!fs.existsSync(dir)) {
    return;
  }

  if (fs.readdirSync(dir).length === 0) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function resolveTsgoBin(pkgJsonDir: string): string {
  const packageJsonPath = path.join(pkgJsonDir, "package.json");
  const candidateRoots = [createRequire(packageJsonPath), createRequire(import.meta.url)];

  for (const req of candidateRoots) {
    try {
      const nativePreviewPackage = req.resolve("@typescript/native-preview/package.json");
      return path.join(path.dirname(nativePreviewPackage), "bin", "tsgo.js");
    } catch {
      // Try the next resolution base.
    }
  }

  throw new Error(
    'Unable to resolve "@typescript/native-preview". Install it alongside "typescript" to use "experimentalUseTsGo".'
  );
}
