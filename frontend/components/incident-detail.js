'use client';

import { Form, Panel, Select, TextArea } from './forms';

export function time(value) {
  return value ? new Date(value).toLocaleString() : 'Not recorded';
}

export function Status({ value }) {
  return <span className={`badge ${value.toLowerCase()}`}>{value.replaceAll('_', ' ')}</span>;
}

export default function IncidentDetail({ data, users, user, mutate, onClose, busy }) {
  const { incident, events, notifications } = data;
  const canEdit = user.role !== 'viewer';
  const resolved = incident.status === 'RESOLVED';

  return (
    <Panel className="incident-detail" title={`#${incident.id} / ${incident.title}`}>
      <div className="toolbar">
        <Status value={incident.status} />
        <span className="muted">{incident.severity}</span>
        <button className="secondary push-right" type="button" onClick={onClose}>Close details</button>
      </div>
      <p className="description">{incident.description || 'No description provided.'}</p>
      <dl className="deadlines">
        <div><dt>Acknowledge by</dt><dd>{time(incident.acknowledge_by)}</dd></div>
        <div><dt>Resolve by</dt><dd>{time(incident.resolve_by)}</dd></div>
        <div><dt>Escalation level</dt><dd>{incident.escalation_level}</dd></div>
      </dl>
      {canEdit && !resolved && <Form disabled={busy}
        onSubmit={({ user_id }) => mutate(`/incidents/${incident.id}/assign`, 'PATCH', { user_id }, 'Incident assigned.')}>
        <Select label="Assigned operator" name="user_id" defaultValue={incident.assigned_to}
          records={users.filter((member) => member.role !== 'viewer')} />
        <button>Assign incident</button>
      </Form>}
      <h3>Incident timeline</h3>
      <ol className="timeline">
        {events.map((event) => <li key={event.id}>
          <div className="timeline-dot" />
          <div><strong>{event.event_type.replaceAll('_', ' ')}</strong>
            <p className="muted">{event.actor_name || 'System'} · {time(event.created_at)}</p>
            {Object.keys(event.details).length > 0 &&
              <pre>{JSON.stringify(event.details, null, 2)}</pre>}
          </div>
        </li>)}
      </ol>
      <h3>Notification delivery</h3>
      {!notifications.length && <p className="muted">No notifications queued.</p>}
      <ul className="record-list">
        {notifications.map((job) => <li key={job.id}>
          <div><strong>{job.kind.replaceAll('_', ' ')}</strong>
            <p className="muted">{job.attempts} attempts · {job.status}</p>
            {job.last_error && <p className="error-text">{job.last_error}</p>}
          </div>
          {job.status === 'failed' && user.role === 'admin' &&
            <button className="secondary" disabled={busy}
              onClick={() => mutate(`/operations/notifications/${job.id}/retry`, 'POST', undefined, 'Notification queued for retry.')}>
              Retry
            </button>}
        </li>)}
      </ul>
      <h3>Postmortem</h3>
      {canEdit && resolved ? <Form key={incident.postmortem} disabled={busy}
        onSubmit={({ postmortem }) => mutate(`/incidents/${incident.id}/postmortem`, 'PUT',
          { postmortem }, 'Postmortem saved.')}>
        <TextArea label="Postmortem notes" name="postmortem" maxLength={20000} rows={6}
          defaultValue={incident.postmortem} placeholder="Impact, root cause, fix, and prevention" />
        <button>Save postmortem</button>
      </Form> : <p className="description muted">
        {incident.postmortem || (resolved ? 'No postmortem recorded.' : 'Resolve the incident to write a postmortem.')}
      </p>}
    </Panel>
  );
}
