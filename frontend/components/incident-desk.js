'use client';

import { startTransition, useRef, useState } from 'react';
import { Field, Form, Panel, Select, Severity, TextArea } from './forms';
import IncidentDetail, { Status } from './incident-detail';
import { Administration, Services, Teams } from './management';
import { SquaresFourIcon } from '@phosphor-icons/react/dist/csr/SquaresFour';
import { StackIcon } from '@phosphor-icons/react/dist/csr/Stack';
import { UsersThreeIcon } from '@phosphor-icons/react/dist/csr/UsersThree';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import { LightningIcon } from '@phosphor-icons/react/dist/csr/Lightning';
import { ArrowUpRightIcon } from '@phosphor-icons/react/dist/csr/ArrowUpRight';
import { ShieldCheckIcon } from '@phosphor-icons/react/dist/csr/ShieldCheck';
import { BellRingingIcon } from '@phosphor-icons/react/dist/csr/BellRinging';
import { ClockCountdownIcon } from '@phosphor-icons/react/dist/csr/ClockCountdown';
import { ArrowsClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { SignOutIcon } from '@phosphor-icons/react/dist/csr/SignOut';
import { PlusIcon } from '@phosphor-icons/react/dist/csr/Plus';

const emptyData = { services: [], incidents: [], users: [], teams: [], policies: [], letters: [], operations: null, nextCursor: null };

export default function IncidentDesk() {
  const [user, setUser] = useState(null);
  const [data, setData] = useState(emptyData);
  const [view, setView] = useState('incidents');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const token = useRef(null);
  const generation = useRef(0);
  const selected = useRef(null);
  const pendingAlert = useRef(null);
  const incidentQuery = useRef({ q: '', status: '', before: '' });
  const previousPages = useRef([]);
  const reportTitle = useRef(null);

  function focusReport() {
    setView('incidents');
    requestAnimationFrame(() => {
      reportTitle.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      reportTitle.current?.focus({ preventScroll: true });
    });
  }

  function clearSession() {
    generation.current += 1;
    token.current = null;
    selected.current = null;
    pendingAlert.current = null;
    setUser(null);
    setData(emptyData);
    setDetail(null);
    setDetailLoading(false);
    setView('incidents');
    setStatus('');
    setSearch('');
    setPage(1);
    incidentQuery.current = { q: '', status: '', before: '' };
    previousPages.current = [];
  }

  async function api(path, method = 'GET', body) {
    const requestToken = token.current;
    let response;
    try {
      response = await fetch(`/api${path}`, {
        method,
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
        headers: {
          ...(requestToken ? { Authorization: `Bearer ${requestToken}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('The request timed out. Refresh the workspace before retrying a change.');
      throw new Error('Cannot reach the API. Check that the backend is running.');
    }
    if (response.status === 204) return;
    let result;
    try { result = await response.json(); } catch {
      throw new Error('The backend is unavailable. Start Express on port 4001 or check BACKEND_URL.');
    }
    if (!response.ok) {
      if (response.status === 401 && requestToken && requestToken === token.current) clearSession();
      const retry = response.headers.get('Retry-After');
      throw new Error(`${result.error || 'Request failed.'}${retry ? ` Try again in ${retry} seconds.` : ''}`);
    }
    return result;
  }

  async function loadDetail(id) {
    const version = generation.current;
    const result = await api(`/incidents/${id}`);
    if (version === generation.current && selected.current === id) setDetail(result);
  }

  async function load() {
    const version = generation.current;
    const query = new URLSearchParams({ limit: '25' });
    for (const [key, value] of Object.entries(incidentQuery.current)) if (value) query.set(key, value);
    const [{ services }, { incidents, next_cursor }, { users }, { teams }, operations, { policies }, { user: freshUser }] =
      await Promise.all([api('/services'), api(`/incidents?${query}`), api('/teams/users'),
        api('/teams'), api('/operations'), api('/operations/policies'), api('/auth/me')]);
    const letters = freshUser.role === 'admin' ? (await api('/operations/dead-letters')).dead_letters : [];
    if (version !== generation.current) return;
    startTransition(() => {
      setUser(freshUser);
      setData({ services, incidents, users, teams, operations, policies, letters, nextCursor: next_cursor });
      if (freshUser.role !== 'admin') setView((current) => current === 'admin' ? 'incidents' : current);
    });
    if (selected.current) await loadDetail(selected.current);
  }

  async function run(task, success) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await task();
      if (result?.warning) setMessage({ text: result.warning, error: true });
      else if (success) setMessage({ text: success, error: false });
      return true;
    } catch (error) {
      setMessage({ text: error.message, error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function mutate(path, method, body, success) {
    return run(async () => {
      await api(path, method, body);
      return refreshAfterSave();
    }, success);
  }

  async function refreshAfterSave() {
    try {
      await load();
    } catch {
      return { warning: 'Your change was saved, but the workspace could not refresh. Use Refresh before making another change.' };
    }
  }

  async function openIncident(id) {
    selected.current = id;
    setDetail(null);
    setDetailLoading(true);
    await run(() => loadDetail(id));
    setDetailLoading(false);
  }

  const incidents = data.incidents;
  const canEdit = user?.role !== 'viewer';
  const summary = data.operations?.summary;
  const navigation = [['incidents', 'Incident desk'], ['services', 'Services'], ['teams', 'Teams'],
    ...(user?.role === 'admin' ? [['admin', 'Administration']] : [])];
  const navigationIcons = { incidents: SquaresFourIcon, services: StackIcon, teams: UsersThreeIcon, admin: GearSixIcon };
  const pageTitles = { incidents: ['Incident', 'overview.'], services: ['Service', 'directory.'],
    teams: ['Team', 'workspace.'], admin: ['Workspace', 'controls.'] };

  return (
    <div className={`shell ${user ? 'signed-in' : ''}`}>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="masthead">
        <div className="brand"><span className="brand-icon"><LightningIcon size={26} weight="fill" aria-hidden="true" /></span>
          <span className="brand-name">OpsForge<span>INCIDENT & OPERATIONS</span></span></div>
        <span className="workspace-label"><ShieldCheckIcon size={18} weight="bold" aria-hidden="true" />{user ? 'TEAM WORKSPACE' : 'OPERATIONS, IN VIEW'}</span>
        {user && <div className="header-account"><strong>{user.name}</strong><span>{user.role}</span></div>}
      </header>
      {message && <div className={`notice ${message.error ? 'notice-error' : ''}`}
        role={message.error ? 'alert' : 'status'}>{message.text}</div>}
      {!user ? (
        <main id="main-content" className="auth-grid">
          <div className="auth-intro">
            <p className="eyebrow">ONE PLACE TO RESPOND</p>
            <h1>From first alert<br />to final resolution.</h1>
            <p>Track incidents, route ownership, and keep every response on record.</p>
            <ol className="workflow"><li>Receive the signal</li><li>Acknowledge the issue</li><li>Resolve and learn</li></ol>
          </div>
          <div className="stack">
            <Panel title="Welcome back" subtitle="Sign in to your operations workspace.">
              <Form disabled={busy} onSubmit={(credentials) => run(async () => {
                const session = await api('/auth/login', 'POST', credentials);
                generation.current += 1;
                token.current = session.token;
                setUser(session.user);
                await load();
              })}>
                <Field label="Email address" name="email" type="email" autoComplete="username" required />
                <Field label="Password" name="password" type="password" autoComplete="current-password" required />
                <button className="full">Sign in<ArrowUpRightIcon size={18} weight="bold" aria-hidden="true" /></button>
              </Form>
            </Panel>
            <details className="panel">
              <summary>Create an account</summary>
              <Form disabled={busy} resetOnSuccess onSubmit={(credentials) =>
                run(() => api('/auth/register', 'POST', credentials), 'Account created. Sign in above.')}>
                <Field label="Your name" name="name" maxLength={100} autoComplete="name" required />
                <Field label="Registration email" name="email" type="email" autoComplete="username" required />
                <Field label="New password" name="password" type="password" minLength={8} autoComplete="new-password" required />
                <button>Create account</button>
              </Form>
            </details>
          </div>
        </main>
      ) : (
        <main className="workspace-layout">
          <aside className="sidebar">
            <p className="sidebar-label">WORKSPACE</p>
            <nav aria-label="Workspace">
              {navigation.map(([key, label]) => {
                const Icon = navigationIcons[key];
                return <button type="button" key={key}
                  aria-pressed={view === key} className={view === key ? 'active' : ''}
                  onClick={() => setView(key)}><Icon size={21} weight="fill" aria-hidden="true" />{label}</button>;
              })}
            </nav>
            {canEdit && <button className="sidebar-action" type="button" onClick={focusReport}>
              <PlusIcon size={26} weight="bold" aria-hidden="true" />
              <span>Report an<br />incident</span><ArrowUpRightIcon size={24} weight="bold" aria-hidden="true" />
            </button>}
            <div className="sidebar-note"><ShieldCheckIcon size={22} weight="bold" aria-hidden="true" />
              <strong>Response<br />without the noise.</strong><p>Detect. Acknowledge.<br />Resolve. Learn.</p></div>
            <span className="sidebar-edition">OPSFORGE / V1.0</span>
          </aside>
          <div id="main-content" className="workspace-content">
          <div className="session-bar">
            <p className="eyebrow">OPERATIONS / {view === 'incidents' ? 'OVERVIEW' : view.toUpperCase()}</p>
            <div className="toolbar">
              <button className="secondary small-button" disabled={busy} onClick={() => run(load, 'Workspace refreshed.')}><ArrowsClockwiseIcon size={16} weight="bold" aria-hidden="true" />{busy ? 'Working...' : 'Refresh'}</button>
              <button className="text-button" disabled={busy} onClick={() => run(async () => {
                await api('/auth/logout', 'POST');
                clearSession();
              }, 'Signed out.')}><SignOutIcon size={17} weight="bold" aria-hidden="true" />Sign out</button>
            </div>
          </div>
          <section className="overview-banner">
            <div><p className="eyebrow">OPSFORGE / WORKSPACE 01</p>
              <h1>{pageTitles[view][0]}<br />{pageTitles[view][1]}</h1>
              <p className="hero-caption">CLEAR OWNERSHIP. FASTER RESPONSE.</p></div>
            <div className="banner-aside"><span className="banner-label">OPERATIONS, IN FOCUS</span>
              <span>DETECT THE ISSUE.</span><span>OWN THE RESPONSE.</span><span>RECORD THE OUTCOME.</span>
              <p>One workspace.<br />Every incident accounted for.</p></div>
          </section>
          {summary && <section className="metrics" aria-label="Operations overview">
            {[['Active incidents', summary.active, LightningIcon, 'Awaiting resolution'], ['Total incidents', summary.total, StackIcon, 'Workspace history'],
              ['SLA breaches', summary.breached, ClockCountdownIcon, 'Response deadlines missed']].map(
              ([label, value, Icon, caption]) => <div key={label}><Icon className="metric-icon" size={18} weight="bold" aria-hidden="true" />
                <span className="metric-label">{label}</span><strong>{value}</strong><span className="metric-caption">{caption}</span></div>)}
            <div className="queue-metric"><BellRingingIcon className="metric-icon" size={18} weight="bold" aria-hidden="true" />
              <span className="metric-label">Notifications</span>
              <strong>{data.operations.notifications.reduce((total, row) => total + row.count, 0)}</strong>
              <span className="metric-caption">{data.operations.notification_mode} mode / {data.operations.dead_letters} rejected alerts</span>
              <p className="queue-breakdown">{data.operations.notifications.map((row) => `${row.count} ${row.status}`).join(' · ') || 'Queue clear'}</p>
            </div>
          </section>}
          {view === 'incidents' && <>
            <div className={canEdit ? 'incident-layout' : ''}>
              <Panel title="Response queue" subtitle="Search all incidents. Refresh to see new worker updates.">
                <Form disabled={busy} className="filter-form" onSubmit={() => run(async () => {
                  incidentQuery.current = { q: search.trim(), status, before: '' };
                  previousPages.current = [];
                  setPage(1);
                  await load();
                })}>
                  <div className="filters">
                  <Field label="Search incidents" value={search} maxLength={200} onChange={(event) => setSearch(event.target.value)} placeholder="Title, service, or incident ID" type="search" />
                  <label>Status<select value={status} onChange={(event) => setStatus(event.target.value)}>
                    <option value="">All statuses</option><option>OPEN</option><option>ACKNOWLEDGED</option><option>RESOLVED</option>
                  </select></label>
                  </div>
                  <button className="secondary small-button">Apply filters</button>
                </Form>
                {!incidents.length && <div className="empty"><h3>No incidents to show.</h3>
                  <p>{data.services.length ? 'Report an incident or adjust your filters.' : 'Start by adding a service in the Services tab.'}</p></div>}
                {incidents.length > 0 && <div className="queue-columns" aria-hidden="true">
                  <span>INCIDENT / SERVICE</span><span>STATUS / OWNER</span><span>RESPONSE</span>
                </div>}
                <ul className="incident-list">
                  {incidents.map((incident) => <li key={incident.id}>
                    <div className="incident-main">
                      <div className="incident-meta"><span className={`severity sev-${incident.severity.slice(-1)}`}>{incident.severity}</span>
                        <span className="small muted">#{incident.id}</span></div>
                      <button className="incident-title" disabled={busy} onClick={() => openIncident(incident.id)}>{incident.title}</button>
                      <span className="incident-service">{incident.service_name}</span>
                    </div>
                    <div className="incident-state"><Status value={incident.status} />
                      <span>{incident.assignee_name || 'Unassigned'}</span>
                      <span className="muted">Escalation {incident.escalation_level}</span>
                    </div>
                    <div className="toolbar">
                      <button className="secondary small-button" disabled={busy} onClick={() => openIncident(incident.id)}>Details</button>
                      {canEdit && incident.status !== 'RESOLVED' &&
                        <button className="small-button" disabled={busy} onClick={() => mutate(
                          `/incidents/${incident.id}/${incident.status === 'OPEN' ? 'acknowledge' : 'resolve'}`,
                          'PATCH', undefined, incident.status === 'OPEN' ? 'Incident acknowledged.' : 'Incident resolved.')}>
                          {incident.status === 'OPEN' ? 'Acknowledge' : 'Resolve'}
                        </button>}
                    </div>
                  </li>)}
                </ul>
                <div className="toolbar pagination" aria-label="Incident pages">
                  <button className="secondary small-button" disabled={busy || page === 1} onClick={() => run(async () => {
                    const before = previousPages.current.pop() || '';
                    incidentQuery.current = { ...incidentQuery.current, before };
                    setPage((current) => current - 1);
                    await load();
                  })}>Previous page</button>
                  <span className="muted small">Page {page} / {incidents.length} results</span>
                  <button className="secondary small-button" disabled={busy || !data.nextCursor} onClick={() => run(async () => {
                    previousPages.current.push(incidentQuery.current.before);
                    incidentQuery.current = { ...incidentQuery.current, before: data.nextCursor };
                    setPage((current) => current + 1);
                    await load();
                  })}>Next page</button>
                </div>
              </Panel>
              {canEdit && <Panel title="Report an incident" subtitle="Turn an issue into a tracked response.">
                {!data.services.length && <p className="hint">Add a service first, then return here.</p>}
                <Form disabled={busy || !data.services.length} resetOnSuccess onSubmit={(incident, mode) => run(async () => {
                  if (mode === 'alert') {
                    const fingerprint = JSON.stringify(incident);
                    if (pendingAlert.current?.fingerprint !== fingerprint) {
                      pendingAlert.current = { fingerprint, id: crypto.randomUUID() };
                    }
                    await api('/alerts', 'POST', { ...incident, alert_id: pendingAlert.current.id });
                    pendingAlert.current = null;
                  } else {
                    await api('/incidents', 'POST', incident);
                  }
                  return refreshAfterSave();
                }, mode === 'alert' ? 'Alert queued. Refresh shortly to see the incident.' : 'Incident created.')}>
                  <Select label="Affected service" name="service_id" records={data.services} />
                  <Field ref={reportTitle} label="Incident title" name="title" maxLength={200} required placeholder="What is happening?" />
                  <Severity />
                  <TextArea label="Incident description" name="description" maxLength={2000} rows={4} placeholder="Impact, symptoms, and anything responders should know" />
                  <div className="stack compact"><button value="manual">Create incident</button>
                    <button className="secondary" value="alert">Send Kafka alert</button></div>
                </Form>
              </Panel>}
            </div>
            {detailLoading && <p role="status" className="hint">Loading incident details...</p>}
            {detail && <IncidentDetail key={detail.incident.id} data={detail} users={data.users} user={user}
              busy={busy} mutate={mutate} onClose={() => { selected.current = null; setDetail(null); }} />}
          </>}
          {view === 'services' && <Services {...data} user={user} mutate={mutate} busy={busy} />}
          {view === 'teams' && <Teams {...data} user={user} mutate={mutate} busy={busy} />}
          {view === 'admin' && user.role === 'admin' && <Administration {...data} user={user} mutate={mutate} busy={busy} />}
          </div>
        </main>
      )}
      <footer><span>OPSFORGE</span><span>Every incident deserves a clear next step.</span></footer>
    </div>
  );
}
