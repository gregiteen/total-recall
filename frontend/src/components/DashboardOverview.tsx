import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { fetchHealth } from '../api'
import { fetchMemoryStats, fetchVaultStatus } from '../api/memory'
import { fetchLeader, fetchNodes, type LeaderInfo, type MeshNode } from '../api/mesh'
import { fetchPlugins, type PluginInfo } from '../api/plugins'
import type { HealthData } from '../types'

interface DashboardOverviewProps {
  activeBrainId: string
}

function formatUptime(seconds?: number): string {
  if (!seconds || seconds < 0) return '—'
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—'
  const gb = bytes / (1024 ** 3)
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${(bytes / (1024 ** 2)).toFixed(0)} MB`
}

function formatDate(iso?: string): string {
  if (!iso) return '—'
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return new Date(parsed).toLocaleString()
}

const CATEGORY_COLORS: Record<string, string> = {
  invariants: '#f59e0b',
  preferences: '#38bdf8',
  facts: '#10b981',
  decisions: '#a78bfa',
  patterns: '#22d3ee',
  'anti-patterns': '#fb7185',
  concepts: '#818cf8',
  corrections: '#f97316',
}

export default function DashboardOverview({ activeBrainId }: DashboardOverviewProps) {
  const [health, setHealth] = useState<(HealthData & { disk?: { free?: number; total?: number }; cli_agents?: string[] }) | null>(null)
  const [vault, setVault] = useState<{ totalNodes?: number; node_count?: number; categories?: Record<string, number>; embeddings?: number | { vault_nodes?: number; session_chunks?: number }; lastCompiled?: string; last_compile?: string } | null>(null)
  const [stats, setStats] = useState<{ total: number; byCategory: Record<string, number> } | null>(null)
  const [nodes, setNodes] = useState<MeshNode[] | null>(null)
  const [leader, setLeader] = useState<LeaderInfo | null>(null)
  const [plugins, setPlugins] = useState<PluginInfo[]>([])

  useEffect(() => {
    let active = true
    void Promise.resolve(fetchHealth()).then(data => { if (active && data) setHealth(data as any) }).catch(() => {})
    void Promise.resolve(fetchVaultStatus()).then(data => { if (active && data) setVault(data) }).catch(() => {})
    void Promise.resolve(fetchMemoryStats()).then(data => { if (active && data) setStats(data) }).catch(() => {})
    void Promise.resolve(fetchNodes()).then(data => { if (active && data) setNodes(data) }).catch(() => {})
    void Promise.resolve(fetchLeader()).then(data => { if (active && data) setLeader(data) }).catch(() => {})
    void Promise.resolve(fetchPlugins(activeBrainId)).then(data => { if (active && Array.isArray(data)) setPlugins(data) }).catch(() => {})
    return () => { active = false }
  }, [activeBrainId])

  const serverOk = health ? health.status !== 'unreachable' : false
  const daemonOk = health?.daemon === 'running'
  const brainLabel = activeBrainId === 'global'
    ? 'Global Brain'
    : activeBrainId.startsWith('project:')
      ? activeBrainId.slice('project:'.length)
      : activeBrainId

  const totalNodes = vault?.totalNodes ?? vault?.node_count ?? stats?.total ?? 0
  const embeddings = typeof vault?.embeddings === 'object' && vault.embeddings !== null
    ? (vault.embeddings.vault_nodes ?? 0)
    : (vault?.embeddings ?? 0)
  const vectorPct = totalNodes > 0 ? Math.min(100, Math.round((Number(embeddings) / totalNodes) * 100)) : 100
  const lastCompiled = vault?.lastCompiled || vault?.last_compile
  const byCategory = stats?.byCategory ?? vault?.categories ?? {}
  const onlineMesh = nodes?.filter(n => n.online).length ?? 0
  const totalMesh = nodes?.length ?? 0
  const activePlugins = plugins.filter(p => p.valid !== false).length
  const scheduledTasks = plugins.reduce((sum, p) => sum + (Array.isArray(p.tasks) ? p.tasks.length : 0), 0)
  const diskFree = health?.disk?.free
  const diskTotal = health?.disk?.total
  const diskPctFree = diskFree && diskTotal ? Math.round((diskFree / diskTotal) * 100) : null

  const workflows = [
    {
      title: 'Present Home & Voice Remote',
      badge: 'Live PWA',
      accent: '#10b981',
      context: `Mobile-first Present Home surface with live 14-source awareness stream, mesh device switcher, and quick Auth key vault.`,
      href: '/remote/',
      external: true,
      cta: 'Open Present Home →',
    },
    {
      title: 'Project Manager & Active Sprints',
      badge: 'Portfolio',
      accent: '#38bdf8',
      context: 'Inspect live milestones, 5-doc project specs, peer claims, and action logs across registered repositories, active workstreams, and plugins.',
      href: '/memory?plugin=project-manager',
      external: false,
      cta: 'Open Project Board →',
    },
    {
      title: 'Trusted Gateway, Secrets & Keys',
      badge: 'Zero Passwords',
      accent: '#a78bfa',
      context: 'Manage passwordless SMS & Telegram magic-link identities, provider API keys, rotation health, and WireGuard mesh grants.',
      href: '/memory?plugin=auth',
      external: false,
      cta: 'Manage Auth & Keys →',
    },
    {
      title: 'Security Shield & Operator Alerts',
      badge: 'Fleet Watch',
      accent: '#f59e0b',
      context: 'Audit deployed site headers (CSP/HSTS), SAST plugin checks, Hacker News / CVE vulnerability watches, and mesh device activity.',
      href: '/memory?plugin=security',
      external: false,
      cta: 'Run Security Audit →',
    },
    {
      title: 'Cloud Automations & System Monitor',
      badge: `${scheduledTasks || '—'} Tasks`,
      accent: '#22d3ee',
      context: `Verify Cloud leader cron schedules, reclaim disk headroom${diskFree ? ` (${formatBytes(diskFree)} free)` : ''}, and inspect node telemetry.`,
      href: '/memory?plugin=automations',
      external: false,
      cta: 'Inspect Automations →',
    },
    {
      title: 'Wi-Fi Link & MediaMix Cast',
      badge: 'Home & Audio',
      accent: '#fb7185',
      context: 'Control OS Wi-Fi profiles, inspect WPA3 link rates across enrolled Macs, and stream Drive playlists to LAN Bose / Cast speakers.',
      href: '/memory?plugin=media-player',
      external: false,
      cta: 'Open Media & Wi-Fi →',
    },
  ]

  return (
    <section
      aria-label="Main dashboard"
      style={{ padding: 'clamp(14px, 3vw, 28px)', maxWidth: '1180px', width: '100%', boxSizing: 'border-box', minWidth: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '22px' }}
    >
      <header
        style={{
          padding: '20px 24px',
          borderRadius: '18px',
          background: 'linear-gradient(135deg, rgba(16, 185, 129, 0.14) 0%, rgba(14, 165, 233, 0.12) 52%, rgba(139, 92, 246, 0.14) 100%)',
          border: '1px solid rgba(56, 189, 248, 0.28)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '14px',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: serverOk ? '#10b981' : '#ef4444', boxShadow: serverOk ? '0 0 12px #10b981' : 'none' }} />
            <span style={{ fontSize: '0.75rem', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#6ee7b7' }}>
              Present Command Center
            </span>
          </div>
          <h1 style={{ margin: '6px 0 0', fontSize: 'clamp(1.45rem, 3vw, 1.85rem)', letterSpacing: '-0.02em' }}>
            Start &amp; Operational Awareness
          </h1>
          <p style={{ margin: '4px 0 0', color: 'var(--text-secondary)', fontSize: '0.92rem' }}>
            Live SSSS memory telemetry, WireGuard mesh health, security posture, and full-context next-step workflows.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <a href="/remote/" className="btn btn-primary btn-sm" style={{ background: 'linear-gradient(135deg, #10b981, #0284c7)', border: 'none', color: '#fff' }}>
            Present Home
          </a>
          <Link to="/memory" className="btn btn-ghost btn-sm">Memory Vault</Link>
          <Link to="/rules" className="btn btn-ghost btn-sm">Rules</Link>
          <Link to="/graph" className="btn btn-ghost btn-sm">Graph</Link>
          <Link to="/settings" className="btn btn-ghost btn-sm">Settings</Link>
        </div>
      </header>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(210px, 100%), 1fr))', gap: '12px', minWidth: 0 }}>
        <div style={{ padding: '16px', borderRadius: '14px', background: 'var(--bg-secondary)', border: '1px solid rgba(16, 185, 129, 0.32)', borderTop: '3px solid #10b981' }}>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Cloud Brain &amp; Daemon</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '6px', color: serverOk ? '#34d399' : '#f87171' }}>
            {!health ? 'Checking…' : serverOk ? (daemonOk ? 'Online · Daemon Active' : 'Online') : 'Unreachable'}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginTop: '6px' }}>
            {health?.version ? `v${health.version}` : '—'} · Uptime {formatUptime(health?.uptime_seconds)}
          </div>
        </div>

        <Link to="/memory" style={{ textDecoration: 'none', color: 'inherit', padding: '16px', borderRadius: '14px', background: 'var(--bg-secondary)', border: '1px solid rgba(56, 189, 248, 0.32)', borderTop: '3px solid #38bdf8' }}>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Active SSSS Brain</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '6px', color: '#7dd3fc', overflowWrap: 'anywhere' }}>
            {brainLabel}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginTop: '6px' }}>
            {totalNodes.toLocaleString()} nodes · {Number(embeddings).toLocaleString()} vectors ({vectorPct}%)
          </div>
        </Link>

        <div style={{ padding: '16px', borderRadius: '14px', background: 'var(--bg-secondary)', border: '1px solid rgba(167, 139, 250, 0.32)', borderTop: '3px solid #a78bfa' }}>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>WireGuard Mesh Fleet</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '6px', color: '#c4b5fd' }}>
            {nodes === null ? 'Checking…' : `${onlineMesh} / ${totalMesh} Peers Online`}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginTop: '6px', overflowWrap: 'anywhere' }}>
            {leader?.hostname ? `Leader: ${leader.hostname}` : 'Headscale encrypted mesh'}
          </div>
        </div>

        <div style={{ padding: '16px', borderRadius: '14px', background: 'var(--bg-secondary)', border: '1px solid rgba(245, 158, 11, 0.32)', borderTop: '3px solid #f59e0b' }}>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Plugins &amp; Host Capacity</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '6px', color: '#fcd34d' }}>
            {activePlugins > 0 ? `${activePlugins} Plugins` : 'Ready'}{diskFree ? ` · ${formatBytes(diskFree)} Free` : ''}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginTop: '6px' }}>
            {scheduledTasks > 0 ? `${scheduledTasks} declared scheduled tasks` : (diskPctFree !== null ? `${diskPctFree}% disk headroom` : 'Composable CLI active')}
          </div>
        </div>
      </div>

      <section aria-label="Next step workflows" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <h2 style={{ margin: 0, fontSize: '1.08rem' }}>Next-Step Workflows</h2>
          <span style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)' }}>
            Direct launch into active operational surfaces
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))', gap: '12px' }}>
          {workflows.map((wf) => {
            const inner = (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <span style={{ fontWeight: 700, fontSize: '0.98rem', color: 'var(--text-primary)' }}>{wf.title}</span>
                  <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '3px 9px', borderRadius: '999px', background: `${wf.accent}22`, color: wf.accent, border: `1px solid ${wf.accent}55` }}>
                    {wf.badge}
                  </span>
                </div>
                <p style={{ margin: '8px 0 12px', fontSize: '0.84rem', lineHeight: 1.5, color: 'var(--text-secondary)' }}>
                  {wf.context}
                </p>
                <div style={{ fontSize: '0.82rem', fontWeight: 600, color: wf.accent, marginTop: 'auto' }}>
                  {wf.cta}
                </div>
              </>
            )
            const cardStyle = {
              textDecoration: 'none',
              color: 'inherit',
              padding: '16px',
              borderRadius: '14px',
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border)',
              borderLeft: `4px solid ${wf.accent}`,
              display: 'flex',
              flexDirection: 'column' as const,
              minWidth: 0,
            }
            return wf.external ? (
              <a key={wf.title} href={wf.href} style={cardStyle}>{inner}</a>
            ) : (
              <Link key={wf.title} to={wf.href} style={cardStyle}>{inner}</Link>
            )
          })}
        </div>
      </section>

      <section aria-label="Vault breakdown" style={{ padding: '16px 18px', borderRadius: '14px', background: 'var(--bg-secondary)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <h2 style={{ margin: 0, fontSize: '1rem' }}>SSSS Memory &amp; Rules Distribution</h2>
          <span style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)' }}>
            Last compiled: {formatDate(lastCompiled)}
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(135px, 100%), 1fr))', gap: '10px', minWidth: 0 }}>
          {Object.entries(byCategory).length === 0 ? (
            <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>No category stats available yet.</span>
          ) : (
            Object.entries(byCategory)
              .sort((a, b) => Number(b[1]) - Number(a[1]))
              .map(([category, count]) => {
                const accent = CATEGORY_COLORS[category] || '#38bdf8'
                const share = totalNodes > 0 ? Math.min(100, Math.round((Number(count) / totalNodes) * 100)) : 0
                return (
                  <div key={category} style={{ padding: '10px 12px', borderRadius: '10px', border: '1px solid var(--border)', background: 'var(--bg-primary)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: 'var(--text-secondary)', textTransform: 'capitalize' }}>
                      <span>{category}</span>
                      <span style={{ color: accent, fontWeight: 600 }}>{share}%</span>
                    </div>
                    <div style={{ fontSize: '1.15rem', fontWeight: 700, marginTop: '3px' }}>{count}</div>
                    <div style={{ height: 4, borderRadius: 999, background: 'rgba(255,255,255,0.07)', marginTop: 6, overflow: 'hidden' }}>
                      <div style={{ width: `${Math.max(share, 4)}%`, height: '100%', background: accent, borderRadius: 999 }} />
                    </div>
                  </div>
                )
              })
          )}
        </div>
      </section>

      {nodes && nodes.length > 0 && (
        <section aria-label="Mesh nodes" style={{ padding: '16px 18px', borderRadius: '14px', background: 'var(--bg-secondary)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <h2 style={{ margin: 0, fontSize: '1rem' }}>Enrolled Mesh Devices</h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: '10px', minWidth: 0 }}>
            {nodes.map(node => (
              <div key={node.hostname} style={{ padding: '11px 14px', borderRadius: '10px', border: `1px solid ${node.online ? 'rgba(16, 185, 129, 0.35)' : 'var(--border)'}`, background: 'var(--bg-primary)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '0.88rem', fontWeight: 600, overflowWrap: 'anywhere' }}>{node.hostname}</div>
                  <div style={{ fontSize: '0.76rem', color: 'var(--text-tertiary)' }}>{node.ip || node.os || '—'}</div>
                </div>
                <span
                  style={{
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    padding: '3px 9px',
                    borderRadius: '999px',
                    background: node.online ? 'rgba(16, 185, 129, 0.16)' : 'rgba(148, 163, 184, 0.14)',
                    color: node.online ? '#34d399' : 'var(--text-tertiary)',
                    border: `1px solid ${node.online ? 'rgba(16, 185, 129, 0.4)' : 'var(--border)'}`,
                  }}
                >
                  {node.online ? 'Online' : 'Offline'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </section>
  )
}
