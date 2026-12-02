CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name VARCHAR(100) NOT NULL CHECK (length(trim(name)) > 0),
  email VARCHAR(255) NOT NULL UNIQUE
    CHECK (email = lower(trim(email)) AND length(email) > 0),
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE
    CHECK (name = lower(trim(name)) AND length(name) > 0),
  description TEXT NOT NULL DEFAULT '',
  created_by BIGINT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS incidents (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service_id BIGINT NOT NULL REFERENCES services(id),
  alert_id UUID,
  title VARCHAR(200) NOT NULL CHECK (length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  severity VARCHAR(5) NOT NULL CHECK (severity IN ('SEV-1', 'SEV-2', 'SEV-3', 'SEV-4')),
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_by BIGINT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  acknowledged_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  UNIQUE (service_id, alert_id),
  CHECK (
    (status = 'OPEN' AND acknowledged_at IS NULL AND resolved_at IS NULL)
    OR (status = 'ACKNOWLEDGED' AND acknowledged_at IS NOT NULL AND resolved_at IS NULL)
    OR (status = 'RESOLVED' AND acknowledged_at IS NOT NULL AND resolved_at IS NOT NULL)
  )
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'operator'
  CHECK (role IN ('admin', 'operator', 'viewer'));

CREATE TABLE IF NOT EXISTS teams (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  lead_id BIGINT NOT NULL REFERENCES users(id),
  escalation_user_id BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS team_members (
  team_id BIGINT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id),
  PRIMARY KEY (team_id, user_id)
);
ALTER TABLE services ADD COLUMN IF NOT EXISTS team_id BIGINT REFERENCES teams(id);
ALTER TABLE services ADD COLUMN IF NOT EXISTS on_call_id BIGINT REFERENCES users(id);

CREATE TABLE IF NOT EXISTS sla_policies (
  severity VARCHAR(5) PRIMARY KEY,
  acknowledge_seconds INTEGER NOT NULL CHECK (acknowledge_seconds BETWEEN 10 AND 86400),
  resolve_seconds INTEGER NOT NULL CHECK (resolve_seconds BETWEEN 10 AND 604800),
  escalation_seconds INTEGER NOT NULL CHECK (escalation_seconds BETWEEN 10 AND 86400)
);
INSERT INTO sla_policies VALUES
  ('SEV-1', 300, 3600, 300), ('SEV-2', 900, 14400, 600),
  ('SEV-3', 3600, 86400, 1800), ('SEV-4', 14400, 172800, 3600)
ON CONFLICT DO NOTHING;

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS assigned_to BIGINT REFERENCES users(id);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS acknowledge_by TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS resolve_by TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS next_escalation_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS escalation_level INTEGER NOT NULL DEFAULT 0;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS acknowledgement_breached_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS resolution_breached_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS postmortem TEXT NOT NULL DEFAULT '';
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS escalation_seconds INTEGER;
UPDATE incidents SET escalation_seconds = policy.escalation_seconds
FROM sla_policies policy WHERE incidents.severity = policy.severity AND incidents.escalation_seconds IS NULL;
ALTER TABLE incidents ALTER COLUMN escalation_seconds SET NOT NULL;
CREATE INDEX IF NOT EXISTS incidents_status_page ON incidents (status, id DESC);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS incidents_acknowledgement_due ON incidents (acknowledge_by)
  WHERE status = 'OPEN' AND acknowledgement_breached_at IS NULL;
CREATE INDEX IF NOT EXISTS incidents_resolution_due ON incidents (resolve_by)
  WHERE status != 'RESOLVED' AND resolution_breached_at IS NULL;

CREATE TABLE IF NOT EXISTS incident_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id BIGINT NOT NULL REFERENCES incidents(id),
  event_type TEXT NOT NULL,
  actor_id BIGINT REFERENCES users(id),
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS incident_events_lookup ON incident_events (incident_id, id);

CREATE TABLE IF NOT EXISTS notification_jobs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id BIGINT NOT NULL REFERENCES incidents(id),
  recipient_id BIGINT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'preview', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_error TEXT,
  provider_id TEXT,
  delivery_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS notification_jobs_pending ON notification_jobs (available_at)
  WHERE status = 'pending';
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS lease_token UUID;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS first_attempt_at TIMESTAMPTZ;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS dispatch_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS publish_token UUID;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS publish_lease_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS notification_outbox_due ON notification_jobs (available_at, id)
  WHERE status = 'pending' AND published_at IS NULL;
UPDATE notification_jobs SET first_attempt_at = created_at
WHERE attempts > 0 AND first_attempt_at IS NULL;
CREATE INDEX IF NOT EXISTS notification_jobs_incident ON notification_jobs (incident_id, id);
CREATE INDEX IF NOT EXISTS incidents_due ON incidents (next_escalation_at)
  WHERE status != 'RESOLVED';

CREATE TABLE IF NOT EXISTS dead_letters (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic TEXT NOT NULL,
  partition_id INTEGER NOT NULL,
  message_offset TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (topic, partition_id, message_offset)
);

CREATE OR REPLACE FUNCTION initialize_incident() RETURNS TRIGGER AS $$
DECLARE policy sla_policies%ROWTYPE;
BEGIN
  SELECT * INTO STRICT policy FROM sla_policies WHERE severity = NEW.severity;
  NEW.assigned_to := COALESCE(NEW.assigned_to,
    (SELECT COALESCE(on_call_id, created_by) FROM services WHERE id = NEW.service_id),
    NEW.created_by);
  NEW.acknowledge_by := NEW.created_at + make_interval(secs => policy.acknowledge_seconds);
  NEW.resolve_by := NEW.created_at + make_interval(secs => policy.resolve_seconds);
  NEW.next_escalation_at := NEW.acknowledge_by;
  NEW.escalation_seconds := policy.escalation_seconds;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS initialize_incident_trigger ON incidents;
CREATE TRIGGER initialize_incident_trigger BEFORE INSERT ON incidents
FOR EACH ROW EXECUTE FUNCTION initialize_incident();

CREATE OR REPLACE FUNCTION track_late_response() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.acknowledged_at IS NOT NULL AND NEW.acknowledged_at > NEW.acknowledge_by THEN
    NEW.acknowledgement_breached_at := COALESCE(NEW.acknowledgement_breached_at, NEW.acknowledge_by);
  END IF;
  IF NEW.resolved_at IS NOT NULL AND NEW.resolved_at > NEW.resolve_by THEN
    NEW.resolution_breached_at := COALESCE(NEW.resolution_breached_at, NEW.resolve_by);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS track_late_response_trigger ON incidents;
CREATE TRIGGER track_late_response_trigger BEFORE UPDATE ON incidents
FOR EACH ROW EXECUTE FUNCTION track_late_response();

CREATE OR REPLACE FUNCTION record_incident_change() RETURNS TRIGGER AS $$
DECLARE actor BIGINT;
BEGIN
  actor := NULLIF(current_setting('opsforge.actor_id', true), '')::BIGINT;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO incident_events (incident_id, event_type, actor_id)
      VALUES (NEW.id, 'created', NEW.created_by);
    INSERT INTO notification_jobs (incident_id, recipient_id, kind, dedup_key)
      VALUES (NEW.id, NEW.assigned_to, 'created', 'created:' || NEW.id);
  ELSE
    IF NEW.acknowledgement_breached_at IS NOT NULL AND OLD.acknowledgement_breached_at IS NULL THEN
      INSERT INTO incident_events (incident_id, event_type, actor_id)
        VALUES (NEW.id, 'acknowledgement_sla_breached', actor);
    END IF;
    IF NEW.resolution_breached_at IS NOT NULL AND OLD.resolution_breached_at IS NULL THEN
      INSERT INTO incident_events (incident_id, event_type, actor_id)
        VALUES (NEW.id, 'resolution_sla_breached', actor);
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      INSERT INTO incident_events (incident_id, event_type, actor_id, details)
        VALUES (NEW.id, 'status_changed', actor,
          jsonb_build_object('from', OLD.status, 'to', NEW.status));
      IF NEW.status = 'RESOLVED' THEN
        INSERT INTO notification_jobs (incident_id, recipient_id, kind, dedup_key)
          VALUES (NEW.id, NEW.assigned_to, 'resolved', 'resolved:' || NEW.id)
          ON CONFLICT DO NOTHING;
      END IF;
    END IF;
    IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
      INSERT INTO incident_events (incident_id, event_type, actor_id, details)
        VALUES (NEW.id, 'assigned', actor, jsonb_build_object('user_id', NEW.assigned_to));
      INSERT INTO notification_jobs (incident_id, recipient_id, kind, dedup_key)
        VALUES (NEW.id, NEW.assigned_to, 'assigned',
          'assigned:' || NEW.id || ':' || gen_random_uuid());
    END IF;
    IF NEW.postmortem IS DISTINCT FROM OLD.postmortem THEN
      INSERT INTO incident_events (incident_id, event_type, actor_id)
        VALUES (NEW.id, 'postmortem_updated', actor);
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS record_incident_trigger ON incidents;
CREATE TRIGGER record_incident_trigger AFTER INSERT OR UPDATE ON incidents
FOR EACH ROW EXECUTE FUNCTION record_incident_change();

UPDATE incidents SET
  assigned_to = COALESCE(assigned_to, created_by),
  acknowledge_by = created_at + make_interval(secs => policy.acknowledge_seconds),
  resolve_by = created_at + make_interval(secs => policy.resolve_seconds),
  next_escalation_at = created_at + make_interval(secs => policy.acknowledge_seconds)
FROM sla_policies policy
WHERE incidents.severity = policy.severity AND incidents.acknowledge_by IS NULL;

INSERT INTO incident_events (incident_id, event_type, actor_id)
SELECT id, 'imported', created_by FROM incidents
WHERE NOT EXISTS (SELECT 1 FROM incident_events WHERE incident_id = incidents.id);
