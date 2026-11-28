#!/usr/bin/env node
/** Owner build: read an existing fork and installed esbuild; write only this vendor directory. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const vendorDir = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.dirname(vendorDir);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function replaceOnce(source, before, after) {
  if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
    throw new Error('Fork source changed; review the owner overlay before rebuilding');
  }
  return source.replace(before, after);
}

// Use the fork's parser-owned help text, without mounting a terminal application.
function headlessEntry(source) {
  source = replaceOnce(source, '  commandLoadsEnvironment,', '  getHelpText,\n  commandLoadsEnvironment,');
  return replaceOnce(source, '  if (commandLoadsEnvironment(parsedCommand)) {', [
    '  if (parsedCommand.kind === "help" && (!process.stdin.isTTY || !process.stdout.isTTY)) {',
    '    process.stdout.write(`${getHelpText()}\\n`);',
    '    process.exitCode = parsedCommand.exitCode;',
    '    return;',
    '  }',
    '  if (commandLoadsEnvironment(parsedCommand)) {',
  ].join('\n'));
}

function disableWorkflowCreation(source) {
  source = replaceOnce(source, '  options: CodeModeRepoSetupOptions = {},', '  _options: CodeModeRepoSetupOptions = {},');
  return replaceOnce(source, [
    '  if (options.createWorkflow) {',
    '    await ensureCodeModeWorkflow(',
    '      cwd,',
    '      options.cronExpression ?? DEFAULT_CODE_MODE_CRON,',
    '      options.env ?? process.env,',
    '    );',
    '  }',
    '',
  ].join('\n'), '');
}

// Let the planner gather evidence, then finish through the existing validated tool.
// Exploration-only turns can otherwise take the whole run without producing a plan.
function requireRepositoryPlan(source) {
  source = replaceOnce(source, '  let submitted = false;\n  const submitPlanTool', [
    '  let explorationRounds = 0;',
    '  let submitted = false;',
    '  const existingPages = new Set(run.state.initialPages);',
    '  const preserveOutline = process.env.OPENWIKI_PRESERVE_OUTLINE === "1"',
    '    && run.state.mode === "update" && existingPages.size > 0;',
    '  const submitPlanTool',
  ].join('\n'));
  source = replaceOnce(source, '        const result = await submitRepositoryPlan(run, input);', [
    '        if (preserveOutline && (input.deletePages?.length || input.pages.some(({ path }) => !existingPages.has(path)))) {',
    '          throw new RepositoryRunError("invalid_input", "A refresh can only schedule existing page paths and cannot delete pages.");',
    '        }',
    '        const result = await submitRepositoryPlan(run, input);',
  ].join('\n'));
  source = replaceOnce(source, '    systemPrompt: createRepositoryPlannerPrompt(view, planningContext),', [
    '    systemPrompt: [',
    '      preserveOutline ? [',
    '        "This is a maintenance refresh. Keep the outline fixed. Plan affected pages using only the exact paths below, including in relatedPages. Do not propose additions, moves, or deletions.",',
    '        ...existingPages,',
    '      ].join("\\n") : "",',
    '      createRepositoryPlannerPrompt(view, planningContext),',
    '    ].filter(Boolean).join("\\n\\n"),',
  ].join('\n'));
  return replaceOnce(source, '      submissionLimit("submit_plan"),\n      NO_DELEGATION_MIDDLEWARE,', [
    '      submissionLimit("submit_plan"),',
    '      createMiddleware({',
    '        name: "OpenWikiRepositoryPlannerCompletion",',
    '        wrapModelCall: async (request, handler) => {',
    '          if (submitted) return new AIMessage({ content: "" });',
    '          if (++explorationRounds > 12) throw new Error("OpenWiki planner reached its turn limit without a validated plan.");',
    '          const complete = () => handler({',
    '            ...request,',
    '            tools: request.tools.filter(tool => tool.name === "submit_plan"),',
    '            toolChoice: "required",',
    '          });',
    '          if (explorationRounds > 6) return complete();',
    '          const response = await handler(request);',
    '          return AIMessage.isInstance(response) && !response.tool_calls?.length ? complete() : response;',
    '        },',
    '      }),',
    '      NO_DELEGATION_MIDDLEWARE,',
  ].join('\n'));
}

// Replace incompatible legacy queues through the native replan path. Committed
// page coverage still comes from the native page manifest.
function replanExpandedRefresh(source) {
  return replaceOnce(source, '  if (sourceChanged) {\n    nextState.phase = "planning";', [
    '  const existingPages = new Set(state.initialPages);',
    '  const expandedRefresh = process.env.OPENWIKI_PRESERVE_OUTLINE === "1"',
    '    && state.mode === "update" && existingPages.size > 0 && state.plan',
    '    && (state.plan.deletePages.length > 0 || state.plan.pages.some(({ path }) => !existingPages.has(path)));',
    '  if (sourceChanged || expandedRefresh) {',
    '    nextState.phase = "planning";',
  ].join('\n'));
}

function boundPageExploration(source) {
  source = replaceOnce(source, '  let fatalSubmissionFailure = false;', [
    '  let pageRounds = 0;',
    '  let drafted = false;',
    '  let mayCorrectDraft = false;',
    '  let fatalSubmissionFailure = false;',
  ].join('\n'));
  source = replaceOnce(source, '          content: "Research and document the assigned page, then submit it.",', [
    '          content: "Research and document the assigned page, then submit it. For updates, read the existing page and prefer targeted edit_file changes. Once the prose is accurate, submit the required Claim decisions; an existing page may retain unchanged prose when supported by evidence.",',
  ].join('\n'));
  return replaceOnce(source, '      submissionLimit("submit_page"),\n      NO_DELEGATION_MIDDLEWARE,', [
    '      submissionLimit("submit_page"),',
    '      createMiddleware({',
    '        name: "OpenWikiRepositoryPageCompletion",',
    '        wrapToolCall: async (request, handler) => {',
    '          const result = await handler(request);',
    '          if (request.toolCall.name === "submit_page" && !submitted) mayCorrectDraft = true;',
    '          if (["write_file", "edit_file"].includes(request.toolCall.name) && ToolMessage.isInstance(result) && result.status !== "error") {',
    '            drafted = true;',
    '            mayCorrectDraft = false;',
    '          }',
    '          return result;',
    '        },',
    '        wrapModelCall: async (request, handler) => {',
    '          if (submitted) return new AIMessage({ content: "" });',
    '          if (++pageRounds > 13) throw new Error("OpenWiki page worker reached its turn limit without a validated submission.");',
    '          const complete = () => {',
    '            const canEdit = mayCorrectDraft || (!drafted && pageRounds <= 8);',
    '            mayCorrectDraft = false;',
    '            return handler({',
    '              ...request,',
    '              tools: request.tools.filter(({ name }) => name === "submit_page" || (canEdit && ["write_file", "edit_file"].includes(name))),',
    '              toolChoice: "required",',
    '            });',
    '          };',
    '          if (drafted || pageRounds > 6) return complete();',
    '          const response = await handler(request);',
    '          return AIMessage.isInstance(response) && !response.tool_calls?.length ? complete() : response;',
    '        },',
    '      }),',
    '      NO_DELEGATION_MIDDLEWARE,',
  ].join('\n'));
}

export async function build({ sourceRoot, esbuildPath, check = false }) {
  if (!sourceRoot || !path.isAbsolute(sourceRoot)) throw new Error('--source must be an absolute fork directory');
  sourceRoot = fs.realpathSync(sourceRoot);
  const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  if (pkg.name !== 'openwiki') throw new Error('--source must contain the OpenWiki package');
  const toolPath = esbuildPath || createRequire(path.join(sourceRoot, 'package.json')).resolve('esbuild');
  const imported = await import(pathToFileURL(path.resolve(toolPath)).href);
  const esbuild = imported.default || imported;
  const outfile = path.join(vendorDir, 'openwiki.mjs');
  const overlays = {};

  const result = await esbuild.build({
    absWorkingDir: pluginRoot,
    entryPoints: [path.join(sourceRoot, 'src', 'cli', 'cli.tsx')],
    bundle: true, minify: true, platform: 'node', target: 'node22', format: 'esm',
    // Emit escaped strings so template contents survive package whitespace checks.
    supported: { 'template-literal': false },
    mainFields: ['module', 'main'], external: ['fsevents'], outfile, write: false, metafile: true,
    banner: { js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n' },
    plugins: [{
      name: 'owner-openwiki-overlays',
      setup(builder) {
        builder.onLoad({ filter: /src[/\\]cli[/\\]cli\.tsx$/ }, ({ path: file }) => {
          const original = fs.readFileSync(file, 'utf8');
          const contents = headlessEntry(original);
          overlays['src/cli/cli.tsx'] = { original: hash(original), patched: hash(contents) };
          return { contents, loader: 'tsx', resolveDir: path.dirname(file) };
        });
        builder.onLoad({ filter: /src[/\\](cli[/\\]commands|ingestion[/\\]code-mode)\.ts$/ }, ({ path: file }) => {
          const original = fs.readFileSync(file, 'utf8');
          const contents = path.basename(file) === 'code-mode.ts'
            ? disableWorkflowCreation(original)
            : replaceOnce(original, ' and using GitHub Actions for recurrence', '. Use Total Recall for recurrence');
          const relative = path.relative(sourceRoot, file).split(path.sep).join('/');
          overlays[relative] = { original: hash(original), patched: hash(contents) };
          return { contents, loader: 'ts', resolveDir: path.dirname(file) };
        });
        builder.onLoad({ filter: /src[/\\]agent[/\\]skills\.ts$/ }, ({ path: file }) => {
          const original = fs.readFileSync(file, 'utf8');
          const contents = replaceOnce(original, 'new URL("../../skills", import.meta.url)', 'new URL("./skills", import.meta.url)');
          overlays['src/agent/skills.ts'] = { original: hash(original), patched: hash(contents) };
          return { contents, loader: 'ts', resolveDir: path.dirname(file) };
        });
        builder.onLoad({ filter: /src[/\\]agent[/\\]repository-runner\.ts$/ }, ({ path: file }) => {
          const original = fs.readFileSync(file, 'utf8');
          const contents = boundPageExploration(requireRepositoryPlan(original));
          overlays['src/agent/repository-runner.ts'] = { original: hash(original), patched: hash(contents) };
          return { contents, loader: 'ts', resolveDir: path.dirname(file) };
        });
        builder.onLoad({ filter: /src[/\\]generation[/\\]repository-run\.ts$/ }, ({ path: file }) => {
          const original = fs.readFileSync(file, 'utf8');
          const contents = replanExpandedRefresh(original);
          overlays['src/generation/repository-run.ts'] = { original: hash(original), patched: hash(contents) };
          return { contents, loader: 'ts', resolveDir: path.dirname(file) };
        });
        builder.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'optional-devtools' }));
        builder.onLoad({ filter: /.*/, namespace: 'optional-devtools' }, () => ({ contents: 'export default undefined;', loader: 'js' }));
        builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: 'better-sqlite3', namespace: 'native-sqlite' }));
        builder.onLoad({ filter: /.*/, namespace: 'native-sqlite' }, () => ({
          contents: `import { DatabaseSync } from "node:sqlite";
            export default function Database(filename) {
              const db = new DatabaseSync(filename || ":memory:");
              db.pragma = (value) => { try { db.exec("PRAGMA " + value + ";"); } catch {} };
              db.transaction = (fn) => (...args) => {
                db.exec("BEGIN");
                try { const result = fn(...args); db.exec("COMMIT"); return result; }
                catch (error) { db.exec("ROLLBACK"); throw error; }
              };
              return db;
            }`, loader: 'js',
        }));
        builder.onLoad({ filter: /src[/\\]version\.ts$/ }, () => ({
          contents: `export const OPENWIKI_VERSION = ${JSON.stringify(pkg.version)}; export const OPENWIKI_PRODUCER_ACTOR = "openwiki/" + OPENWIKI_VERSION;`,
          loader: 'ts',
        }));
      },
    }],
  });

  const inputs = {};
  for (const input of Object.keys(result.metafile.inputs).sort()) {
    const file = path.resolve(pluginRoot, input);
    const relative = path.relative(sourceRoot, file);
    if (relative.startsWith(`src${path.sep}`) && fs.existsSync(file)) inputs[relative.split(path.sep).join('/')] = hash(fs.readFileSync(file));
  }
  for (const file of ['package.json', 'pnpm-lock.yaml']) inputs[file] = hash(fs.readFileSync(path.join(sourceRoot, file)));
  const bundle = result.outputFiles.find((file) => file.path === outfile)?.contents;
  if (!bundle) throw new Error('Bundler did not produce the native artifact');
  const revision = spawnSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
  const status = spawnSync('git', ['-C', sourceRoot, 'status', '--porcelain'], { encoding: 'utf8', timeout: 5000 });
  const receipt = {
    package: pkg.name, version: pkg.version,
    sourceHead: revision.status === 0 ? revision.stdout.trim() : null,
    sourceDirty: status.status === 0 ? Boolean(status.stdout.trim()) : null,
    esbuild: esbuild.version, builderSha256: hash(fs.readFileSync(fileURLToPath(import.meta.url))),
    overlays: Object.fromEntries(Object.entries(overlays).sort()), inputSha256: hash(JSON.stringify(inputs)), inputs,
    artifact: 'vendor/openwiki.mjs', artifactSha256: hash(bundle),
  };
  const receiptBytes = JSON.stringify(receipt, null, 2) + '\n';
  const receiptPath = path.join(vendorDir, 'build.json');
  if (check) {
    if (!fs.readFileSync(outfile).equals(Buffer.from(bundle)) || fs.readFileSync(receiptPath, 'utf8') !== receiptBytes) {
      throw new Error('Native artifact or build receipt differs from the selected source');
    }
  } else {
    const stage = fs.mkdtempSync(path.join(vendorDir, '.build-'));
    try {
      const nextBundle = path.join(stage, 'openwiki.mjs');
      const nextReceipt = path.join(stage, 'build.json');
      fs.writeFileSync(nextBundle, bundle, { mode: 0o755 });
      fs.writeFileSync(nextReceipt, receiptBytes);
      fs.renameSync(nextBundle, outfile);
      fs.renameSync(nextReceipt, receiptPath);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  return { ok: true, checked: check, sourceHead: receipt.sourceHead, sourceDirty: receipt.sourceDirty, artifactSha256: receipt.artifactSha256 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.length === 0) {
    console.log('Usage: node vendor/build.mjs --source <absolute-fork> [--esbuild <installed-module>] [--check]');
  } else {
    try {
      const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
      console.log(JSON.stringify(await build({ sourceRoot: value('--source'), esbuildPath: value('--esbuild'), check: args.includes('--check') })));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
