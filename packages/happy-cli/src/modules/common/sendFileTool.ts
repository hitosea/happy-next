import { z } from 'zod';
import { SEND_FILE_MAX_FILES } from 'happy-wire';

/**
 * The `send_file` MCP tool: hands files to the user in the chat. The tool itself only checks the
 * paths; the CLI grants and describes the files as the call goes out (see sharedFileStore).
 */
export const SEND_FILE_TOOL_SCHEMA = {
  description: `Send files to the user, who can open or save them. Up to ${SEND_FILE_MAX_FILES} files per call; each must already exist on this machine.`,
  title: 'Send File',
  inputSchema: {
    files: z.array(z.object({
      path: z.string().min(1).describe('Absolute path of an existing local file'),
    })).min(1).max(SEND_FILE_MAX_FILES),
  },
} as const;
