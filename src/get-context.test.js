const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const getContext = require('./get-context');

function mockCore() {
  const outputs = {};
  return {
    setOutput: (k, v) => { outputs[k] = v; },
    outputs,
  };
}

function mockGithub() {
  return {
    rest: {
      pulls: { get: async () => ({ data: { head: { ref: 'feat', sha: 'abc' }, base: { ref: 'main' } } }) },
      issues: { listEventsForTimeline: async () => ({ data: [] }) },
    },
  };
}

describe('getContext', () => {
  let core;
  beforeEach(() => {
    core = mockCore();
    delete process.env.DEFAULT_AGENT;
    process.env.DEFAULT_MODEL = 'codex';
    process.env.DRY_RUN = 'false';
  });

  it('extracts context from issue_comment on a PR', async () => {
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 42, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/42' } },
        comment: { body: '@netlify claude fix it', html_url: 'https://github.com/o/r/issues/42#comment-1' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['issue-number'], 42);
    assert.equal(core.outputs['is-pr'], 'true');
    assert.equal(core.outputs['agent'], 'claude');
    assert.equal(core.outputs['model'], 'claude');
    assert.equal(core.outputs['is-dry-run'], 'false');
  });

  it('does not treat cross-referenced pull requests as linked PR ownership for issue comments', async () => {
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 42, pull_request: null },
        comment: { body: '@netlify claude review this', html_url: 'https://github.com/o/r/issues/42#comment-1' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    const github = {
      rest: {
        pulls: { get: async () => ({ data: { head: { ref: 'feat', sha: 'abc' }, base: { ref: 'main' } } }) },
        issues: {
          listEventsForTimeline: async () => ({
            data: [
              {
                event: 'cross-referenced',
                source: {
                  issue: {
                    number: 58,
                    pull_request: { url: 'https://api.github.com/repos/o/r/pulls/58' },
                  },
                },
              },
            ],
          }),
        },
      },
    };

    await getContext({ github, context, core });

    assert.equal(core.outputs['is-pr'], 'false');
    assert.equal(core.outputs['has-linked-pr'], 'false');
    assert.equal(core.outputs['linked-pr-number'], '');
  });

  for (const eventName of ['pull_request', 'pull_request_target']) {
    it(`extracts PR context from ${eventName} opened`, async () => {
      const context = {
        eventName,
        payload: {
          action: 'opened',
          pull_request: {
            number: 7,
            body: '@netlify claude tidy the README',
            html_url: 'https://github.com/o/r/pull/7',
            head: { ref: 'feat/readme', sha: 'deadbeef' },
            base: { ref: 'main' },
          },
        },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs['issue-number'], 7);
      assert.equal(core.outputs['is-pr'], 'true');
      assert.equal(core.outputs['head-sha'], 'deadbeef');
      assert.equal(core.outputs['base-ref'], 'main');
      assert.equal(core.outputs['agent'], 'claude');
      assert.ok(core.outputs['trigger-text'].includes('◌ https://github.com/o/r/pull/7'));
    });
  }

  it('extracts context from issues event', async () => {
    const context = {
      eventName: 'issues',
      payload: {
        issue: {
          number: 10,
          title: 'Build a page',
          body: '@netlify codex make it nice',
          html_url: 'https://github.com/o/r/issues/10',
        },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['issue-number'], 10);
    assert.equal(core.outputs['is-pr'], 'false');
    assert.equal(core.outputs['model'], 'codex');
  });

  it('preserves issue title spaces when body has @netlify', async () => {
    const context = {
      eventName: 'issues',
      payload: {
        issue: {
          number: 72,
          title: 'Build site',
          body: '@netlify Build a fun retro arcade website',
          html_url: 'https://github.com/o/r/issues/72',
        },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.ok(
      core.outputs['trigger-text'].startsWith('Build site'),
      `Expected title "Build site" but got: ${core.outputs['trigger-text'].split('\n')[0]}`
    );
  });

  it('strips model name from issue title when duplicated', async () => {
    const context = {
      eventName: 'issues',
      payload: {
        issue: {
          number: 73,
          title: '@netlify claude Build a page',
          body: '@netlify claude Build a page with details',
          html_url: 'https://github.com/o/r/issues/73',
        },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.ok(
      core.outputs['trigger-text'].startsWith('Build a page'),
      `Expected clean title but got: ${core.outputs['trigger-text'].split('\n')[0]}`
    );
  });

  it('preserves model name in title when title has no trigger', async () => {
    const context = {
      eventName: 'issues',
      payload: {
        issue: {
          number: 74,
          title: '2026-04-24 Gemini Review',
          body: '@netlify please review and assess current setup',
          html_url: 'https://github.com/o/r/issues/74',
        },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.ok(
      core.outputs['trigger-text'].startsWith('2026-04-24 Gemini Review'),
      `Expected title preserved but got: ${core.outputs['trigger-text'].split('\n')[0]}`
    );
  });

  it('detects dry-run from @netlify preview', async () => {
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 5, pull_request: null },
        comment: { body: '@netlify preview build a page', html_url: 'https://github.com/o/r/issues/5#c' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['is-dry-run'], 'true');
  });

  it('detects dry-run from @netlify dry-run', async () => {
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 5, pull_request: null },
        comment: { body: '@netlify dry-run add a footer', html_url: 'https://github.com/o/r/issues/5#c' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['is-dry-run'], 'true');
  });

  it('detects dry-run from env var', async () => {
    process.env.DRY_RUN = 'true';
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 5, pull_request: null },
        comment: { body: '@netlify build', html_url: 'https://github.com/o/r/issues/5#c' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['is-dry-run'], 'true');
  });

  it('uses workflow_dispatch model input', async () => {
    const context = {
      eventName: 'workflow_dispatch',
      payload: {
        inputs: { trigger_text: 'build something', model: 'gemini' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['agent'], 'gemini');
    assert.equal(core.outputs['model'], 'gemini');
  });

  it('uses workflow_dispatch agent input', async () => {
    const context = {
      eventName: 'workflow_dispatch',
      payload: {
        inputs: { trigger_text: 'build something', agent: 'claude' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['agent'], 'claude');
    assert.equal(core.outputs['model'], 'claude');
  });

  it('defaults agent to DEFAULT_AGENT env', async () => {
    process.env.DEFAULT_AGENT = 'gemini';
    process.env.DEFAULT_MODEL = 'claude';
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 1, pull_request: null },
        comment: { body: '@netlify build a page', html_url: 'https://github.com/o/r/issues/1#c' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['agent'], 'gemini');
    assert.equal(core.outputs['model'], 'gemini');
  });

  it('defaults agent to legacy DEFAULT_MODEL env', async () => {
    process.env.DEFAULT_MODEL = 'claude';
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 1, pull_request: null },
        comment: { body: '@netlify build a page', html_url: 'https://github.com/o/r/issues/1#c' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs['agent'], 'claude');
    assert.equal(core.outputs['model'], 'claude');
  });

  it('appends source URL', async () => {
    const context = {
      eventName: 'issue_comment',
      payload: {
        issue: { number: 1, pull_request: null },
        comment: { body: '@netlify build', html_url: 'https://github.com/o/r/issues/1#issuecomment-123' },
      },
      repo: { owner: 'o', repo: 'r' },
    };
    await getContext({ github: mockGithub(), context, core });
    assert.ok(core.outputs['trigger-text'].includes('◌ https://github.com/o/r/issues/1#issuecomment-123'));
  });

  describe('effort', () => {
    beforeEach(() => {
      delete process.env.DEFAULT_EFFORT;
    });

    function commentContext(body) {
      return {
        eventName: 'issue_comment',
        payload: {
          issue: { number: 5 },
          comment: { body, html_url: 'https://github.com/o/r/issues/5#c1' },
        },
        repo: { owner: 'o', repo: 'r' },
      };
    }

    it('outputs the effort named after the agent', async () => {
      await getContext({ github: mockGithub(), context: commentContext('@netlify claude high Fix it'), core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs.effort, 'high');
    });

    it('outputs empty effort (Auto) by default', async () => {
      await getContext({ github: mockGithub(), context: commentContext('@netlify claude Fix it'), core });
      assert.equal(core.outputs.effort, '');
    });

    it('applies default-effort when the mention names none', async () => {
      process.env.DEFAULT_EFFORT = 'medium';
      await getContext({ github: mockGithub(), context: commentContext('@netlify claude Fix it'), core });
      assert.equal(core.outputs.effort, 'medium');
    });

    it('falls back to Auto for an unsupported default-effort', async () => {
      process.env.DEFAULT_EFFORT = 'extreme';
      await getContext({ github: mockGithub(), context: commentContext('@netlify claude Fix it'), core });
      assert.equal(core.outputs.effort, '');
    });

    it('uses the workflow_dispatch effort input', async () => {
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: 'Fix it', agent: 'claude', effort: 'high' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.effort, 'high');
    });

    it('drops an effort the agent does not support, with a warning', async () => {
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: 'Fix it', agent: 'claude', effort: 'xhigh' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.effort, '');
      assert.match(core.outputs['config-warnings'], /xhigh/);
    });

    it('treats workflow_dispatch effort auto as no override', async () => {
      process.env.DEFAULT_EFFORT = 'low';
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: 'Fix it', effort: 'auto' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.effort, 'low');
    });

    it('selects agent and effort from an issue title and strips them', async () => {
      const context = {
        eventName: 'issues',
        payload: {
          issue: {
            number: 9,
            title: '@netlify claude high Build a page',
            body: 'Details about the page',
            html_url: 'https://github.com/o/r/issues/9',
          },
        },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs.effort, 'high');
      assert.ok(
        core.outputs['trigger-text'].startsWith('Build a page'),
        `Expected clean title but got: ${core.outputs['trigger-text'].split('\n')[0]}`
      );
    });
  });

  describe('model', () => {
    beforeEach(() => {
      delete process.env.DEFAULT_EFFORT;
      delete process.env.DEFAULT_MODEL_ID;
    });

    function commentContext(body) {
      return {
        eventName: 'issue_comment',
        payload: {
          issue: { number: 5 },
          comment: { body, html_url: 'https://github.com/o/r/issues/5#c1' },
        },
        repo: { owner: 'o', repo: 'r' },
      };
    }

    it('outputs agent, model ID, label, and effort from a model mention', async () => {
      await getContext({ github: mockGithub(), context: commentContext('@netlify fable high Fix it'), core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs.model, 'claude');
      assert.equal(core.outputs['model-id'], 'claude-fable-5');
      assert.equal(core.outputs['model-label'], 'Fable 5');
      assert.equal(core.outputs.effort, 'high');
      assert.equal(core.outputs['config-warnings'], '');
    });

    it('outputs empty model ID (Auto) by default', async () => {
      await getContext({ github: mockGithub(), context: commentContext('@netlify claude Fix it'), core });
      assert.equal(core.outputs['model-id'], '');
    });

    it('applies default-model-id', async () => {
      process.env.DEFAULT_MODEL_ID = 'fable';
      await getContext({ github: mockGithub(), context: commentContext('@netlify Fix it'), core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs['model-id'], 'claude-fable-5');
    });

    it('uses the workflow_dispatch model_id and lets it pick the agent', async () => {
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: 'Fix it', agent: 'codex', model_id: 'claude-sonnet-5', effort: 'low' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs['model-id'], 'claude-sonnet-5');
      assert.equal(core.outputs.effort, 'low');
      assert.equal(core.outputs['config-warnings'], '');
    });

    it('selects a model from an issue title and strips it', async () => {
      const context = {
        eventName: 'issues',
        payload: {
          issue: {
            number: 10,
            title: '@netlify-fable high Build a page',
            body: 'Details',
            html_url: 'https://github.com/o/r/issues/10',
          },
        },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs['model-id'], 'claude-fable-5');
      assert.ok(core.outputs['trigger-text'].startsWith('Build a page'), core.outputs['trigger-text']);
    });
  });

  describe('opencode and wire efforts', () => {
    beforeEach(() => {
      delete process.env.DEFAULT_EFFORT;
      delete process.env.DEFAULT_MODEL_ID;
    });

    function commentContext(body) {
      return {
        eventName: 'issue_comment',
        payload: {
          issue: { number: 5 },
          comment: { body, html_url: 'https://github.com/o/r/issues/5#c1' },
        },
        repo: { owner: 'o', repo: 'r' },
      };
    }

    it('outputs the wire effort and the displayed label separately', async () => {
      await getContext({ github: mockGithub(), context: commentContext('@netlify glm max Refactor'), core });
      assert.equal(core.outputs.agent, 'opencode');
      assert.equal(core.outputs['model-id'], 'z-ai/glm-5.2');
      assert.equal(core.outputs.effort, 'xhigh');
      assert.equal(core.outputs['effort-label'], 'max');
    });

    it('parses CRLF comment bodies from the GitHub web UI', async () => {
      await getContext({ github: mockGithub(), context: commentContext('@netlify fable high\r\nFix the header\r\n'), core });
      assert.equal(core.outputs.agent, 'claude');
      assert.equal(core.outputs['model-id'], 'claude-fable-5');
      assert.equal(core.outputs.effort, 'high');
    });

    it('accepts an opencode dispatch with a tilde model ID', async () => {
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: 'Fix it', agent: 'codex', model_id: '~deepseek/deepseek-v4-flash-latest', effort: 'max' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.agent, 'opencode');
      assert.equal(core.outputs['model-id'], '~deepseek/deepseek-v4-flash-latest');
      assert.equal(core.outputs.effort, 'max');
      assert.equal(core.outputs['config-warnings'], '');
    });

    it('keeps the dispatch agent for an uncataloged model_id', async () => {
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: 'Fix it', agent: 'opencode', model_id: 'moonshotai/kimi-k4' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs.agent, 'opencode');
      assert.equal(core.outputs['model-id'], 'moonshotai/kimi-k4');
      assert.match(core.outputs['config-warnings'], /not in the action's catalog/);
    });

    it('lets a mention model win over dispatch inputs left at their defaults', async () => {
      const context = {
        eventName: 'workflow_dispatch',
        payload: { inputs: { trigger_text: '@netlify kimi low Fix it', agent: 'codex', model_id: 'auto', effort: 'auto' } },
        repo: { owner: 'o', repo: 'r' },
      };
      await getContext({ github: mockGithub(), context, core });
      assert.equal(core.outputs['model-id'], 'moonshotai/kimi-k3');
      assert.equal(core.outputs.effort, 'low');
    });
  });

  describe('scope block', () => {
    function commentContext(body) {
      return {
        eventName: 'issue_comment',
        payload: { issue: { number: 5 }, comment: { body, html_url: 'https://github.com/o/r/issues/5#c1' } },
        repo: { owner: 'o', repo: 'r' },
      };
    }

    it('outputs the default block, a custom block, or none', async () => {
      delete process.env.SCOPE_INSTRUCTIONS;
      await getContext({ github: mockGithub(), context: commentContext('@netlify fix it'), core });
      assert.match(core.outputs['scope-block'], /Scope guidance from this repository's workflow:\nOnly modify files needed for this task\./);
      process.env.SCOPE_INSTRUCTIONS = 'none';
      await getContext({ github: mockGithub(), context: commentContext('@netlify fix it'), core });
      assert.equal(core.outputs['scope-block'], '');
      process.env.SCOPE_INSTRUCTIONS = 'Stay in docs/.';
      await getContext({ github: mockGithub(), context: commentContext('@netlify fix it'), core });
      assert.match(core.outputs['scope-block'], /\nStay in docs\/\.$/);
      delete process.env.SCOPE_INSTRUCTIONS;
    });
  });
});

describe('getContext recover_thread dispatch', () => {
  it('targets an issue thread and sets command=recover', async () => {
    const core = mockCore();
    const github = { rest: { pulls: { get: async () => { const e = new Error('Not Found'); e.status = 404; throw e; } } } };
    const context = { eventName: 'workflow_dispatch', payload: { inputs: { recover_thread: '53', actor: 'recovery' } }, repo: { owner: 'o', repo: 'r' } };
    await getContext({ github, context, core });
    assert.equal(core.outputs['issue-number'], 53);
    assert.equal(core.outputs['is-pr'], 'false');
    assert.equal(core.outputs.command, 'recover');
  });

  it('targets a PR thread with its branches', async () => {
    const core = mockCore();
    const github = { rest: { pulls: { get: async () => ({ data: { head: { ref: 'agent-branch', sha: 'abc' }, base: { ref: 'main' } } }) } } };
    const context = { eventName: 'workflow_dispatch', payload: { inputs: { recover_thread: '56', actor: 'recovery' } }, repo: { owner: 'o', repo: 'r' } };
    await getContext({ github, context, core });
    assert.deepEqual([core.outputs['issue-number'], core.outputs['is-pr'], core.outputs['head-ref'], core.outputs.command], [56, 'true', 'agent-branch', 'recover']);
  });

  it('ignores a non-numeric recover_thread', async () => {
    const core = mockCore();
    const context = { eventName: 'workflow_dispatch', payload: { inputs: { recover_thread: '53; rm', trigger_text: 'hi' } }, repo: { owner: 'o', repo: 'r' } };
    await getContext({ github: mockGithub(), context, core });
    assert.equal(core.outputs.command, 'run');
  });
});

describe('getContext @netlify stop', () => {
  beforeEach(() => { process.env.DEFAULT_MODEL = 'codex'; process.env.DRY_RUN = 'false'; });
  const repo = { owner: 'o', repo: 'r' };
  /** @param {any} context */
  const command = async (context) => { const core = mockCore(); await getContext({ github: mockGithub(), context, core }); return core.outputs.command; };

  const cases = [
    { name: 'exact issue comment', eventName: 'issue_comment', payload: { issue: { number: 5 }, comment: { body: '@netlify stop' } }, expected: 'stop' },
    { name: 'case and whitespace', eventName: 'issue_comment', payload: { issue: { number: 5 }, comment: { body: '  @Netlify   STOP \n' } }, expected: 'stop' },
    { name: 'review comment', eventName: 'pull_request_review_comment', payload: { pull_request: { number: 6, head: { ref: 'h', sha: 's' }, base: { ref: 'main' } }, comment: { body: '@netlify stop' } }, expected: 'stop' },
    { name: 'stop as a task stays a run', eventName: 'issue_comment', payload: { issue: { number: 5 }, comment: { body: '@netlify stop the cron job from firing twice' } }, expected: 'run' },
    { name: 'stop with a selector stays a run', eventName: 'issue_comment', payload: { issue: { number: 5 }, comment: { body: '@netlify claude stop' } }, expected: 'run' },
    { name: 'issue body', eventName: 'issues', payload: { issue: { number: 5, title: 'Something', body: '@netlify stop' } }, expected: 'stop-misplaced' },
    { name: 'issue title', eventName: 'issues', payload: { issue: { number: 5, title: '@netlify stop', body: '' } }, expected: 'stop-misplaced' },
    { name: 'review body', eventName: 'pull_request_review', payload: { pull_request: { number: 6, head: { ref: 'h', sha: 's' }, base: { ref: 'main' } }, review: { body: '@netlify stop' } }, expected: 'stop-misplaced' },
    { name: 'dispatch', eventName: 'workflow_dispatch', payload: { inputs: { trigger_text: '@netlify stop' } }, expected: 'stop-misplaced' },
  ];
  for (const testCase of cases) {
    it(`${testCase.name} -> ${testCase.expected}`, async () => {
      assert.equal(await command({ eventName: testCase.eventName, payload: testCase.payload, repo }), testCase.expected, JSON.stringify(testCase));
    });
  }
});

describe('getContext runner-mode', () => {
  beforeEach(() => { process.env.DEFAULT_MODEL = 'codex'; process.env.DRY_RUN = 'false'; });
  const repo = { owner: 'o', repo: 'r' };
  const mode = async (/** @type {any} */ context) => { const core = mockCore(); await getContext({ github: mockGithub(), context, core }); return core.outputs['runner-mode']; };
  it('reads ask mode from the mention', async () => {
    assert.equal(await mode({ eventName: 'issue_comment', payload: { issue: { number: 5 }, comment: { body: '@netlify-ask why?' } }, repo }), 'ask');
    assert.equal(await mode({ eventName: 'issue_comment', payload: { issue: { number: 5 }, comment: { body: '@netlify fix it' } }, repo }), 'normal');
  });
  it('lets the dispatch runner_mode input win', async () => {
    assert.equal(await mode({ eventName: 'workflow_dispatch', payload: { inputs: { trigger_text: 'why?', runner_mode: 'ask' } }, repo }), 'ask');
    assert.equal(await mode({ eventName: 'workflow_dispatch', payload: { inputs: { trigger_text: '@netlify-ask why?', runner_mode: 'normal' } }, repo }), 'normal');
    assert.equal(await mode({ eventName: 'workflow_dispatch', payload: { inputs: { trigger_text: '@netlify-ask why?', runner_mode: 'bogus' } }, repo }), 'ask');
  });
});
