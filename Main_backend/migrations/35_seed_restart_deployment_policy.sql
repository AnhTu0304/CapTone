-- Migration: Seed POL-RESTART-DEPLOYMENT policy and link to RESTART_DEPLOYMENT action type
-- Ensures CapTone can auto-execute RESTART_DEPLOYMENT when AI recommends it for application_failure (HTTP 5xx).
-- Uses dynamic SQL inside DO block so both ('AUTO','MANUAL') and ('AUTOMATIC','MANUAL','SEMI_AUTOMATIC') enum variants succeed cleanly,
-- and skips gracefully on unseeded/fresh CI databases with 0 organizations.

DO $$
DECLARE
  v_mode text;
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1
      FROM pg_enum e
      JOIN pg_type t ON e.enumtypid = t.oid
      WHERE t.typname = 'execution_mode'
        AND e.enumlabel = 'AUTO'
    ) THEN 'AUTO'
    ELSE 'AUTOMATIC'
  END INTO v_mode;

  EXECUTE format(
    $sql$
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
        CASE
          WHEN o.id = '00000000-0000-0000-0000-000000000001'::uuid
            AND NOT EXISTS (SELECT 1 FROM healing_policies WHERE id = 'b0000000-0000-0000-0000-000000000009'::uuid)
          THEN 'b0000000-0000-0000-0000-000000000009'::uuid
          ELSE gen_random_uuid()
        END,
        o.id,
        NULL,
        'POL-RESTART-DEPLOYMENT',
        'Automatically performs a rolling restart of a Kubernetes Deployment when application failures (e.g., transient HTTP 5xx spikes) occur.',
        'AI Prediction',
        'State-Preserving',
        %L::execution_mode,
        'LOW',
        0.6500,
        60,
        2,
        false,
        true,
        (SELECT u.id FROM users u ORDER BY u.created_at ASC LIMIT 1)
      FROM organizations o
      WHERE NOT EXISTS (
        SELECT 1
        FROM healing_policies hp
        WHERE hp.organization_id = o.id
          AND hp.name = 'POL-RESTART-DEPLOYMENT'
      );
    $sql$,
    v_mode
  );
END $$;

INSERT INTO policy_actions (
  id,
  policy_id,
  action_type_id,
  priority,
  is_enabled,
  configuration
)
SELECT
  CASE
    WHEN p.id = 'b0000000-0000-0000-0000-000000000009'::uuid
      AND NOT EXISTS (SELECT 1 FROM policy_actions WHERE id = 'ea23651b-3b29-4c87-8ab5-c320052c9dd9'::uuid)
    THEN 'ea23651b-3b29-4c87-8ab5-c320052c9dd9'::uuid
    ELSE gen_random_uuid()
  END,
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
