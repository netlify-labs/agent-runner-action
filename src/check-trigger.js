// Determine whether the current GitHub event should activate the agent.
// Sets output: should-run (true/false)

/** @typedef {import('./types').ActionParams} ActionParams */

const utils = require('./utils');

/**
 * @param {ActionParams} params
 * @returns {Promise<void>}
 */
module.exports = async function checkTrigger({ github, context, core }) {
  const event = context.eventName;
  // `pull_request` replaces `pull_request_target`, which GitHub blocks by
  // default in public repos since 2026-12-02. Both are still accepted so
  // workflows that haven't switched (private repos, or repos with an event
  // policy that allows it) keep working.
  const isPrEvent = event === 'pull_request' || event === 'pull_request_target';
  let shouldRun = false;
  let triggerBody = '';

  /**
   * @param {string} username
   * @returns {Promise<boolean>}
   */
  async function hasWritePermission(username) {
    if (!username) return false;
    try {
      const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
        owner: context.repo.owner,
        repo: context.repo.repo,
        username,
      });
      return ['write', 'maintain', 'admin'].includes(data.permission);
    } catch (error) {
      console.log(`Permission check failed for ${username}: ${/** @type {Error} */ (error).message}`);
      return false;
    }
  }

  // Determine the text to scan for @netlify
  if (event === 'workflow_dispatch') {
    shouldRun = true;
  } else if (isPrEvent) {
    const payload = /** @type {Record<string, unknown>} */ (context.payload || {});
    if (payload.action === 'synchronize') {
      console.log(`Skipping ${event} synchronize; use an explicit @netlify comment for follow-up runs`);
      triggerBody = '';
    } else {
      triggerBody = (context.payload.pull_request || {}).body || '';
    }
  } else if (event === 'issue_comment') {
    triggerBody = (context.payload.comment || {}).body || '';
  } else if (event === 'pull_request_review_comment') {
    triggerBody = (context.payload.comment || {}).body || '';
  } else if (event === 'pull_request_review') {
    triggerBody = (context.payload.review || {}).body || '';
  } else if (event === 'issues') {
    const title = (context.payload.issue || {}).title || '';
    const body = (context.payload.issue || {}).body || '';
    triggerBody = `${title}\n${body}`;
  }

  if (!shouldRun) {
    shouldRun = utils.matchesTrigger(triggerBody);
  }

  // A recover_thread dispatch (sent by the recovery cron with GITHUB_TOKEN)
  // starts no new agent work; it only finishes or stops an existing run. It
  // is exempt from the bot-sender and allowed-users checks below.
  const isRecoverDispatch = event === 'workflow_dispatch'
    && String(((context.payload.inputs || {}).recover_thread) || '').trim() !== '';

  // Bot-loop prevention
  const sender = (context.payload.sender || {}).login || '';
  const botAccounts = ['github-actions[bot]', 'netlify-coding[bot]', 'netlify[bot]'];
  if (botAccounts.includes(sender) && !isRecoverDispatch) {
    console.log(`Skipping bot sender: ${sender}`);
    shouldRun = false;
  }

  // Permission / author-association check
  if (shouldRun && event !== 'workflow_dispatch') {
    const validAssociations = ['COLLABORATOR', 'MEMBER', 'OWNER'];
    /** @type {string} */
    let association = '';
    let isFork = false;

    if (isPrEvent) {
      association = (context.payload.pull_request || {}).author_association || '';
      const headRepoName = context.payload.pull_request?.head?.repo?.full_name || '';
      const baseRepoName = context.payload.repository?.full_name || '';
      isFork = headRepoName !== baseRepoName;
    } else if (event === 'issue_comment' || event === 'pull_request_review_comment') {
      association = (context.payload.comment || {}).author_association || '';
    } else if (event === 'pull_request_review') {
      association = (context.payload.review || {}).author_association || '';
    } else if (event === 'issues') {
      association = (context.payload.issue || {}).author_association || '';
    }

    const isOwner = sender === context.repo.owner;
    const hasAssociation = validAssociations.includes(association);
    const hasWriteAccess = !isOwner && !hasAssociation
      ? await hasWritePermission(sender)
      : false;

    if (event === 'pull_request' && isFork) {
      // GitHub gives `pull_request` runs from forks no secrets and a read-only
      // token, so the agent can't start here, whoever opened the PR.
      // Comment events run in the base repo's context and still work.
      console.log('Fork PR opened under pull_request: secrets are unavailable to fork runs, skipping. Comment "@netlify <request>" on the PR to start a run.');
      shouldRun = false;
    } else if (isPrEvent) {
      if (isFork && !hasAssociation && !hasWriteAccess) {
        console.log(`Fork PR from ${sender} without valid association (${association}), skipping`);
        shouldRun = false;
      }
    } else if (!isOwner && !hasAssociation && !hasWriteAccess) {
      console.log(`User ${sender} lacks permission (association: ${association}), skipping`);
      shouldRun = false;
    }
  }

  // ALLOWED_USERS check for workflow_dispatch
  if (shouldRun && event === 'workflow_dispatch' && !isRecoverDispatch) {
    const allowedUsersInput = process.env.ALLOWED_USERS || '';
    if (allowedUsersInput.trim()) {
      const allowedUsers = allowedUsersInput.split(',').map(/** @param {string} u */ u => u.trim()).filter(Boolean);
      const actor = (context.payload.inputs || {}).actor || context.actor;
      if (allowedUsers.length > 0 && !allowedUsers.includes(actor)) {
        if (!(await hasWritePermission(actor))) {
          console.log(`User ${actor} not in allowed list and lacks write access`);
          shouldRun = false;
        }
      }
    }
  }

  core.setOutput('should-run', shouldRun.toString());
  console.log(`Trigger check result: ${shouldRun} (event: ${event}, sender: ${sender})`);
};
