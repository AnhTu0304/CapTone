-- Migration: Seed POL-RESTART-DEPLOYMENT policy and link to RESTART_DEPLOYMENT action type
-- Ensures CapTone can auto-execute RESTART_DEPLOYMENT when AI recommends it for application_failure (HTTP 5xx).

INSERT INTO healing_policies (
  id,
  organization_id,
  environment_id,
  name,
  description,
  trigger_type,
  risk_type,
  execution_mode,
  risk_level,
  confidence_threshold,
  cooldown_seconds,
  max_retries,
  requires_approval,
  is_active,
  created_by
)
SELECT
  'b0000000-0000-0000-0000-000000000009'::uuid,
  '00000000-0000-0000-0000-000000000001'::uuid,
  NULL,
  'POL-RESTART-DEPLOYMENT',
  'Automatically performs a rolling restart of a Kubernetes Deployment when application failures (e.g., transient HTTP 5xx spikes) occur.',
  'AI Prediction',
  'State-Preserving',
  'AUTO',
  'LOW',
  0.6500,
  60,
  2,
  false,
  true,
  'd3a26d55-0b9f-48e7-a328-846badf96cd7'::uuid
WHERE NOT EXISTS (
  SELECT 1 FROM healing_policies WHERE name = 'POL-RESTART-DEPLOYMENT'
);

INSERT INTO policy_actions (
  id,
  policy_id,
  action_type_id,
  priority,
  is_enabled,
  configuration
)
SELECT
  'ea23651b-3b29-4c87-8ab5-c320052c9dd9'::uuid,
  p.id,
  hat.id,
  1,
  true,
  '{}'::jsonb
FROM healing_policies p
JOIN healing_action_types hat ON hat.id = 'd0000000-0000-0000-0000-000000000009'::uuid
WHERE p.name = 'POL-RESTART-DEPLOYMENT'
  AND NOT EXISTS (
    SELECT 1 FROM policy_actions pa
    WHERE pa.policy_id = p.id AND pa.action_type_id = hat.id
  );
