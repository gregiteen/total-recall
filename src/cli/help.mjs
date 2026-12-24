/**
 * total-recall help
 *
 * Interactive local offline help system.
 * Queries local specifications, SSSS layout, and command reference files.
 *
 * Usage:
 *   npx total-recall help <command|topic>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.join(__dirname, '..', '..');

export default async function run(argv) {
  const args = argv || [];
  if (args.includes('--language')) {
    const { queryCliLanguage } = await import('../core/cli-language.mjs');
    const query = args.filter(arg => !['--language', '--semantic', '--adaptive', '--json', '-j'].includes(arg)).join(' ');
    const result = await queryCliLanguage(query, { semantic: args.includes('--semantic'), adaptive: args.includes('--adaptive') });
    if (args.includes('--json') || args.includes('-j')) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('Language discovery (preview only): ' + result.status + ' — ' + result.reason);
      for (const m of result.matches) console.log('  ' + m.verb + ' [' + m.effect + '] — ' + m.description);
    }
    return;
  }
  if (args.includes('--decide')) {
    const query = args.filter(arg => !['--decide', '--json', '-j'].includes(arg)).join(' ').trim();
    const isJson = args.includes('--json') || args.includes('-j');
    const { shortlistActions, predictNextAction } = await import('../core/action-predictor.mjs');
    const { globalBrainDirFor } = await import('../core/brain-registry.mjs');
    const { pathToFileURL } = await import('node:url');
    const brain = globalBrainDirFor();
    let payload = null;
    try {
      const pluginDir = path.join(brain, 'plugins', 'decision');
      const client = await import(pathToFileURL(path.join(pluginDir, 'src', 'client.mjs')).href);
      const auth = await import(pathToFileURL(path.join(pluginDir, 'auth-client.mjs')).href);
      const apiKey = auth.readAuthSecret('OPENROUTER_API_KEY');
      if (apiKey) {
        const res = await predictNextAction(query, {
          apiKey,
          requestDecision: client.requestDecision,
          derivedDir: path.join(brain, 'memory-derived'),
          projectRoot: process.cwd(),
          model: client.DEFAULT_MODEL,
          endpoint: client.DEFAULT_ENDPOINT,
          timeoutMs: 3000,
        });
        if (res?.ok) payload = { mode: 'decision', ...res };
      }
    } catch { /* fall through to local semantic shortlist */ }
    if (!payload) {
      const candidates = await shortlistActions(query, { derivedDir: path.join(brain, 'memory-derived'), projectRoot: process.cwd(), limit: 6 });
      payload = { mode: 'semantic-shortlist', ok: candidates.length > 0, intent: query, action: candidates[0] || null, alternatives: candidates.slice(1) };
    }
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else if (payload.action) {
      const conf = typeof payload.confidence === 'number' ? ` (confidence ${(payload.confidence * 100).toFixed(0)}%)` : '';
      console.log(`Predicted command [${payload.mode}]${conf}:\n  ${payload.action.usage || payload.action.verb}\n  ${payload.action.description || ''}`);
      if (payload.alternatives?.length) {
        console.log('\nAlternatives:');
        for (const a of payload.alternatives.slice(0, 4)) console.log(`  • ${a.verb} — ${String(a.description || '').split('\n')[0]}`);
      }
    } else {
      console.log(`No confident command matched "${query}" (${payload.reason || 'no-match'}).`);
    }
    return;
  }
  const requestedTopic = args.filter(arg => !arg.startsWith('-')).join(' ').trim().toLowerCase() || null;
  const topic = ({ 'startup-check': 'startup' })[requestedTopic] || requestedTopic;
  const isJson = args.includes('--json') || args.includes('-j');

  const cliRefPath = path.join(ROOT, 'docs', 'reference', 'cli-reference.md');
  const ssssPath = path.join(ROOT, 'docs', 'SSSS.md');
  const archPath = path.join(ROOT, 'docs', 'ARCHITECTURE.md');

  if (!fs.existsSync(cliRefPath)) {
    console.error('  ❌ Error: Total Recall CLI reference docs not found.');
    process.exit(1);
  }

  const cliRefContent = fs.readFileSync(cliRefPath, 'utf8');

  if (!topic) {
    if (isJson) {
      console.log(JSON.stringify({
        description: "Total Recall Total Recall System Help System",
        command_documentation_path: cliRefPath,
        available_sections: ["architecture", "ssss", "commands"]
      }, null, 2));
      return;
    }
    // Print general guide with gorgeous formatting
    await printGeneralHelp();
    return;
  }

  // Handle Architecture or SSSS topics
  if (topic === 'architecture' || topic === 'arch') {
    if (fs.existsSync(archPath)) {
      const archContent = fs.readFileSync(archPath, 'utf8');
      if (isJson) {
        console.log(JSON.stringify({ topic: 'architecture', content: archContent }, null, 2));
      } else {
        console.log(`\n\x1b[35m=== TOTAL RECALL ARCHITECTURE ===\x1b[0m\n`);
        console.log(archContent.slice(0, 3500) + '\n... (truncated for length)');
      }
      return;
    }
  }

  if (topic === 'ssss') {
    if (fs.existsSync(ssssPath)) {
      const ssssContent = fs.readFileSync(ssssPath, 'utf8');
      if (isJson) {
        console.log(JSON.stringify({ topic: 'ssss', content: ssssContent }, null, 2));
      } else {
        console.log(`\n\x1b[36m=== STRUCTURED SEMANTIC SYNTAX SYSTEM (SSSS) ===\x1b[0m\n`);
        console.log(ssssContent.slice(0, 3500) + '\n... (truncated for length)');
      }
      return;
    }
  }

  // Handle Config, Settings, or Environment topics
  if (topic === 'config' || topic === 'settings' || topic === 'environment' || topic === 'env') {
    const configSectionIdx = cliRefContent.indexOf('## Configuration & Environment Variables Reference');
    if (configSectionIdx !== -1) {
      const configContent = cliRefContent.slice(configSectionIdx);
      if (isJson) {
        console.log(JSON.stringify({ topic: 'config', content: configContent }, null, 2));
      } else {
        console.log(`\n\x1b[33m=== TOTAL RECALL CONFIGURATION & SETTINGS ===\x1b[0m\n`);
        console.log(configContent.trim());
        console.log('\n' + '─'.repeat(60) + '\n');
      }
      return;
    }
  }

  // Parse command-specific help from cli-reference.md
  // Header pattern: ### `command` or ### command
  const sections = cliRefContent.split(/\n(?=### )/);
  let matchedSection = null;

  for (const section of sections) {
    const lines = section.trim().split('\n');
    const header = lines[0] || '';
    // Extract command name from e.g. "### `connect`" or "### connect"
    const cmdMatch = header.match(/###\s+`?([a-zA-Z0-9_-]+)`?/);
    if (cmdMatch && cmdMatch[1].toLowerCase() === topic) {
      matchedSection = section;
      break;
    }
  }

  if (matchedSection) {
    if (isJson) {
      console.log(JSON.stringify({
        topic,
        documentation: matchedSection
      }, null, 2));
    } else {
      console.log(`\n\x1b[32m=== Help: total-recall ${topic} ===\x1b[0m\n`);
      // Beautify header-less lines
      const displayContent = matchedSection
        .replace(/^###\s+.*$/m, '')
        .trim();
      console.log(displayContent);
      console.log('\n' + '─'.repeat(60) + '\n');
    }
  } else {
    // Semantic CLI search fallback across all core, plugin, and composed verbs
    try {
      const { queryCliSemanticIndex } = await import('../core/cli-semantic-index.mjs');
      let unavailable, clarification;
      const matches = await queryCliSemanticIndex(requestedTopic || topic, {
        limit: 6, minScore: 0.25, actionableOnly: true, onUnavailable: value => { unavailable = value; },
        onClarification: value => { clarification = value; },
      });
      if (clarification) {
        if (isJson) console.log(JSON.stringify({ topic: requestedTopic || topic, matches, clarification }, null, 2));
        else console.log(clarification);
        return;
      }
      if (unavailable) {
        if (isJson) console.log(JSON.stringify({ topic: requestedTopic || topic, matches, unavailable }, null, 2));
        else console.log([unavailable.name, unavailable.state, ...unavailable.missing].join(' · '));
        return;
      }
      if (matches.length > 0) {
        if (isJson) {
          console.log(JSON.stringify({ topic: requestedTopic || topic, matches }, null, 2));
          return;
        }
        console.log(`\n\x1b[34m=== Total Recall Semantic Help: "${requestedTopic || topic}" ===\x1b[0m\n`);
        console.log('  Top matching CLI verbs:\n');
        for (const m of matches) {
          const badge = m.category === 'plugin'
            ? `\x1b[35m[plugin:${m.namespace}]\x1b[0m`
            : (m.category === 'composed' ? `\x1b[36m[composed]\x1b[0m` : `\x1b[32m[core]\x1b[0m`);
          console.log(`  • \x1b[1m${m.verb}\x1b[0m ${badge}`);
          console.log(`    ${m.description}`);
          console.log(`    \x1b[2mUsage: ${m.usage} · ${m.effect || 'effect unknown'} · ${m.matchReason || 'catalog match'}\x1b[0m\n`);
        }
        console.log('─'.repeat(60) + '\n');
        return;
      }
    } catch {
      /* Fallback to default not found message */
    }

    console.error(`  ❌ Error: No help section found for topic or command: "${topic}"`);
    console.error(`  Run 'npx total-recall help' to see the complete list of commands.`);
    process.exit(1);
  }
}

async function printGeneralHelp() {
  let actionClassesBlock = '';
  try {
    const { buildPluginCatalog } = await import('../core/plugin-catalog.mjs');
    const catalog = buildPluginCatalog();
    const classify = (p) => {
      const text = `${p.id} ${p.description || ''}`.toLowerCase();
      if (/\b(harness|agy|aider|claude|cline|codex|cursor|devin|dsh|goose|grok|hermes|lovable|muse|ollama|openclaw|openhands|pi|replit|windsurf|cloudroom)\b/.test(text)) return 'Harnesses & Runtimes';
      if (/\b(openwiki|ssss|okf|embeddings|decision|ai-models|ai-safety|verifiable-intelligence|creative-search|csearch|publisher)\b/.test(text)) return 'Knowledge, AI & Search';
      if (/\b(mesh|deploy|domains|storage|system-monitor|wifi|automations|operator-alerts|alerts|vibebrain-remote)\b/.test(text)) return 'Mesh, Infra & Ops';
      if (/\b(git|code-quality|composable-cli|plugin-manager|project-manager|skill-manager)\b/.test(text)) return 'Code, Plugins & PM';
      if (/\b(auth|security|signing|google-accounts)\b/.test(text)) return 'Auth & Security';
      if (/\b(phone|text|gro-crm|tickets|maps|apify|x-api)\b/.test(text)) return 'Comms, CRM & Channels';
      if (/\b(design|image-generator|music-generator|media-player|tr-transcribe|translator|marketing)\b/.test(text)) return 'Media, Design & Content';
      if (/\b(accounting|payments|stripe|shopping)\b/.test(text)) return 'Finance & Commerce';
      return 'Other';
    };
    const groups = new Map();
    for (const p of catalog?.plugins || []) {
      const cmd = p.namespace || p.id;
      const label = classify(p);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(cmd);
    }
    if (groups.size > 0) {
      const lines = ['\n  \x1b[1mPlugin Action Classes (every plugin has a CLI: `total-recall <plugin> --help`):\x1b[0m'];
      for (const [label, cmds] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        lines.push(`    \x1b[36m${label}:\x1b[0m ${cmds.sort().join(', ')}`);
      }
      actionClassesBlock = lines.join('\n') + '\n';
    }
  } catch { /* keep core help resilient */ }

  console.log(`
  \x1b[1m\x1b[35m┌─────────────────────────────────────────────────────────┐\x1b[0m
  \x1b[1m\x1b[35m│  Total Recall Interactive Help & Semantic CLI Router    │\x1b[0m
  \x1b[1m\x1b[35m│  query docs, action classes, and instant intent matches │\x1b[0m
  \x1b[1m\x1b[35m└─────────────────────────────────────────────────────────┘\x1b[0m

  \x1b[1mSemantic Intent Discovery ("What do I say to ...?"):\x1b[0m
    total-recall help "<what do I say to ...>"              Instant semantic match across all core, plugin & composed CLIs
    total-recall help --language --semantic "<intent>"      Hybrid lexical + vector discovery with effect & safety checks
    total-recall help --decide "<intent>" [--json]          Typed next-action prediction (Jev decision model + shortlist)

  \x1b[1mDocumentation & Reference:\x1b[0m
    npx total-recall help <command>       Get detailed help on a specific subcommand
    npx total-recall help architecture    View total-recall system & directory architecture
    npx total-recall help ssss            View SSSS formatting & semantics rules
    npx total-recall help settings        View comprehensive configuration & environment settings

  \x1b[1mCore Memory & Knowledge Operations:\x1b[0m
    \x1b[33mremember\x1b[0m, \x1b[33mrecall\x1b[0m, \x1b[33mforget\x1b[0m, \x1b[33medit\x1b[0m, \x1b[33mbrain\x1b[0m, \x1b[33mmap\x1b[0m, \x1b[33mopenwiki\x1b[0m

  \x1b[1mCompilation & System Rules:\x1b[0m
    \x1b[33mcompile\x1b[0m, \x1b[33mrebuild\x1b[0m, \x1b[33mconnect\x1b[0m, \x1b[33mskill\x1b[0m, \x1b[33mimport-rules\x1b[0m

  \x1b[1mAgentic & Chat Operations:\x1b[0m
    \x1b[33mchat\x1b[0m, \x1b[33mcommand\x1b[0m, \x1b[33mdream\x1b[0m, \x1b[33mtask\x1b[0m, \x1b[33mshare\x1b[0m, \x1b[33mfriction\x1b[0m

  \x1b[1mData Ingestion & Portability:\x1b[0m
    \x1b[33mingest\x1b[0m, \x1b[33mexport\x1b[0m, \x1b[33mbackup\x1b[0m, \x1b[33mrestore\x1b[0m, \x1b[33msnapshot\x1b[0m, \x1b[33msync\x1b[0m, \x1b[33mmigrate\x1b[0m

  \x1b[1mSystem Lifecycle & Services:\x1b[0m
    \x1b[33minit\x1b[0m, \x1b[33msetup\x1b[0m, \x1b[33mstart\x1b[0m, \x1b[33mdaemon\x1b[0m, \x1b[33mstatus\x1b[0m, \x1b[33mrelay\x1b[0m, \x1b[33mdeploy\x1b[0m, \x1b[33mdeploy-ui\x1b[0m, \x1b[33muninstall\x1b[0m, \x1b[33mupgrade\x1b[0m

  \x1b[1mSecurity & Maintenance:\x1b[0m
    \x1b[33mdoctor\x1b[0m, \x1b[33mlint\x1b[0m, \x1b[33mconfig\x1b[0m, \x1b[33mkey\x1b[0m, \x1b[33msecret\x1b[0m, \x1b[33mgenerate-pat\x1b[0m, \x1b[33mhash-password\x1b[0m, \x1b[33mreset-password\x1b[0m
${actionClassesBlock}`);
}
