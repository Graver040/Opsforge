import { Router } from 'express';
import { alertTopic, producer } from '../config/kafka.js';
import pool from '../config/db.js';
import { isAlertId, readIncident } from '../incidents.js';
import requireAuth from '../middleware/auth.middleware.js';
import { requireOperator } from '../middleware/roles.js';

const router = Router();
let connecting;

router.post('/', requireAuth, requireOperator, async (request, response) => {
  const incident = readIncident(request.body);
  const alertId = request.body?.alert_id;
  if (!incident || !isAlertId(alertId)) {
    return response.status(400).json({ error: 'Provide a UUID alert_id, service_id string, title, and severity (SEV-1 to SEV-4).' });
  }

  const service = await pool.query('SELECT id FROM services WHERE id = $1', [incident.service_id]);
  if (!service.rowCount) return response.status(404).json({ error: 'Service not found.' });

  const event = { ...incident, alert_id: alertId.toLowerCase(), created_by: request.user.id };
  try {
    connecting ??= producer.connect().catch((error) => {
      connecting = undefined;
      throw error;
    });
    await connecting;
    await producer.send({
      topic: alertTopic,
      messages: [{ key: incident.service_id, value: JSON.stringify(event) }],
    });
  } catch (error) {
    console.error('Alert publish failed:', error.message);
    return response.status(503).json({ error: 'Alert could not be confirmed. Retry with the same alert_id.' });
  }

  return response.status(202).json({ alert_id: event.alert_id, status: 'queued' });
});

export default router;
