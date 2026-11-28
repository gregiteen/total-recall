import fs from 'node:fs';
import path from 'node:path';

const HELP = [
  'Usage: total-recall connect dot --from <file.md> --out <new-file.md> [--json]',
  '',
  'Create a local copy of explicitly selected project Markdown for a manual Dot handoff.',
  'Run from the project directory. Use a regular AGENTS.md or reviewed Markdown.',
  'Review the copy before sharing it. Use the same command on a saved, reviewed reply.',
].join('\n');

const runtimeNames = new Set(['instructions.md', 'vault', 'memory-vault', 'memory-derived', 'node_modules']);

function projectMarkdown(root, value, writing = false) {
  if (!value || path.isAbsolute(value) || path.win32.isAbsolute(value) || !/\.md$/i.test(value)) {
    throw new Error('Select a project-relative Markdown path.');
  }
  const parts = value.split(/[\\/]/).filter((part) => part !== '.' && part !== '');
  if (!parts.length || parts.some((part) => part.startsWith('.') || runtimeNames.has(part.toLowerCase()))) {
    throw new Error('Use authored project Markdown outside hidden or runtime paths.');
  }

  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const last = index === parts.length - 1;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (writing && last) {
      if (stat) throw new Error('The output already exists. Select a new file.');
    } else if (!stat || (last ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error('Use an existing regular file and directory path, without symlinks.');
    }
  }
  return current;
}

export default function dotHandoff(args, root = process.cwd()) {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }

  const options = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!['--from', '--out', '--json'].includes(flag) || options.has(flag)) {
      throw new Error('Use --from, --out and optional --json. See: total-recall connect dot --help');
    }
    const value = flag === '--json' || args[++i];
    if (!value || (typeof value === 'string' && value.startsWith('--'))) {
      throw new Error('Both --from and --out need a Markdown path.');
    }
    options.set(flag, value);
  }

  const source = projectMarkdown(root, options.get('--from'));
  const output = projectMarkdown(root, options.get('--out'), true);
  try {
    fs.copyFileSync(source, output, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('The output already exists. Select a new file.');
    throw new Error('Could not create the local handoff file.');
  }

  const result = { ok: true, client: 'dot', mode: 'manual', output: path.relative(root, output) };
  console.log(options.has('--json') ? JSON.stringify(result) : 'Prepared local Markdown: ' + result.output);
}
