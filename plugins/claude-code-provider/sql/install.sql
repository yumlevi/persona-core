DELETE FROM attributes
WHERE aspect_id = (SELECT id FROM aspects WHERE node_id='ref-api-keys' AND name='available_keys')
  AND content LIKE 'CLAUDE_CODE_OAUTH_TOKEN%';
INSERT INTO attributes (aspect_id, content, importance, source, extracted_with)
SELECT
  (SELECT id FROM aspects WHERE node_id='ref-api-keys' AND name='available_keys'),
  'CLAUDE_CODE_OAUTH_TOKEN — Optional setup-token for Claude Code Subscription provider (claude-sub/*)', 7, 'seed', 'claude-code-provider'
WHERE EXISTS (SELECT 1 FROM aspects WHERE node_id='ref-api-keys' AND name='available_keys');
