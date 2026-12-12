import { describe, expect, it, vi } from 'vitest';
import type { AcpBackendOptions } from '../acp/AcpBackend';

const mocks = vi.hoisted(() => ({ createBackend: vi.fn() }));
vi.mock('../acp/AcpBackend', () => ({
  AcpBackend: class {
    constructor(public options: AcpBackendOptions) { mocks.createBackend(options); }
  },
}));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));
vi.mock('@/antigravity/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/antigravity/constants')>()),
  resolveAntigravityCommand: () => '/opt/agy/agy',
}));
import { ANTIGRAVITY_ACP_MODES, AntigravityTransport, antigravityMcpToolName, antigravityStepsToTodos, createAntigravityBackend, resolveAntigravityAcpMode, unwrapAntigravityMcpCall } from './antigravity';

describe('createAntigravityBackend', () => {
  it('passes systemPrompt via ACP _meta.antigravity.systemPrompt.append when provided', () => {
    createAntigravityBackend({ cwd: '/work', systemPrompt: '  # Options\nUse options  ' });
    expect(mocks.createBackend).toHaveBeenLastCalledWith(expect.objectContaining({
      agentName: 'antigravity',
      cwd: '/work',
      command: '/opt/agy/agy',
      args: ['acp'],
      sessionMeta: {
        antigravity: {
          systemPrompt: { append: '# Options\nUse options' },
        },
      },
    }));
  });

  it('omits sessionMeta when systemPrompt is empty or absent', () => {
    createAntigravityBackend({ cwd: '/work', systemPrompt: '   ' });
    const lastOptions = mocks.createBackend.mock.calls.at(-1)?.[0] as AcpBackendOptions;
    expect(lastOptions.sessionMeta).toBeUndefined();
  });

  it('forwards resumeSessionId and resumeMethod to AcpBackend', () => {
    createAntigravityBackend({ cwd: '/work', resumeSessionId: 'agy-sess-1', resumeMethod: 'resume' });
    expect(mocks.createBackend).toHaveBeenLastCalledWith(expect.objectContaining({
      resumeSessionId: 'agy-sess-1',
      resumeMethod: 'resume',
    }));
  });
});

const transport = new AntigravityTransport('antigravity');
const identify = (kind: string, rawInput: unknown, title = '') => transport.identifyToolCall({ kind, title, rawInput });

describe('AntigravityTransport.identifyToolCall', () => {
  it("gives agy's tools the names and input of the app's cards", () => {
    expect(identify('execute', { CommandLine: 'ls -la', WaitMsBeforeAsync: 500, toolSummary: 'List files' }, 'ls -la'))
      .toEqual({ name: 'Bash', input: { command: 'ls -la', description: 'List files' } });
    expect(identify('read', { Path: '/a.ts' }, 'File a.ts')).toEqual({ name: 'Read', input: { file_path: '/a.ts' } });
    expect(identify('edit', { Path: '/a.ts', Target: 'x', Replacement: 'y' }, 'File a.ts'))
      .toEqual({ name: 'Edit', input: { file_path: '/a.ts', old_string: 'x', new_string: 'y' } });
    expect(identify('edit', {
      Path: '/a.ts',
      Edits: [
        { Target: 'a', Replacement: 'b' },
        { Target: 'c', Replacement: 'd' },
      ],
    }, 'File a.ts')).toEqual({
      name: 'MultiEdit',
      input: {
        file_path: '/a.ts',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'c', new_string: 'd' },
        ],
      },
    });
    expect(identify('edit', { Path: '/a.ts', Content: 'hi' }, 'File a.ts'))
      .toEqual({ name: 'Write', input: { file_path: '/a.ts', content: 'hi' } });
    expect(identify('search', { query: 'happy next', domain: 'github.com' }, '"happy next" on Web'))
      .toEqual({ name: 'WebSearch', input: { query: 'happy next', allowed_domains: ['github.com'] } });
    expect(identify('search', { query: 'happy next' }, '"happy next" on Web'))
      .toEqual({ name: 'WebSearch', input: { query: 'happy next' } });
  });

  it('leaves out fields agy did not send', () => {
    expect(identify('execute', { CommandLine: 'ls' })).toEqual({ name: 'Bash', input: { command: 'ls' } });
  });

  it('names MCP tools by their title, without agy\'s summary in the input', () => {
    expect(identify('other', { title: 'Notes', toolSummary: 'Set chat session title' }, 'Run mcp_happy_change_title'))
      .toEqual({ name: 'mcp__happy__change_title', input: { title: 'Notes' } });
  });

  it('unwraps agy lazy call_mcp_tool payloads into mcp__<server>__<tool> with flat arguments', () => {
    expect(identify('execute', {
      ServerName: 'happy',
      ToolName: 'preview_html',
      Arguments: { filePath: '/tmp/demo.html', title: 'Demo' },
    }, 'MCP Tool preview_html')).toEqual({
      name: 'mcp__happy__preview_html',
      input: { filePath: '/tmp/demo.html', title: 'Demo' },
    });

    expect(identify('execute', {
      ServerName: 'happy',
      ToolName: 'change_title',
      Arguments: { title: 'New title' },
    }, 'Allow MCP Tool change_title?')).toEqual({
      name: 'mcp__happy__change_title',
      input: { title: 'New title' },
    });

    expect(identify('execute', {
      ServerName: 'happy',
      ToolName: 'orchestrator_get_context',
    }, 'MCP Tool orchestrator_get_context')).toEqual({
      name: 'mcp__happy__orchestrator_get_context',
      input: {},
    });

    expect(identify('execute', {
      ServerName: 'happy',
      ToolName: 'preview_html',
      Arguments: '{"filePath":"/tmp/demo.html","title":"Demo"}',
    }, 'MCP Tool preview_html')).toEqual({
      name: 'mcp__happy__preview_html',
      input: { filePath: '/tmp/demo.html', title: 'Demo' },
    });
  });

  it('does not unwrap unrelated payloads lacking Arguments and MCP Tool title', () => {
    expect(unwrapAntigravityMcpCall({ ServerName: 'happy', ToolName: 'preview_html' }, 'Some other tool')).toBeNull();
    expect(unwrapAntigravityMcpCall({ ServerName: '', ToolName: 'preview_html', Arguments: {} }, 'MCP Tool preview_html')).toBeNull();
    expect(unwrapAntigravityMcpCall({ ServerName: 'happy', ToolName: 'preview_html', Arguments: 'not-json' }, 'MCP Tool preview_html'))
      .toEqual({ name: 'mcp__happy__preview_html', input: {} });
  });

  it('maps update_steps to TodoWrite with backward-compatible statuses and stepStatus for skipped/failed', () => {
    expect(identify('other', {
      steps: [
        { title: 'Inspect codebase', status: 'done' },
        { title: 'Edit CLI adapter', status: 'in_progress' },
        { title: 'Optional cleanup', status: 'skipped' },
        { title: 'Run flaky test', status: 'failed' },
        { title: 'Ship release', status: 'pending' },
      ],
    }, 'Run update_steps')).toEqual({
      name: 'TodoWrite',
      input: {
        todos: [
          { id: 'step-1', content: 'Inspect codebase', status: 'completed' },
          { id: 'step-2', content: 'Edit CLI adapter', status: 'in_progress' },
          { id: 'step-3', content: 'Optional cleanup', status: 'pending', stepStatus: 'skipped' },
          { id: 'step-4', content: 'Run flaky test', status: 'pending', stepStatus: 'failed' },
          { id: 'step-5', content: 'Ship release', status: 'pending' },
        ],
      },
    });
  });

  it('still identifies Run update_steps with an empty steps array as TodoWrite', () => {
    expect(identify('other', { steps: [] }, 'Run update_steps')).toEqual({
      name: 'TodoWrite',
      input: { todos: [] },
    });
  });

  it('does not misclassify an MCP tool that happens to have a steps field', () => {
    expect(identify('other', { steps: [{ title: 'a', status: 'done' }] }, 'Run mcp_custom_workflow'))
      .toEqual({ name: 'mcp__custom__workflow', input: { steps: [{ title: 'a', status: 'done' }] } });
  });

  it('leaves other tools to their kind', () => {
    expect(identify('search', { Query: 'x' }, 'Search x')).toBeNull();
    expect(identify('search', { query: '   ' }, 'Search')).toBeNull();
    expect(identify('edit', { Path: '/a.ts', Edits: [] }, 'File a.ts')).toBeNull();
    expect(identify('other', {}, 'Run something')).toBeNull();
    expect(identify('other', { steps: [] }, 'Run something')).toBeNull();
  });
});

describe('antigravityStepsToTodos', () => {
  it('normalizes both update_steps and ACP plan payloads', () => {
    expect(antigravityStepsToTodos({
      entries: [
        { content: '  Draft spec  ', status: 'completed', priority: 'high' },
        { content: 'Implement', status: 'inProgress', priority: 'medium' },
        { content: '   ', status: 'pending' },
        { content: 'Unknown status falls back', status: 'weird' },
      ],
    })).toEqual([
      { id: 'step-1', content: 'Draft spec', status: 'completed', priority: 'high' },
      { id: 'step-2', content: 'Implement', status: 'in_progress', priority: 'medium' },
      { id: 'step-3', content: 'Unknown status falls back', status: 'pending' },
    ]);
    expect(antigravityStepsToTodos(null)).toBeNull();
  });
});

describe('antigravityMcpToolName', () => {
  it("names MCP tools the way Happy matches its own", () => {
    expect(antigravityMcpToolName('Run mcp_happy_orchestrator_get_context')).toBe('mcp__happy__orchestrator_get_context');
    expect(antigravityMcpToolName('Run mcp_my-server_do_it')).toBe('mcp__my-server__do_it');
    expect(antigravityMcpToolName('echo hi')).toBeNull();
  });
});

describe('resolveAntigravityAcpMode', () => {
  it('maps every Antigravity permission mode to its agy ACP mode', () => {
    expect(ANTIGRAVITY_ACP_MODES).toEqual({
      default: 'default',
      acceptEdits: 'accept-edits',
      auto: 'auto',
      plan: 'plan',
      yolo: 'default',
    });
    const allModes = new Set(['default', 'accept-edits', 'auto', 'plan']);
    expect(resolveAntigravityAcpMode('default', allModes)).toBe('default');
    expect(resolveAntigravityAcpMode('acceptEdits', allModes)).toBe('accept-edits');
    expect(resolveAntigravityAcpMode('auto', allModes)).toBe('auto');
    expect(resolveAntigravityAcpMode('plan', allModes)).toBe('plan');
    expect(resolveAntigravityAcpMode('yolo', allModes)).toBe('default');
  });

  it('falls back to default when agy does not advertise auto on the host', () => {
    const withoutAuto = new Set(['default', 'accept-edits', 'plan']);
    expect(resolveAntigravityAcpMode('auto', withoutAuto)).toBe('default');
    expect(resolveAntigravityAcpMode('acceptEdits', withoutAuto)).toBe('accept-edits');
    expect(resolveAntigravityAcpMode('plan', withoutAuto)).toBe('plan');
    expect(resolveAntigravityAcpMode('auto', null)).toBe('auto');
  });
});
