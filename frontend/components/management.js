'use client';

import { Field, Form, Panel, Select, Severity, TextArea } from './forms';

export function Services({ services, teams, users, user, mutate, busy }) {
  const canEdit = user.role !== 'viewer';
  return <div className="split">
    <Panel title="Service catalogue" subtitle="The systems your team looks after.">
      {!services.length && <p className="empty">Add your first service to start tracking incidents.</p>}
      <ul className="record-list">{services.map((service) => <li key={service.id}>
        <div><strong>{service.name}</strong><p className="muted">{service.description || 'No description'}</p>
          <p className="small">{teams.find((team) => team.id === service.team_id)?.name || 'No owning team'}
            {' / '}{users.find((member) => member.id === service.on_call_id)?.name || 'No primary on-call'}</p>
        </div>
      </li>)}</ul>
    </Panel>
    {canEdit && <div className="stack">
      <Panel title="Add a service">
        <Form disabled={busy} resetOnSuccess onSubmit={(body) => mutate('/services', 'POST', body, 'Service added.')}>
          <Field label="Service name" name="name" required maxLength={100} placeholder="payment-api" />
          <TextArea label="Description" name="description" maxLength={2000} rows={3} />
          <button>Add service</button>
        </Form>
      </Panel>
      <Panel title="Service ownership" subtitle="Choose a member of the selected team as primary on-call.">
        <Form disabled={busy} onSubmit={({ service_id, ...body }) =>
          mutate(`/services/${service_id}/ownership`, 'PATCH', body, 'Service ownership updated.')}>
          <Select label="Service" name="service_id" records={services.filter((service) =>
            service.created_by === user.id || user.role === 'admin')} />
          <Select label="Owning team" name="team_id" records={teams} />
          <Select label="Primary on-call" name="on_call_id" records={users.filter((member) => member.role !== 'viewer')} />
          <button>Set ownership</button>
        </Form>
      </Panel>
    </div>}
  </div>;
}

export function Teams({ teams, users, user, mutate, busy }) {
  const canEdit = user.role !== 'viewer';
  return <div className="split">
    <Panel title="Your teams" subtitle="Ownership, responders, and escalation contacts.">
      {!teams.length && <p className="empty">No teams yet.</p>}
      <ul className="record-list">{teams.map((team) => <li key={team.id}>
        <div><strong>{team.name}</strong>
          <p className="muted">Lead: {users.find((member) => member.id === team.lead_id)?.name || 'Unknown'}</p>
          <p>{team.members.map((member) => member.name).join(', ')}</p>
          <p className="small">Escalate to: {users.find((member) => member.id === team.escalation_user_id)?.name || 'Team lead'}</p>
        </div>
      </li>)}</ul>
    </Panel>
    {canEdit && <div className="stack">
      <Panel title="Create a team">
        <Form disabled={busy} resetOnSuccess onSubmit={(body) => mutate('/teams', 'POST', body, 'Team created.')}>
          <Field label="Team name" name="name" required maxLength={100} />
          <button>Create team</button>
        </Form>
      </Panel>
      <Panel title="Add team member">
        <Form disabled={busy} onSubmit={({ team_id, user_id, escalation }) =>
          mutate(`/teams/${team_id}/members`, 'POST', { user_id, escalation: escalation === 'on' }, 'Team member added.')}>
          <Select label="Team" name="team_id" records={teams.filter((team) =>
            team.lead_id === user.id || user.role === 'admin')} />
          <Select label="Team member" name="user_id" records={users} />
          <label className="checkbox"><input name="escalation" type="checkbox" />Use as escalation contact</label>
          <button>Add member</button>
        </Form>
      </Panel>
    </div>}
  </div>;
}

export function Administration({ users, policies, letters, user, mutate, busy }) {
  return <div className="split">
    <div className="stack">
      <Panel title="User permissions" subtitle="Viewers read. Operators respond. Administrators manage policy.">
        <Form disabled={busy} onSubmit={({ user_id, role }) =>
          mutate(`/teams/users/${user_id}/role`, 'PATCH', { role }, 'User role updated.')}>
          <Select label="User" name="user_id" records={users.filter((member) => member.id !== user.id)} />
          <label>Role<select name="role"><option>operator</option><option>viewer</option><option>admin</option></select></label>
          <button>Update role</button>
        </Form>
      </Panel>
      <Panel title="Rejected alerts">
        {!letters.length && <p className="empty">No rejected alerts. The stream is clear.</p>}
        <ul className="record-list">{letters.map((letter) => <li key={letter.id}>
          <div><strong>Alert #{letter.id}</strong><p className="muted">{letter.reason}</p>
            <code>{letter.topic} / {letter.message_offset}</code></div>
        </li>)}</ul>
      </Panel>
    </div>
    <Panel title="SLA policy" subtitle="Changes apply to new incidents. Durations are in seconds.">
      <ul className="record-list">{policies.map((policy) => <li key={policy.severity}>
        <strong>{policy.severity}</strong>
        <span className="small">Acknowledge {policy.acknowledge_seconds}s / Resolve {policy.resolve_seconds}s / Escalate {policy.escalation_seconds}s</span>
      </li>)}</ul>
      <Form disabled={busy} onSubmit={({ severity, ...durations }) =>
        mutate(`/operations/policies/${severity}`, 'PUT',
          Object.fromEntries(Object.entries(durations).map(([key, value]) => [key, Number(value)])), 'SLA policy updated.')}>
        <Severity />
        <Field label="Acknowledge within (seconds)" name="acknowledge_seconds" type="number" required min="10" max="86400" />
        <Field label="Resolve within (seconds)" name="resolve_seconds" type="number" required min="10" max="604800" />
        <Field label="Escalation interval (seconds)" name="escalation_seconds" type="number" required min="10" max="86400" />
        <button>Save policy</button>
      </Form>
    </Panel>
  </div>;
}
