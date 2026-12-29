import { describe, expect, it } from 'vitest';

import { dropSessionEnv } from './sessionEnv';

describe('dropSessionEnv', () => {
  it('removes Happy session state while preserving host config', () => {
    const env: NodeJS.ProcessEnv = {
      HAPPY_CLAUDE_RESUME_SESSION_ID: '65416e85-e27d-4e7c-aa99-44a60034b712',
      HAPPY_CLAUDE_SKIP_FORK_SESSION: '1',
      HAPPY_CLAUDE_BACKFILL: '1',
      HAPPY_SESSION_ID: 'cmxl74lpq0bo3k756znor1dn3',
      HAPPY_SESSION_TITLE: 'An earlier session',
      HAPPY_SESSION_BRIDGE_URL: 'http://127.0.0.1:33425',
      HAPPY_SESSION_BRIDGE_TOKEN: 'bridge-token',
      HAPPY_INITIAL_PERMISSION_MODE: 'yolo',
      HAPPY_INITIAL_MODEL_MODE: 'claude-opus-4-6:high',
      HAPPY_INITIAL_NOTIFICATIONS_MUTED: '1',
      HAPPY_WAKE_IN_PLACE: '1',
      HAPPY_WAKE_SESSION_TAG: 'tag-hibernated-1',
      HAPPY_WAKE_ENCRYPTION_KEY: 'base64-key',
      HAPPY_WAKE_FUTURE_FIELD: 'x',
      HAPPY_QODER_BUILD: 'cn',
      HAPPY_DSH_STEER_PORT: '41234',
      HAPPY_DSH_STEER_TOKEN: 'steer-secret',
      HAPPY_DSH_INTERACTIVE_TOOLS: '1',
      HAPPY_HTTP_MCP_URL: 'http://127.0.0.1:44331/',
      HAPPY_SESSION_PEER_PRIVATE: '1',
      HAPPY_SESSION_PEER_MAX_HOPS: '3',
      HAPPY_SESSION_FUTURE_FIELD: 'x',
      HAPPY_SUBSESSION_FUTURE_FIELD: 'x',
      HAPPY_SUBSESSION_PARENT_ID: 'cmxl74lpq0bo3k756znor1dn3',
      HAPPY_SUBSESSION_ROOT_ID: 'cmxl74lpq0bo3k756znor1dn3',
      HAPPY_SUBSESSION_DEPTH: '1',
      HAPPY_SUBSESSION_BATCH_ID: 'batch-1',
      HAPPY_SUBSESSION_BATCH_SIZE: '2',
      HAPPY_SCHEDULED_TASK_BOOTSTRAP: '/tmp/bootstrap.json',
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: '65416e85-e27d-4e7c-aa99-44a60034b712',
      HAPPY_SERVER_URL: 'https://api.example.com',
      HAPPY_HOME_DIR: '/home/me/.happy-next',
      HAPPY_CLI_COMMAND: 'happy',
      HAPPY_ANTIGRAVITY_PATH: '/usr/bin/agy',
      CLAUDE_CONFIG_DIR: '/home/me/.claude',
      CODEX_HOME: '/home/me/.codex',
      DSH_HOME: '/home/me/.dsh',
      ANTIGRAVITY_APP_DATA_DIR: '/home/me/.gemini',
      ANTIGRAVITY_AGENTAPI_EXE: '/home/me/.local/bin/agy',
      CLAUDE_CODE_OAUTH_TOKEN: 'token',
      PATH: '/usr/bin',
    };

    dropSessionEnv(env);

    expect(env).toEqual({
      HAPPY_SESSION_PEER_PRIVATE: '1',
      HAPPY_SESSION_PEER_MAX_HOPS: '3',
      HAPPY_SERVER_URL: 'https://api.example.com',
      HAPPY_HOME_DIR: '/home/me/.happy-next',
      HAPPY_CLI_COMMAND: 'happy',
      HAPPY_ANTIGRAVITY_PATH: '/usr/bin/agy',
      CLAUDE_CONFIG_DIR: '/home/me/.claude',
      CODEX_HOME: '/home/me/.codex',
      DSH_HOME: '/home/me/.dsh',
      ANTIGRAVITY_APP_DATA_DIR: '/home/me/.gemini',
      ANTIGRAVITY_AGENTAPI_EXE: '/home/me/.local/bin/agy',
      CLAUDE_CODE_OAUTH_TOKEN: 'token',
      PATH: '/usr/bin',
    });
  });
});
