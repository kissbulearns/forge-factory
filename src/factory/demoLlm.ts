import type { ChatRequest, ChatResult, LlmClient } from '../core/llm';
import type { ChatMessage, ToolCall } from '../core/types';
import { AbortError } from '../core/types';

/**
 * A scripted stand-in for the model, used only with --demo. It makes real tool calls so the whole
 * factory path runs (jobs, events, approvals, gate, publish), but its words are canned. Every reply
 * says so. It exists for rehearsal and tests on a machine with no model access.
 */
type Step = { calls: Array<[string, Record<string, unknown>]> } | { text: string | ((tools: string[]) => string) };

const call = (name: string, args: Record<string, unknown> = {}): Step => ({ calls: [[name, args]] });
const NOTE = '*Demo mode: a scripted stand-in wrote this reply. The tool calls and their results above are real.*';
const firstLines = (tools: string[], n = 14): string => (tools[tools.length - 1] ?? '').split('\n').slice(0, n).join('\n');

function script(system: string, user: string): Step[] {
  if (system.startsWith('You are the intake stage')) {
    return [call('list_dir', { path: '.' }), call('submit_stage', { verdict: 'accept', risk: 'low', summary: 'The request is clear and small enough to build as one change.', body: `## Scope\n${user.slice(0, 600)}\n\n## Risk\nLow: one additive file, no configuration or data change.` }), { text: 'Intake complete.' }];
  }
  if (system.startsWith('You are the spec writer')) {
    return [call('submit_stage', { summary: 'Add one file recording the requested change, and nothing else.', body: '## Goal\nRecord the change request in the application folder.\n\n## Files\n- `FACTORY_CHANGE.md` (new)\n\n## Acceptance criteria\n- The file exists and contains the request text.\n- No other file changes.' }), { text: 'Spec written.' }];
  }
  if (system.startsWith('You are the builder')) {
    return [
      call('write_file', { path: 'FACTORY_CHANGE.md', content: `# Change made by the factory (demo)\n\nBuilt ${new Date().toISOString()}.\n\nThis file was written by the scripted demo builder to show the pipeline end to end.\n` }),
      call('submit_stage', { summary: 'Created FACTORY_CHANGE.md as the spec asks.', body: '## Changed\n- `FACTORY_CHANGE.md` (new)\n\n## Verified\nThe gate runs the catalog checks next.' }),
      { text: 'Build complete.' },
    ];
  }
  if (system.startsWith('You are the code reviewer')) {
    return [call('submit_stage', { verdict: 'pass', summary: 'The diff matches the spec: one new file, nothing else touched.', body: '## Findings\nNone.' }), { text: 'Review complete.' }];
  }
  const u = user.toLowerCase();
  if (/codebase|analy[sz]e|profile/.test(u) && /save_app_profile/.test(user)) {
    const id = /application "([^"]+)"/.exec(user)?.[1] ?? '';
    return [
      call('list_dir', { path: '.' }),
      call('save_app_profile', { app_id: id, profile: `# Profile (demo)\n\nThis profile was written by the scripted demo model after listing the root folder of the codebase. A real analysis reads the README, entry points, configuration and tests, and cites file paths for each statement.\n\n## Layout\nSee the folder listing recorded in the job transcript.\n\n## Build and test\nNot determined in demo mode.`, suggested: { notes: 'Demo suggestion: confirm build and test commands by hand.' } }),
      { text: (t) => `I listed the codebase and saved a placeholder profile. A real model would read the code and fill it in.\n\n\`\`\`\n${firstLines(t.slice(0, 1))}\n\`\`\`\n\n${NOTE}` },
    ];
  }
  if (/financ|timecard|billing|revenue/.test(u)) return [call('use_skill', { id: 'financial-services-app' }), { text: (t) => `I loaded the Financial Services App skill. It is still a template, so nothing in it is verified against an org yet.\n\n${firstLines(t, 6)}\n\n${NOTE}` }];
  if (/ticket|case|sla|backlog/.test(u)) return [call('use_skill', { id: 'service-cloud-case-management' }), { text: (t) => `I loaded the Service Cloud Case Management skill. It is still a template, so nothing in it is verified against an org yet.\n\n${firstLines(t, 6)}\n\n${NOTE}` }];
  if (/inventor|server|iis|site|scheduled|task|what runs|what is running/.test(u)) {
    return [call('get_inventory', { refresh: true }), { text: (t) => `Here is what the scan found. ${(t[0] ?? '').split('\n')[0].replace('SUMMARY: ', '')}\n\n\`\`\`\n${firstLines(t, 24)}\n\`\`\`\n\nAnything marked UNMAPPED is not in the catalog yet, so I will not guess where its source lives. Open the Inventory page to review and add entries.\n\n${NOTE}` }];
  }
  if (/catalog|tool|application|app|where|publish|source|status|deploy/.test(u)) return [call('catalog_list'), { text: (t) => `This is what the catalog holds right now.\n\n\`\`\`\n${firstLines(t, 30)}\n\`\`\`\n\n${NOTE}` }];
  return [call('list_dir', { path: '.' }), { text: (t) => `I looked at the workspace for this job.\n\n\`\`\`\n${firstLines(t, 20)}\n\`\`\`\n\nAsk me about the server inventory, the application catalog, or a skill such as the Financial Services App.\n\n${NOTE}` }];
}

export class DemoLlm implements LlmClient {
  async chat(req: ChatRequest): Promise<ChatResult> {
    const messages = req.messages;
    const system = messages[0]?.role === 'system' ? (messages[0].content ?? '') : '';
    if (system.startsWith('You are compacting')) return done('Demo compaction: earlier steps were summarised.', []);
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUser = i;
        break;
      }
    }
    const after: ChatMessage[] = messages.slice(lastUser + 1);
    const stepIndex = after.filter((m) => m.role === 'assistant').length;
    const tools = after.filter((m) => m.role === 'tool').map((m) => m.content ?? '');
    const steps = script(system, messages[lastUser]?.content ?? '');
    const step = steps[Math.min(stepIndex, steps.length - 1)];
    await pause(350, req.signal);
    if ('calls' in step && req.tools?.length) {
      const calls: ToolCall[] = step.calls
        .filter(([name]) => req.tools!.some((t) => t.function.name === name))
        .map(([name, args], i) => ({ id: `demo_${Date.now().toString(36)}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }));
      if (calls.length) return done('', calls);
    }
    const text = 'text' in step ? (typeof step.text === 'function' ? step.text(tools) : step.text) : 'Done.';
    for (const word of text.split(/(?<=\s)/)) {
      await pause(14, req.signal);
      req.onText?.(word);
    }
    return done(text, []);
  }
}

const done = (content: string, toolCalls: ToolCall[]): ChatResult => ({ content, toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { input: 1200, cachedInput: 0, output: Math.ceil(content.length / 4) + 40 } });

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError());
    setTimeout(() => (signal?.aborted ? reject(new AbortError()) : resolve()), ms);
  });
}
