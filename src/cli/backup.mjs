/**
 * total-recall backup
 *
 * Back up the meta-skill folder (the user's brain) to:
 *   - GitHub repo (diff-based, persistent)
 *   - Encrypted/plain tarball
 *   - Obsidian vault (rsync)
 *
 * The meta-skill at .agent/skills/total-recall/ IS the brain — it contains
 * rules, knowledge, preferences, corrections, research, integrations,
 * automations, sub-skills, and scripts. Everything else is derived/runtime.
 *
 * Usage:
 *   npx total-recall backup [--output <path>] [--no-encrypt]
 *   npx total-recall backup --push-git <remote-url>
 *   npx total-recall backup --obsidian <path>
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgentDir, resolveBrainDir, parseLayerFlag } from './agent-dir.mjs';

/** The meta-skill folder — this is what gets backed up */
function getSkillDir(layer = 'auto') {
  return resolveBrainDir(layer);
}

function commandExists(cmd) {
  const r = spawnSync('which', [cmd], { stdio: 'pipe' });
  return r.status === 0;
}

function parseArgs(args) {
  // Parse layer flag first
  const { layer, remainingArgs } = parseLayerFlag(args);
  const opts = { output: null, encrypt: true, pushGit: null, obsidian: null, install: false, help: false, layer };
  for (let i = 0; i < remainingArgs.length; i++) {
    switch (remainingArgs[i]) {
      case '--output':
      case '-o':
        opts.output = remainingArgs[++i];
        break;
      case '--no-encrypt':
        opts.encrypt = false;
        break;
      case '--push-git':
        opts.pushGit = remainingArgs[++i];
        break;
      case '--obsidian':
        opts.obsidian = remainingArgs[++i];
        break;
      case '--install':
        opts.install = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
    }
  }
  return opts;
}

/**
 * The backup repo's git directory lives OUTSIDE the project tree, under
 * ~/.agent/brain-backups. A `.git` inside `<project>/.agent/skills/total-recall`
 * makes the project repo see an embedded repository: `git add -A` records it as a
 * gitlink (mode 160000) with no .gitmodules, which cannot be cloned back.
 */
export function brainGitDir(skillDir) {
  const abs = path.resolve(skillDir);
  const owner = path.basename(path.resolve(abs, '..', '..', '..')) || 'brain';
  const tag = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 8);
  return path.join(os.homedir(), '.agent', 'brain-backups', `${owner}-${tag}.git`);
}

function git(cwd, ...gitArgs) {
  const env = { ...process.env, GIT_DIR: brainGitDir(cwd), GIT_WORK_TREE: path.resolve(cwd) };
  const result = spawnSync('git', gitArgs, { cwd, env, stdio: 'pipe' });
  return {
    ok: result.status === 0,
    stdout: result.stdout?.toString().trim() || '',
    stderr: result.stderr?.toString().trim() || '',
  };
}

/**
 * Move a legacy in-tree `<brain>/.git` to the external git dir, and keep the
 * enclosing project repo from absorbing the brain directory. Idempotent.
 */
export function adoptExternalGitDir(skillDir) {
  const inTree = path.join(skillDir, '.git');
  const external = brainGitDir(skillDir);
  let moved = false;
  if (fs.existsSync(inTree) && fs.statSync(inTree).isDirectory() && !fs.existsSync(external)) {
    fs.mkdirSync(path.dirname(external), { recursive: true });
    try {
      fs.renameSync(inTree, external);
    } catch {
      fs.cpSync(inTree, external, { recursive: true });
      fs.rmSync(inTree, { recursive: true, force: true });
    }
    spawnSync('git', ['--git-dir', external, 'config', 'core.worktree', path.resolve(skillDir)], { stdio: 'pipe' });
    moved = true;
  }
  if (fs.existsSync(external) && !fs.existsSync(inTree)) excludeFromParentRepo(skillDir);
  return moved;
}

/** Add the brain dir to the enclosing repo's local exclude unless that repo tracks it on purpose. */
function excludeFromParentRepo(skillDir) {
  try {
    const top = spawnSync('git', ['-C', skillDir, 'rev-parse', '--show-toplevel'], { stdio: 'pipe' });
    if (top.status !== 0) return;
    const root = top.stdout.toString().trim();
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(skillDir)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return;
    const tracked = spawnSync('git', ['-C', root, 'ls-files', '-s', '--', rel], { stdio: 'pipe' }).stdout.toString().trim();
    if (/^160000 /.test(tracked) && !tracked.includes('\n')) {
      // A stale gitlink (embedded repo with no .gitmodules) cannot be cloned back: unstage it.
      spawnSync('git', ['-C', root, 'rm', '--cached', '-f', '-q', '--', rel], { stdio: 'pipe' });
    } else if (tracked) {
      return; // the project repo versions its brain files itself
    }
    const excludePath = path.join(root, '.git', 'info', 'exclude');
    try {
      const entry = `/${rel}/`;
      const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      if (!current.split('\n').includes(entry)) {
        fs.mkdirSync(path.dirname(excludePath), { recursive: true });
        fs.appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
      }
    } catch { /* parent exclude is best effort */ }
  } catch { /* best effort: never fail a backup over the parent's exclude file */ }
}

/** The configured backup folder (`total-recall config set backup_dir <path> --global`), or null. */
export async function configuredBackupDir(env = process.env) {
  if (env.TR_BACKUP_DIR) return path.resolve(env.TR_BACKUP_DIR);
  try {
    const { readConfigValue } = await import('./config.mjs');
    const value = readConfigValue('backup_dir', 'global');
    return typeof value === 'string' && value.trim() ? path.resolve(value.replace(/^~(?=$|\/)/, os.homedir())) : null;
  } catch { return null; }
}

/** The device of a path, or of its nearest existing parent for a file not yet written. */
function deviceOf(target) {
  let dir = path.resolve(target);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return fs.statSync(dir).dev;
}

/**
 * Where a tarball goes. With a backup folder configured, backups never land on the drive that
 * holds the home folder: a backup on the disk it protects fails with that disk, and filled it
 * (two 1.1 GB brain backups on a Mac mini with 4 GB free, 2026-11-29). Without one configured,
 * the home folder stays the default, so a machine with a single disk still backs up.
 */
export function resolveBackupOutput({ output, encrypt, backupDir, home = os.homedir(), now = new Date(), deviceFn = deviceOf }) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const target = output ? path.resolve(output)
    : path.join(backupDir || home, `total-recall-backup-${stamp}${encrypt ? '.tar.gz.gpg' : '.tar.gz'}`);
  if (backupDir) {
    if (!fs.existsSync(backupDir)) throw new Error(`The backup folder ${backupDir} is not available (is its drive connected?). Nothing was written.`);
    if (deviceFn(target) === deviceFn(home)) {
      throw new Error(`Backups go to ${backupDir}, not the drive that holds ${home}. Choose a destination there, or change backup_dir.`);
    }
  }
  return target;
}

function shellDoubleQuote(value) {
  return `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
}

function printHelp() {
  console.log(`
  total-recall backup — Back up the meta-skill (your brain)

  Usage: total-recall backup [options]

  Options:
    --output, -o <path>    Destination archive path (tarball mode). Default: backup_dir, else home.
                           With backup_dir set (config set backup_dir <path> --global, or
                           TR_BACKUP_DIR), a destination on the home folder's drive is refused.
    --no-encrypt           Write a plain .tar.gz archive (default: gpg-encrypted)
    --push-git <remote>    Commit brain to a git remote (persistent, diff-based)
                           e.g. git@github.com:you/total-recall-brain.git
                           Initialises the skill folder as a git repo on first run.
    --obsidian <path>      Rsync brain snapshot into an Obsidian vault folder.
                           e.g. ~/Documents/Obsidian Vault
                           Creates/updates "Total Recall/" inside that vault.
                           Pair with Obsidian Sync or iCloud for cloud backup.
    --help, -h             Show this help

  What gets backed up:
    .agent/skills/total-recall/   — The meta-skill (rules, knowledge, skills,
                                    integrations, automations, scripts)

  What does NOT get backed up (runtime/derived, can be regenerated):
    memory-derived/               — Embeddings, indexes (inside the brain, but regenerable)
    sessions/                     — Conversation logs (inside the brain, ingested from IDEs)

  Scheduling:
    Add --backup-repo <remote> to "total-recall deploy" to install a
    daily backup job (cron on Linux, launchd on macOS).
    Add --backup-obsidian <path> to install a daily Obsidian rsync job.
`);
}

function ensureBrainGitignore(SKILL_DIR) {
  const gitignorePath = path.join(SKILL_DIR, '.gitignore');
  const entries = [
    'memory-derived/', 'sessions/', '*.backup', 'logs/', 'node_modules/',
    'memory-vault/.events/', 'browser-profile/', '.snapshots/', 'daemon.pid',
  ];
  let existing = '';
  if (fs.existsSync(gitignorePath)) existing = fs.readFileSync(gitignorePath, 'utf8');
  const missing = entries.filter((e) => !existing.split('\n').some((l) => l.trim() === e));
  if (missing.length === 0) return 0;
  fs.appendFileSync(
    gitignorePath,
    '\n# Auto-added by total-recall backup — runtime/derived/sensitive, never versioned\n'
      + missing.join('\n') + '\n',
  );
  console.error(`  \u2705 .gitignore: added ${missing.length} protected entr${missing.length === 1 ? 'y' : 'ies'}`);
  // Anything already tracked must also be untracked, or the ignore is inert.
  for (const e of missing) {
    const tracked = git(SKILL_DIR, 'ls-files', e.replace(/\/$/, ''));
    if (tracked.ok && tracked.stdout) {
      git(SKILL_DIR, 'rm', '-r', '--cached', '-f', '-q', e.replace(/\/$/, ''));
      console.error(`  \u2705 untracked ${e} (kept on disk)`);
    }
  }
  return missing.length;
}

async function pushGitBackup(remote, layer = 'auto') {
  const SKILL_DIR = getSkillDir(layer);
  if (!commandExists('git')) {
    console.error('  ❌ git not found — cannot push backup');
    process.exit(1);
  }

  if (!fs.existsSync(SKILL_DIR)) {
    console.error(`  ❌ Meta-skill not found: ${SKILL_DIR}`);
    console.error('  Run: npx total-recall init');
    process.exit(1);
  }

  // A brain is memory, not runtime state. Three classes of file have each
  // broken a real backup by being versioned:
  //   memory-vault/.events/  append-only logs; default.jsonl reached 306MB and
  //                          GitHub hard-rejects >100MB, silently killing every
  //                          global backup for 5 weeks (2026-07-14 -> 08-19).
  //   browser-profile/       the rotation Chromium profile — live Stripe/GitHub
  //                          cookies and Login Data. Was tracked and one
  //                          successful push from landing on GitHub.
  //   .snapshots/            ~46MB vault tarballs stored inside the vault.
  // Enforced on every push, not just --install, so brains created before this
  // rule are corrected on their next backup.
  ensureBrainGitignore(SKILL_DIR);

  // Initialise the skill folder as a git repo if needed. The git dir lives outside
  // the project tree; a legacy in-tree .git is moved there first.
  adoptExternalGitDir(SKILL_DIR);
  const gitDir = brainGitDir(SKILL_DIR);
  if (!fs.existsSync(gitDir)) {
    console.error(`  🔧 Initialising git repo in ${SKILL_DIR}`);
    const init = git(SKILL_DIR, 'init', '-b', 'main');
    if (!init.ok) {
      git(SKILL_DIR, 'init');
      git(SKILL_DIR, 'checkout', '-b', 'main');
    }
    excludeFromParentRepo(SKILL_DIR);
  }

  // Resolve the remote: if the argument is an existing remote name, use its URL.
  // Otherwise treat it as a URL and configure the 'backup' remote to point there.
  const remoteCheck = git(SKILL_DIR, 'remote', 'get-url', remote);
  if (remoteCheck.ok) {
    // Argument is an existing remote name — use it as-is, don't overwrite
    console.error(`  🔗 Using existing remote "${remote}" → ${remoteCheck.stdout}`);
  } else if (remote.includes('/') || remote.includes(':')) {
    // Argument looks like a URL — add or update the 'backup' remote
    const backupCheck = git(SKILL_DIR, 'remote', 'get-url', 'backup');
    if (!backupCheck.ok) {
      git(SKILL_DIR, 'remote', 'add', 'backup', remote);
      console.error(`  🔗 Remote "backup" added → ${remote}`);
    } else if (backupCheck.stdout !== remote) {
      git(SKILL_DIR, 'remote', 'set-url', 'backup', remote);
      console.error(`  🔗 Remote "backup" updated → ${remote}`);
    }
    // Push to the 'backup' remote name, not the raw URL
    remote = 'backup';
  } else {
    console.error(`  ❌ "${remote}" is not a configured git remote and doesn't look like a URL.`);
    console.error('  Use a remote name (e.g. "backup") or a full URL (e.g. "https://github.com/user/repo.git")');
    process.exit(1);
  }

  // Stage all changes
  git(SKILL_DIR, 'add', '-A');
  const status = git(SKILL_DIR, 'status', '--porcelain');
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);

  if (!status.stdout) {
    // A clean working tree does NOT mean the remote is current. Two scheduled
    // jobs pointing the shared "backup" remote at different URLs is enough to
    // break this: whichever ran second re-pointed the remote, found the tree
    // clean, and returned "nothing to push" — so that destination silently
    // froze for months while every run reported success. Only skip when the
    // remote actually has our HEAD.
    const head = git(SKILL_DIR, 'rev-parse', 'HEAD');
    const localSha = head.ok ? (head.stdout || '').trim() : '';
    const remoteHead = git(SKILL_DIR, 'ls-remote', remote, 'main');
    const remoteSha = remoteHead.ok ? (remoteHead.stdout || '').split(/\s+/)[0] : '';
    // No local commit to compare, or the remote already has it: genuinely
    // nothing to do. Only a KNOWN mismatch justifies pushing a clean tree.
    if (!localSha || remoteSha === localSha) {
      console.error(`  ✅ Brain unchanged — nothing to push (${stamp})`);
      return;
    }
    if (remoteSha) {
      console.error(`  📤 Working tree clean but ${remote} is behind — pushing existing commits...`);
      const p = git(SKILL_DIR, 'push', remote, 'HEAD:main');
      if (p.ok) console.error(`  ✅ Brain pushed to backup (${stamp})`);
      else console.error(`  ❌ Push failed: ${p.stderr || p.stdout}`);
      return;
    }
    console.error(`  ✅ Brain unchanged — nothing to push (${stamp})`);
    return;
  }

  // Commit (fall back to embedded identity if git config is missing)
  let commit = git(SKILL_DIR, 'commit', '-m', `backup: ${stamp}`);
  if (!commit.ok) {
    commit = git(SKILL_DIR, '-c', 'user.email=backup@total-recall', '-c', 'user.name=Total Recall', 'commit', '-m', `backup: ${stamp}`);
    if (!commit.ok) {
      console.error(`  ❌ Commit failed: ${commit.stderr}`);
      process.exit(1);
    }
  }

  // Push (use --force-with-lease to guard against diverged history)
  console.error(`  📤 Pushing brain to ${remote}...`);
  let push = git(SKILL_DIR, 'push', 'backup', 'HEAD:main', '--force-with-lease');
  if (!push.ok) {
    push = git(SKILL_DIR, 'push', 'backup', 'HEAD:main', '--force');
    if (!push.ok) {
      console.error(`  ❌ Push failed: ${push.stderr}`);
      process.exit(1);
    }
  }
  console.error(`  ✅ Brain pushed to ${remote} (${stamp})`);
}

function obsidianBackup(vaultPath, layer = 'auto') {
  const SKILL_DIR = getSkillDir(layer);
  if (!commandExists('rsync')) {
    console.error('  ❌ rsync not found — install it or use --push-git instead');
    process.exit(1);
  }

  if (!fs.existsSync(SKILL_DIR)) {
    console.error(`  ❌ Meta-skill not found: ${SKILL_DIR}`);
    process.exit(1);
  }

  const expanded = vaultPath.startsWith('~')
    ? path.join(os.homedir(), vaultPath.slice(1))
    : vaultPath;

  if (!fs.existsSync(expanded)) {
    console.error(`  ❌ Obsidian vault not found: ${expanded}`);
    process.exit(1);
  }

  const dest = path.join(expanded, 'Total Recall');
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);

  // Remove stale symlinks (e.g. from a prior install that used the wrong path)
  // so rsync can create the real directory
  try {
    const stat = fs.lstatSync(dest);
    if (stat.isSymbolicLink()) {
      console.error(`  ⚠️  Removing stale symlink at ${dest}`);
      fs.unlinkSync(dest);
    }
  } catch {
    // dest doesn't exist yet — that's fine
  }

  console.error(`  📓 Syncing brain → ${dest} (${stamp})`);

  // rsync with delete so removed files don't linger in Obsidian
  const result = spawnSync(
    'rsync',
    ['-a', '--delete', '--exclude=.git', SKILL_DIR + '/', dest + '/'],
    { stdio: 'inherit' }
  );

  if (result.status !== 0) {
    console.error(`  ❌ rsync failed (exit ${result.status})`);
    process.exit(result.status || 1);
  }
  console.error(`  ✅ Brain synced to Obsidian (${stamp})`);
}

/**
 * --install: Full automatic backup setup.
 *   1. Creates a private GitHub repo via `gh` CLI
 *   2. Writes .gitignore for derived/cache files
 *   3. Inits git, does first push
 *   4. Installs a daily launchd plist (macOS) or cron job (Linux)
 */
async function installBackup(layer = 'auto') {
  const SKILL_DIR = getSkillDir(layer);
  if (!fs.existsSync(SKILL_DIR)) {
    console.error(`  ❌ Meta-skill not found: ${SKILL_DIR}`);
    console.error('  Run: npx total-recall init');
    process.exit(1);
  }

  if (!commandExists('gh')) {
    console.error('  ❌ GitHub CLI (gh) not found. Install: brew install gh');
    process.exit(1);
  }

  // Determine a repo name from the project directory
  const projectDir = process.cwd();
  const projectName = path.basename(projectDir).replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase();
  const isGlobal = SKILL_DIR.startsWith(os.homedir() + '/.agent');
  const repoName = isGlobal ? 'global-brain-backup' : `${projectName}-brain-backup`;

  // Get GitHub username
  const whoami = spawnSync('gh', ['api', 'user', '--jq', '.login'], { stdio: 'pipe' });
  if (whoami.status !== 0) {
    console.error('  ❌ Not authenticated with GitHub CLI. Run: gh auth login');
    process.exit(1);
  }
  const ghUser = whoami.stdout.toString().trim();
  const remoteUrl = `git@github.com:${ghUser}/${repoName}.git`;

  console.error(`\n  🧠 Installing automatic backup for brain at:`);
  console.error(`     ${SKILL_DIR}`);
  console.error(`     → ${ghUser}/${repoName} (private)\n`);

  // 1. Create GitHub repo (skip if exists)
  const checkRepo = spawnSync('gh', ['repo', 'view', `${ghUser}/${repoName}`, '--json', 'name'], { stdio: 'pipe' });
  if (checkRepo.status !== 0) {
    console.error('  📦 Creating private GitHub repo...');
    const create = spawnSync('gh', ['repo', 'create', `${ghUser}/${repoName}`, '--private', '--description', `Auto-backup: ${isGlobal ? 'Global brain (identity layer)' : projectName + ' project brain'}`], { stdio: 'pipe' });
    if (create.status !== 0) {
      console.error(`  ❌ Failed to create repo: ${create.stderr?.toString()}`);
      process.exit(1);
    }
    console.error(`  ✅ Created ${ghUser}/${repoName}`);
  } else {
    console.error(`  ✅ Repo ${ghUser}/${repoName} already exists`);
  }

  // 2. Write .gitignore for derived/cache files
  const gitignorePath = path.join(SKILL_DIR, '.gitignore');
  const gitignoreEntries = ['memory-derived/', 'sessions/', '*.backup', 'logs/', 'node_modules/'];
  let existingIgnore = '';
  if (fs.existsSync(gitignorePath)) {
    existingIgnore = fs.readFileSync(gitignorePath, 'utf8');
  }
  const missing = gitignoreEntries.filter(e => !existingIgnore.includes(e));
  if (missing.length > 0) {
    fs.appendFileSync(gitignorePath, '\n# Auto-added by total-recall backup --install\n' + missing.join('\n') + '\n');
    console.error(`  ✅ Updated .gitignore (added ${missing.length} entries)`);
  }

  // 3. Init git + first push
  await pushGitBackup(remoteUrl, layer);

  // 4. Install scheduled backup
  const platform = os.platform();
  const nodeBin = process.execPath;
  const trBin = path.join(path.dirname(nodeBin), 'total-recall');
  const label = isGlobal ? 'com.totalrecall.backup.global' : `com.totalrecall.backup.${projectName}`;

  if (platform === 'darwin') {
    // macOS: launchd plist
    const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    fs.mkdirSync(plistDir, { recursive: true });
    const logName = isGlobal ? 'backup-global.log' : `backup-${projectName}.log`;
    const logsDir = path.join(os.homedir(), '.agent', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    // Stagger times: global=2:30, projects get 2:00 + hash-based offset
    const minute = isGlobal ? 30 : (projectName.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % 30);

    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${trBin}</string>
    <string>backup</string>
    <string>--push-git</string>
    <string>${remoteUrl}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${projectDir}</string>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>2</integer>
    <key>Minute</key>
    <integer>${minute}</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${os.homedir()}</string>
    <key>PATH</key>
    <string>${path.dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${path.join(logsDir, logName)}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logsDir, logName)}</string>
  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>`;

    const plistPath = path.join(plistDir, `${label}.plist`);
    fs.writeFileSync(plistPath, plist);

    // Unload if exists, then load
    spawnSync('launchctl', ['remove', label], { stdio: 'pipe' });
    const load = spawnSync('launchctl', ['load', '-w', plistPath], { stdio: 'pipe' });
    if (load.status === 0) {
      console.error(`  ✅ Installed daily backup (2:${String(minute).padStart(2, '0')} AM)`);
    } else {
      console.error(`  ⚠️  launchctl load returned ${load.status} — plist saved, may need manual load`);
    }

  } else if (platform === 'linux') {
    // Linux: cron job
    const cronLine = `0 2 * * * ${nodeBin} ${trBin} backup --push-git ${remoteUrl} >> ${path.join(os.homedir(), '.agent', 'logs', 'backup.log')} 2>&1`;
    const existing = spawnSync('crontab', ['-l'], { stdio: 'pipe' });
    const currentCron = existing.stdout?.toString() || '';
    if (!currentCron.includes(repoName)) {
      const newCron = currentCron.trimEnd() + '\n' + cronLine + '\n';
      const install = spawnSync('crontab', ['-'], { input: newCron, stdio: 'pipe' });
      if (install.status === 0) {
        console.error('  ✅ Installed daily cron job (2:00 AM)');
      } else {
        console.error('  ⚠️  Could not install cron job — add manually:');
        console.error(`     ${cronLine}`);
      }
    } else {
      console.error('  ✅ Cron job already exists');
    }
  }

  console.error(`\n  🎉 Backup fully installed!`);
  console.error(`     Repo:     github.com/${ghUser}/${repoName}`);
  console.error(`     Schedule: Daily at 2:${platform === 'darwin' ? 'XX' : '00'} AM`);
  console.error(`     Manual:   total-recall backup --push-git ${remoteUrl}`);
}

export default async function backup(args) {
  const opts = parseArgs(args);
  const SKILL_DIR = getSkillDir(opts.layer);
  if (opts.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(SKILL_DIR)) {
    console.error(`  ❌ Meta-skill not found: ${SKILL_DIR}`);
    console.error('  Run: npx total-recall init');
    process.exit(1);
  }

  // Install mode: full automatic setup
  if (opts.install) {
    await installBackup(opts.layer);
    return;
  }

  // Git-push mode: persistent diff-based backup
  if (opts.pushGit) {
    await pushGitBackup(opts.pushGit, opts.layer);
    return;
  }

  // Obsidian rsync mode
  if (opts.obsidian) {
    obsidianBackup(opts.obsidian, opts.layer);
    return;
  }

  // Tarball mode: back up the meta-skill folder
  let output;
  try { output = resolveBackupOutput({ output: opts.output, encrypt: opts.encrypt, backupDir: await configuredBackupDir() }); }
  catch (error) { console.error(`  ❌ ${error.message}`); process.exit(1); }
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const parentDir = path.dirname(SKILL_DIR);
  const skillBase = path.basename(SKILL_DIR);

  let command;
  if (opts.encrypt) {
    if (!commandExists('gpg')) {
      console.error('  ❌ gpg not found; use --no-encrypt or install gpg');
      process.exit(1);
    }
    command = [
      'tar -czf -',
      '-C', shellDoubleQuote(parentDir),
      shellDoubleQuote(skillBase),
      '|',
      'gpg --symmetric --cipher-algo AES256 --output',
      shellDoubleQuote(output)
    ].join(' ');
  } else {
    command = [
      'tar -czf', shellDoubleQuote(output),
      '-C', shellDoubleQuote(parentDir),
      shellDoubleQuote(skillBase)
    ].join(' ');
  }

  console.error(`  📦 Creating backup: ${output}`);
  const result = spawnSync('sh', ['-c', command], { stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`  ❌ Backup failed (exit ${result.status})`);
    process.exit(result.status || 1);
  }

  const stat = fs.statSync(output);
  console.error(`  ✅ Backup complete (${stat.size} bytes)`);
}
