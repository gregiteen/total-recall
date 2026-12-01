import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import matter from './frontmatter.mjs';

/**
 * Composable commands as an instruction-surface projection.
 *
 * Every compile rewrites the "Composable Commands" section from the command
 * files themselves, so the surface always lists exactly the verbs that exist —
 * one line each, never duplicated, gone when the file is removed. Files are
 * parsed statically: compiling must never execute command code.
 */

export const COMPOSED_COMMAND_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_DESCRIPTION = 180;

export function commandNameAllowed(name, names) {
  return names === undefined || (Array.isArray(names) ? names.includes(name) : names.has(name));
}

/** Static scope metadata shared by catalogs and instruction projections. */
export function commandScopeDirectories(projectRoot, agentDir, { projectAgentDir = path.join(projectRoot, '.agent') } = {}) {
  const dirs = projectAgentDir ? [{ scope: 'project', dir: path.join(projectAgentDir, 'commands') }] : [];
  let projectId;
  try { if (projectAgentDir) projectId = JSON.parse(fs.readFileSync(path.join(projectAgentDir, 'skills/total-recall/config/brain.json'), 'utf8')).project_id; } catch {}
  const groups = path.join(agentDir, 'skills/total-recall/groups');
  if (typeof projectId === 'string' && projectId) {
    let files = [];
    try { files = fs.readdirSync(groups).filter(file => file.endsWith('.md')).sort(); } catch {}
    for (const file of files) {
      const id = file.slice(0, -3);
      if (!COMPOSED_COMMAND_NAME.test(id)) continue;
      const record = matter(fs.readFileSync(path.join(groups, file), 'utf8')).data;
      if (Array.isArray(record.members) && record.members.includes(projectId)) dirs.push({ scope: 'group', dir: path.join(agentDir, 'commands/groups', id) });
    }
  }
  dirs.push({ scope: 'global', dir: path.join(agentDir, 'commands') });
  return dirs;
}

function firstSentence(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const sentence = clean.match(/^(.{12,}?[.!?])(\s|$)/)?.[1];
  if (sentence && sentence.length <= MAX_DESCRIPTION) return sentence;
  if (clean.length <= MAX_DESCRIPTION) return clean;
  const cut = clean.slice(0, MAX_DESCRIPTION);
  const stop = cut.lastIndexOf('. ');
  return stop > 60 ? cut.slice(0, stop + 1) : `${cut.trimEnd()}…`;
}

/** Read description and risk from a command file without importing it. */
export function describeCommandFile(source, name) {
  const tag = (key) => source.match(new RegExp(`^\\s*//\\s*@${key}\\s+(.+)$`, 'm'))?.[1].trim() || null;
  let description = tag('description');
  const risk = tag('risk');

  // Plugin-generated wrappers carry `const description = "<json string>";`
  if (!description) {
    const literal = source.match(/^const description = ("(?:[^"\\]|\\.)*");$/m)?.[1];
    if (literal) { try { description = JSON.parse(literal) || null; } catch { /* ignore */ } }
  }

  // Hand-written files: `// Custom CLI command: <name> — <description>` header,
  // possibly continued on the following comment lines.
  if (!description) {
    const lines = source.split('\n');
    const i = lines.findIndex((l) => new RegExp(`^//.*CLI command: ${name}\\s+[—–-]\\s+`).test(l));
    if (i !== -1) {
      const parts = [lines[i].replace(/^.*?CLI command: \S+\s+[—–-]\s+/, '')];
      for (let j = i + 1; j < lines.length && lines[j].startsWith('//'); j++) parts.push(lines[j].replace(/^\/\/\s?/, ''));
      description = parts.join(' ');
    }
  }

  // Inline commands: the leading comment block of the run() body. A first line
  // that is a usage string (`total-recall <name> …`) is skipped.
  if (!description) {
    const body = source.split(/export async function run\([^)]*\)\s*\{/)[1] || '';
    const comments = [];
    for (const line of body.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('const args = Array.isArray(argv)')) continue;
      if (!t.startsWith('//')) break;
      comments.push(t.replace(/^\/\/\s?/, ''));
    }
    const prose = comments.filter((c) => !c.startsWith(`total-recall ${name}`) && !c.startsWith('@'));
    if (prose.length) description = prose.join(' ');
  }

  return { description: description ? firstSentence(description) : null, risk };
}

/**
 * List commands from the given scope directories. Earlier dirs win on a name
 * clash (the dispatcher resolves project before global), and the shadowed
 * entry is reported so the surface can say so.
 */
export function listSurfaceCommands(dirs = []) {
  const seen = new Map();
  const out = [];
  const visited = new Set();
  for (const { scope, dir, names } of dirs) {
    if (!dir) continue;
    const real = path.resolve(dir);
    const key = JSON.stringify([real, names === undefined ? null : [...new Set(names)].sort()]);
    if (visited.has(key)) continue;
    visited.add(key);
    let files = [];
    try { files = fs.readdirSync(real).filter((f) => f.endsWith('.mjs')).sort(); } catch { continue; }
    for (const file of files) {
      const name = file.slice(0, -4);
      if (!COMPOSED_COMMAND_NAME.test(name) || !commandNameAllowed(name, names)) continue;
      const full = path.join(real, file);
      let source = '';
      try {
        if (!fs.statSync(full).isFile()) continue;
        source = fs.readFileSync(full, 'utf8');
      } catch { continue; }
      if (seen.has(name)) { seen.get(name).shadows.push(scope); continue; }
      const entry = { name, scope, ...describeCommandFile(source, name), shadows: [] };
      seen.set(name, entry);
      out.push(entry);
    }
  }
  return out;
}

export function buildCommandsSection(entries = []) {
  const registration = 'Register reusable procedures with `total-recall composable-cli create <name> "<code>" --description "<when to use>"`. Use `total-recall automations schedule` for recurring execution.';
  if (!entries.length) {
    return `\n\n## Composable Commands\n\n${registration}`;
  }
  const lines = entries.map((c) => {
    const flags = [c.scope, c.risk ? `risk: ${c.risk}` : null, c.shadows.length ? `shadows ${c.shadows.join(', ')}` : null].filter(Boolean).join('; ');
    return `- \`npx total-recall ${c.name}\` (${flags})${c.description ? ` — ${c.description}` : ''}`;
  });
  return `\n\n## Composable Commands\n\nRun \`total-recall <name> --help\` to inspect a command's usage. ${registration}\n\n${lines.join('\n')}`;
}

/** Hash of every file that feeds the surface besides the vault (commands, skills). */
export function surfaceInputsHash({ commandDirs = [], skillsDir } = {}) {
  const hash = crypto.createHash('sha256');
  const add = (file) => {
    try { const s = fs.statSync(file); hash.update(`${file}:${s.mtimeMs}:${s.size}\n`); } catch { /* missing */ }
  };
  for (const { dir } of commandDirs) {
    if (!dir) continue;
    try { fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort().forEach((f) => add(path.join(dir, f))); } catch { /* none */ }
    hash.update(`dir:${dir}\n`);
  }
  if (skillsDir) {
    const references = (dir) => {
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const file = path.join(dir, entry.name);
          if (entry.isFile()) add(file);
          else if (entry.isDirectory()) references(file);
        }
      } catch { /* no references */ }
    };
    try { fs.readdirSync(skillsDir).sort().forEach((e) => {
      add(path.join(skillsDir, e, 'SKILL.md'));
      references(path.join(skillsDir, e, 'references'));
    }); } catch { /* none */ }
  }
  return hash.digest('hex');
}
