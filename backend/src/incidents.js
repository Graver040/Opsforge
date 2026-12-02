import pool from './config/db.js';

const severities = new Set(['SEV-1', 'SEV-2', 'SEV-3', 'SEV-4']);

export function isRecordId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
    BigInt(value) <= 9223372036854775807n;
}

export function readIncident(body) {
  const { service_id, title, description = '', severity } = body ?? {};
  if (!isRecordId(service_id) || typeof title !== 'string' ||
      !title.trim() || title.trim().length > 200 ||
      typeof description !== 'string' || description.length > 2000 ||
      !severities.has(severity)) {
    return null;
  }
  return { service_id, title: title.trim(), description: description.trim(), severity };
}

export function isAlertId(value) {
  return typeof value === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}

export async function createIncident(incident, userId, alertId = null) {
  const result = await pool.query(
    `INSERT INTO incidents (service_id, title, description, severity, created_by, alert_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (service_id, alert_id) DO NOTHING
     RETURNING *`,
    [incident.service_id, incident.title, incident.description, incident.severity, userId, alertId],
  );
  return result.rows[0];
}
