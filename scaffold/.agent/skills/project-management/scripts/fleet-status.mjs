#!/usr/bin/env node
/**
 * fleet-status.mjs
 *
 * Fleet-wide Project Management Monitor.
 * Scans all registered Total Recall project brains and local repositories,
 * validates 5-file project suites, measures progress, and extracts next steps.
 *
 * Usage:
 *   node ~/.agent/skills/project-management/scripts/fleet-status.mjs
 *   node ~/.agent/skills/project-management/scripts/fleet-status.mjs --json
 *   node ~/.agent/skills/project-management/scripts/fleet-status.mjs --repo <name>
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const repoFilterIdx = args.indexOf('--repo');
const repoFilter = repoFilterIdx !== -1 && args[repoFilterIdx + 1] ? args[repoFilterIdx + 1] : null;

const HOME = os.homedir();
const REGISTRY_PATH = join(HOME, '.agent/skills/total-recall/config/project-registry.json');
// Extra folders to scan come from the user, never from an assumed layout: TR_SYNC_REPOS is a path list.
const EXTRA_DIRS = String(process.env.TR_SYNC_REPOS || '').split(/[:,]/).map(dir => dir.trim()).filter(Boolean);

function getProjectRoots() {
  const roots = new Map();

  // 1. Load from Total Recall project registry
  if (existsSync(REGISTRY_PATH)) {
    try {
      const reg = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));
      if (Array.isArray(reg)) {
        for (const item of reg) {
          if (item && item.path && existsSync(item.path)) {
            roots.set(resolve(item.path), item.name || basename(item.path));
          }
        }
      }
    } catch {
      // Ignore registry read errors
    }
  }

  // 2. Scan the folders named in TR_SYNC_REPOS for other repos with docs/projects
  for (const GITHUB_DIR of EXTRA_DIRS) {
    if (!existsSync(GITHUB_DIR)) continue;
    try {
      const entries = readdirSync(GITHUB_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const full = join(GITHUB_DIR, entry.name);
          if (existsSync(join(full, 'docs/projects')) && !roots.has(full)) {
            roots.set(full, entry.name);
          }
        }
      }
    } catch {
      // Ignore unreadable folders
    }
  }

  return roots;
}

function analyzeFiveFileSuite(projectDir) {
  let files = [];
  try {
    files = readdirSync(projectDir);
  } catch {
    return null;
  }

  const auditFile = files.find(f => f.includes('AUDIT') && f.endsWith('.md')) || null;
  const prdFile = files.find(f => f.includes('PRD') && f.endsWith('.md')) || null;
  const archFile = files.find(f => f.includes('ARCHITECTURE') && f.endsWith('.md')) || null;
  const devPlanFile = files.find(f => f.includes('DEVELOPMENT_PLAN') && f.endsWith('.md')) || null;
  const trackerFile = files.find(f => f.includes('PROJECT_TRACKER') && f.endsWith('.md')) || null;

  let auditStatus = 'Missing';
  if (auditFile) {
    try {
      const content = readFileSync(join(projectDir, auditFile), 'utf8');
      const match = content.match(/Audit Status[:\s*]+([^\n\r]+)/i);
      auditStatus = match ? match[1].replace(/[*_]/g, '').trim() : 'Present';
    } catch {
      auditStatus = 'Error';
    }
  }

  let tasksTotal = 0;
  let tasksDone = 0;
  let nextTask = null;
  let currentPhase = null;
  let lastActionLog = null;

  if (trackerFile) {
    try {
      const content = readFileSync(join(projectDir, trackerFile), 'utf8');
      const lines = content.split('\n');

      const checked = lines.filter(l => /^\s*-\s*\[x\]/i.test(l));
      const unchecked = lines.filter(l => /^\s*-\s*\[[\s/]\]/.test(l));
      tasksDone = checked.length;
      tasksTotal = checked.length + unchecked.length;

      if (unchecked.length > 0) {
        nextTask = unchecked[0].replace(/^\s*-\s*\[[\s/]\]\s*/, '').trim();

        // Determine phase
        for (const line of lines) {
          if (/^#+\s/.test(line)) {
            currentPhase = line.replace(/^#+\s*/, '').trim();
          }
          if (line === unchecked[0]) break;
        }
      }

      // Extract last Action Log row
      const actionRows = lines.filter(l => l.startsWith('|') && !l.includes('---') && !l.includes('Timestamp'));
      if (actionRows.length > 0) {
        lastActionLog = actionRows[actionRows.length - 1].trim();
      }
    } catch {
      // Ignore tracker parse errors
    }
  }

  const completeSuite = Boolean(auditFile && prdFile && archFile && devPlanFile && trackerFile);

  return {
    completeSuite,
    files: {
      audit: auditFile,
      prd: prdFile,
      arch: archFile,
      devPlan: devPlanFile,
      tracker: trackerFile
    },
    auditStatus,
    tasks: {
      total: tasksTotal,
      done: tasksDone,
      percent: tasksTotal > 0 ? Math.round((tasksDone / tasksTotal) * 100) : 0,
      nextTask,
      currentPhase
    },
    lastActionLog
  };
}

function scanRepository(repoPath, repoName) {
  const docsDir = join(repoPath, 'docs/projects');
  if (!existsSync(docsDir)) {
    return { repoName, repoPath, hasProjectsDir: false, activeProjects: [], completedCount: 0 };
  }

  const inProgressDir = join(docsDir, 'in-progress');
  const completedDir = join(docsDir, 'completed');

  let completedCount = 0;
  if (existsSync(completedDir)) {
    try {
      completedCount = readdirSync(completedDir).filter(f => !f.startsWith('.')).length;
    } catch {
      completedCount = 0;
    }
  }

  const activeProjects = [];
  if (existsSync(inProgressDir)) {
    try {
      const entries = readdirSync(inProgressDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const projectDir = join(inProgressDir, entry.name);
          const suite = analyzeFiveFileSuite(projectDir);
          activeProjects.push({
            projectName: entry.name,
            projectDir,
            suite
          });
        }
      }
    } catch {
      // Ignore directory read errors
    }
  }

  return {
    repoName,
    repoPath,
    hasProjectsDir: true,
    activeProjects,
    completedCount
  };
}

function main() {
  const roots = getProjectRoots();
  const repoReports = [];

  for (const [repoPath, repoName] of roots.entries()) {
    if (repoFilter && !repoName.toLowerCase().includes(repoFilter.toLowerCase())) {
      continue;
    }
    const report = scanRepository(repoPath, repoName);
    if (report.hasProjectsDir || report.activeProjects.length > 0) {
      repoReports.push(report);
    }
  }

  repoReports.sort((a, b) => a.repoName.localeCompare(b.repoName));

  if (jsonMode) {
    console.log(JSON.stringify(repoReports, null, 2));
    return;
  }

  console.log('\n================================================================================');
  console.log('                 FLEET PROJECT MANAGEMENT STATUS REPORT');
  console.log('================================================================================\n');

  let totalActive = 0;
  let totalCompleted = 0;
  let suiteIncomplete = 0;

  for (const repo of repoReports) {
    totalActive += repo.activeProjects.length;
    totalCompleted += repo.completedCount;
    for (const proj of repo.activeProjects) {
      if (!proj.suite || !proj.suite.completeSuite) suiteIncomplete++;
    }
  }

  console.log(`  Repositories Scanned : ${repoReports.length}`);
  console.log(`  Active Projects      : ${totalActive}`);
  console.log(`  Completed Projects   : ${totalCompleted}`);
  console.log(`  Suite Completeness   : ${totalActive - suiteIncomplete}/${totalActive} active projects have complete 5-file suites\n`);
  console.log('--------------------------------------------------------------------------------\n');

  for (const repo of repoReports) {
    if (repo.activeProjects.length === 0 && repo.completedCount === 0) continue;

    console.log(`📦 \x1b[1m${repo.repoName}\x1b[0m (${repo.repoPath})`);
    if (repo.activeProjects.length === 0) {
      console.log(`   (No active projects; ${repo.completedCount} completed)\n`);
      continue;
    }

    for (const proj of repo.activeProjects) {
      const suite = proj.suite;
      const suitePills = suite ? [
        suite.files.audit ? '\x1b[32m[AUDIT]\x1b[0m' : '\x1b[31m[AUDIT ✗]\x1b[0m',
        suite.files.prd ? '\x1b[32m[PRD]\x1b[0m' : '\x1b[31m[PRD ✗]\x1b[0m',
        suite.files.arch ? '\x1b[32m[ARCH]\x1b[0m' : '\x1b[31m[ARCH ✗]\x1b[0m',
        suite.files.devPlan ? '\x1b[32m[DEV]\x1b[0m' : '\x1b[31m[DEV ✗]\x1b[0m',
        suite.files.tracker ? '\x1b[32m[TRK]\x1b[0m' : '\x1b[31m[TRK ✗]\x1b[0m'
      ].join(' ') : '\x1b[31m[NO SUITE]\x1b[0m';

      const progress = suite && suite.tasks.total > 0
        ? `${suite.tasks.done}/${suite.tasks.total} (${suite.tasks.percent}%)`
        : '0 tasks';

      console.log(`   🚀 \x1b[36m${proj.projectName}\x1b[0m — ${suitePills}`);
      console.log(`      Audit Status : ${suite ? suite.auditStatus : 'N/A'}`);
      console.log(`      Progress     : ${progress} ${suite?.tasks.currentPhase ? `[\x1b[33m${suite.tasks.currentPhase}\x1b[0m]` : ''}`);
      if (suite?.tasks.nextTask) {
        console.log(`      Next Step    : \x1b[1m👉 ${suite.tasks.nextTask}\x1b[0m`);
      } else {
        console.log(`      Next Step    : \x1b[32mAll tracked tasks checked\x1b[0m`);
      }
      if (suite?.lastActionLog) {
        console.log(`      Last Action  : ${suite.lastActionLog}`);
      }
      console.log('');
    }
  }
}

main();
