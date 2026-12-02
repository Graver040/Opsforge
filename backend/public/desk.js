const byId = (id) => document.getElementById(id);
const notice = byId('notice');
const incidentForm = byId('incident');
let token;
let pendingAlert;
let currentUser;
let currentIncident;
let latestIncidents = [];

function element(tag, text) {
  return Object.assign(document.createElement(tag), { textContent: text });
}

function options(selector, records, label = 'name') {
  for (const picker of document.querySelectorAll(selector)) {
    const previous = picker.value;
    picker.replaceChildren(new Option('Choose...', ''), ...records.map(
      (record) => new Option(record[label], record.id)));
    if (records.some((record) => record.id === previous)) picker.value = previous;
  }
}

function showSession(user) {
  currentUser = user;
  byId('signin').hidden = Boolean(user);
  byId('signup').hidden = Boolean(user);
  byId('workspace').hidden = !user;
  byId('admin-panel').hidden = user?.role !== 'admin';
  byId('identity').textContent = user ? `Signed in as ${user.name} (${user.role})` : '';
}

async function api(path, method = 'GET', body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  if (response.status === 204) return;
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && token) {
      token = undefined;
      pendingAlert = undefined;
      showSession();
    }
    throw new Error(result.error ?? 'Request failed.');
  }
  return result;
}

async function refresh() {
  const [{ services }, { incidents }, { users }, { teams }, operations, { policies }] =
    await Promise.all([api('/services'), api('/incidents'), api('/teams/users'),
      api('/teams'), api('/operations'), api('/operations/policies')]);
  options('.service-picker', services);
  options('.user-picker', users);
  options('.team-picker', teams);
  byId('stats').textContent = `${operations.summary.active} active / ${operations.summary.total} total / ${operations.summary.breached} with SLA breaches`;
  byId('queue').textContent = `Email mode: ${operations.notification_mode}. Queue: ${operations.notifications.map((row) => `${row.status}: ${row.count}`).join(', ') || 'empty'}. Dead letters: ${operations.dead_letters}.`;
  byId('team-list').replaceChildren(...teams.map((team) =>
    element('li', `${team.name}: ${team.members.map((member) => member.name).join(', ')}`)));
  byId('policy-list').replaceChildren(...policies.map((policy) =>
    element('li', `${policy.severity}: acknowledge ${policy.acknowledge_seconds}s, resolve ${policy.resolve_seconds}s, escalate every ${policy.escalation_seconds}s`)));
  if (currentUser?.role === 'admin') {
    const { dead_letters } = await api('/operations/dead-letters');
    byId('dead-letters').replaceChildren(...dead_letters.map((letter) =>
      element('li', `Dead letter #${letter.id}: ${letter.reason}`)));
  }
  const picker = byId('service-picker');
  const selected = picker.value;
  picker.replaceChildren(new Option('Choose a service', ''), ...services.map(
    (service) => new Option(service.name, service.id),
  ));
  if (services.some((service) => service.id === selected)) picker.value = selected;
  latestIncidents = incidents;
  renderIncidents();
  if (currentIncident) await showIncident(currentIncident);
}

function renderIncidents() {
  const incidents = latestIncidents.filter((incident) =>
    !byId('status-filter').value || incident.status === byId('status-filter').value);
  const list = byId('incidents');
  list.replaceChildren();
  if (!incidents.length) list.append(Object.assign(document.createElement('li'), { textContent: 'No incidents yet.' }));
  for (const incident of incidents) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `#${incident.id} · ${incident.severity} · ${incident.status} · ${incident.service_name} · ${incident.title} · ${incident.assignee_name || 'Unassigned'} · escalation ${incident.escalation_level}`;
    item.append(label);
    const details = element('button', 'Details');
    details.addEventListener('click', () => run(details, () => showIncident(incident.id)));
    item.append(details);
    if (incident.status !== 'RESOLVED' && currentUser?.role !== 'viewer') {
      const action = incident.status === 'OPEN' ? 'acknowledge' : 'resolve';
      const button = document.createElement('button');
      button.textContent = action === 'acknowledge' ? 'Acknowledge' : 'Resolve';
      button.addEventListener('click', () => run(button, async () => {
        await api(`/incidents/${incident.id}/${action}`, 'PATCH');
        await refresh();
      }));
      item.append(button);
    }
    list.append(item);
  }
}

async function showIncident(id) {
  const { incident, events, notifications } = await api(`/incidents/${id}`);
  currentIncident = id;
  byId('detail-panel').hidden = false;
  byId('detail-heading').textContent = `#${incident.id}: ${incident.title}`;
  byId('detail-description').textContent = incident.description;
  byId('detail-deadlines').textContent = `Acknowledge by ${new Date(incident.acknowledge_by).toLocaleString()}; resolve by ${new Date(incident.resolve_by).toLocaleString()}.`;
  byId('assign').elements.incident_id.value = id;
  byId('assign').elements.user_id.value = incident.assigned_to;
  byId('assign').hidden = incident.status === 'RESOLVED' || currentUser.role === 'viewer';
  byId('postmortem').elements.incident_id.value = id;
  byId('postmortem').elements.postmortem.value = incident.postmortem;
  byId('postmortem').querySelector('button').disabled = incident.status !== 'RESOLVED' || currentUser.role === 'viewer';
  byId('timeline').replaceChildren(...events.map((event) => element('li',
    `${new Date(event.created_at).toLocaleString()} · ${event.event_type} · ${event.actor_name || 'System'} · ${JSON.stringify(event.details)}`)));
  byId('deliveries').replaceChildren(...notifications.map((job) => {
    const item = element('li', `#${job.id} ${job.kind}: ${job.status}, ${job.attempts} attempts ${job.last_error || ''}`);
    if (job.status === 'failed' && currentUser.role === 'admin') {
      const retry = element('button', 'Retry');
      retry.addEventListener('click', () => run(retry, async () => {
        await api(`/operations/notifications/${job.id}/retry`, 'POST');
        await showIncident(id);
      }));
      item.append(retry);
    }
    return item;
  }));
}

async function run(button, task) {
  notice.textContent = '';
  if (button) button.disabled = true;
  try {
    await task();
  } catch (error) {
    notice.textContent = error.message;
  } finally {
    if (button) button.disabled = false;
  }
}

function submit(form, handler) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const buttons = Array.from(form.querySelectorAll('button'));
    for (const button of buttons) button.disabled = true;
    void run(null, () => handler(Object.fromEntries(new FormData(form)), event.submitter?.value))
      .finally(() => { for (const button of buttons) button.disabled = false; });
  });
}

submit(byId('login'), async (credentials) => {
  const session = await api('/auth/login', 'POST', credentials);
  token = session.token;
  byId('login').reset();
  showSession(session.user);
  await refresh();
});

submit(byId('register'), async (credentials) => {
  await api('/auth/register', 'POST', credentials);
  byId('register').reset();
  notice.textContent = 'Account created. Sign in above.';
});

submit(byId('team'), async (team) => {
  await api('/teams', 'POST', team);
  byId('team').reset();
  await refresh();
});
submit(byId('membership'), async ({ team_id, user_id, escalation }) => {
  await api(`/teams/${team_id}/members`, 'POST', { user_id, escalation: escalation === 'on' });
  await refresh();
});
submit(byId('ownership'), async ({ service_id, team_id, on_call_id }) => {
  await api(`/services/${service_id}/ownership`, 'PATCH', { team_id, on_call_id });
  notice.textContent = 'Service ownership updated.';
  await refresh();
});
submit(byId('assign'), async ({ incident_id, user_id }) => {
  await api(`/incidents/${incident_id}/assign`, 'PATCH', { user_id });
  await refresh();
});
submit(byId('postmortem'), async ({ incident_id, postmortem }) => {
  await api(`/incidents/${incident_id}/postmortem`, 'PUT', { postmortem });
  notice.textContent = 'Postmortem saved.';
  await refresh();
});
submit(byId('role'), async ({ user_id, role }) => {
  await api(`/teams/users/${user_id}/role`, 'PATCH', { role });
  await refresh();
});
submit(byId('policy'), async ({ severity, ...durations }) => {
  await api(`/operations/policies/${severity}`, 'PUT',
    Object.fromEntries(Object.entries(durations).map(([key, value]) => [key, Number(value)])));
  await refresh();
});
byId('status-filter').addEventListener('change', renderIncidents);

submit(byId('service'), async (service) => {
  await api('/services', 'POST', service);
  byId('service').reset();
  notice.textContent = 'Service added.';
  await refresh();
});

submit(incidentForm, async (incident, mode) => {
  if (mode === 'alert') {
    const fingerprint = JSON.stringify(incident);
    if (pendingAlert?.fingerprint !== fingerprint) {
      pendingAlert = { fingerprint, id: crypto.randomUUID() };
    }
    await api('/alerts', 'POST', { ...incident, alert_id: pendingAlert.id });
    pendingAlert = undefined;
    notice.textContent = 'Alert queued. Refresh shortly to see the incident.';
  } else {
    await api('/incidents', 'POST', incident);
    notice.textContent = 'Incident created.';
  }
  incidentForm.reset();
  await refresh();
});

byId('refresh').addEventListener('click', (event) => run(event.currentTarget, refresh));
byId('logout').addEventListener('click', (event) => run(event.currentTarget, async () => {
  await api('/auth/logout', 'POST');
  token = undefined;
  pendingAlert = undefined;
  showSession();
}));
