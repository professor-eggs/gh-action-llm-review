// Stable hidden marker embedded in the bot's own PR comment. It records the
// HEAD sha that was reviewed and the round number, so a later run can recover
// the last-reviewed commit + round and diff only what changed since then.
//   <!-- ai-review: sha=<HEAD_SHA> round=<N> -->
const MARKER_REGEX = /<!--\s*ai-review:\s*sha=([0-9a-fA-F]+)\s+round=(\d+)\s*-->/;
const MARKER_REGEX_GLOBAL = new RegExp(MARKER_REGEX.source, 'g');

// Comments posted via the workflow's GITHUB_TOKEN always appear authored by
// this bot identity. Trusting only this login prevents any other commenter
// from forging a marker to redirect the incremental diff base or inject a
// fake "prior review" into the next round's prompt.
const BOT_LOGIN = 'github-actions[bot]';

const DEFAULT_MODEL = 'deepseek/deepseek-v4-pro:floor';

// Parse the RFC 5988 Link header and return the URL for rel="next", or null.
function nextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

async function run() {
  const token = process.env.GITHUB_TOKEN;
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
  const prNumber = process.env.PR_NUMBER;
  const model = process.env.OPENROUTER_MODEL || DEFAULT_MODEL;

  if (!token) {
    console.error('Missing GITHUB_TOKEN.');
    process.exit(1);
  }
  if (!openRouterKey) {
    console.error('Missing OPENROUTER_API_KEY secret.');
    process.exit(1);
  }
  if (!prNumber) {
    console.error('Missing PR_NUMBER.');
    process.exit(1);
  }

  const ghJson = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
  const ghDiff = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.v3.diff' };

  // Determine the current HEAD sha. The workflow supplies it via HEAD_SHA
  // (github.event.pull_request.head.sha); if absent, fetch it defensively.
  let headSha = process.env.HEAD_SHA;
  if (!headSha) {
    try {
      const prResp = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
        { headers: ghJson }
      );
      if (prResp.ok) {
        const prJson = await prResp.json();
        headSha = prJson && prJson.head && prJson.head.sha;
      }
    } catch (err) {
      console.error('Could not fetch PR head sha:', err);
    }
  }
  if (!headSha) {
    console.error('Unable to determine HEAD SHA (HEAD_SHA env missing and PR lookup failed/returned none). Exiting without posting a review to avoid corrupting marker state.');
    process.exit(1);
  }
  console.log(`HEAD sha: ${headSha}`);
  console.log(`Model: ${model}`);

  // STEP A — Recover the prior marker from the bot's most recent marked comment.
  // Only comments authored by BOT_LOGIN are trusted — any other commenter's
  // marker is ignored, so a forged marker can't redirect the diff base or
  // inject a fake "prior review" into the incremental prompt. Degrade
  // gracefully to the no-marker state on failure.
  let priorSha = null;
  let lastSeenRound = 0;
  let priorReviewBody = '';
  try {
    let url = `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`;
    const comments = [];
    while (url) {
      const resp = await fetch(url, { headers: ghJson });
      if (!resp.ok) {
        console.error(`Failed to list comments: ${resp.status} ${await resp.text()}`);
        break;
      }
      const page = await resp.json();
      if (Array.isArray(page)) comments.push(...page);
      url = nextLink(resp.headers.get('link'));
    }
    // Comments come back oldest-first; select the LAST (most recent) match
    // authored by the bot identity.
    for (const comment of comments) {
      const body = comment && comment.body;
      if (!body) continue;
      if (!comment.user || comment.user.login !== BOT_LOGIN) continue;
      const match = body.match(MARKER_REGEX);
      if (match) {
        priorSha = match[1];
        lastSeenRound = parseInt(match[2], 10) || 0;
        priorReviewBody = body.replace(MARKER_REGEX_GLOBAL, '').trim();
      }
    }
  } catch (err) {
    console.error('Error recovering prior marker (degrading to full review):', err);
    priorSha = null;
    lastSeenRound = 0;
    priorReviewBody = '';
  }
  console.log(`Prior marker: sha=${priorSha || '(none)'} lastSeenRound=${lastSeenRound}`);

  // STEP B — Compute round + decide incremental vs full.
  const newRound = lastSeenRound + 1;
  let isIncremental = false;
  if (priorSha && headSha) {
    try {
      const cmpResp = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/compare/${priorSha}...${headSha}`,
        { headers: ghJson }
      );
      if (cmpResp.ok) {
        const cmp = await cmpResp.json();
        // Incremental only when the prior sha is still an ancestor of HEAD.
        // A spoofed/unknown sha, diverged/behind/identical, or any error → full.
        isIncremental = cmp.status === 'ahead' && cmp.ahead_by > 0;
      } else {
        console.error(`Compare failed (falling back to full): ${cmpResp.status}`);
      }
    } catch (err) {
      console.error('Compare threw (falling back to full):', err);
      isIncremental = false;
    }
  }
  console.log(`Round ${newRound} — ${isIncremental ? 'incremental' : 'full'} review.`);

  // STEP C — Fetch the right diff.
  let diffData;
  if (isIncremental) {
    // Only the incremental unified diff since the last-reviewed commit.
    const cmpDiffResp = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/compare/${priorSha}...${headSha}`,
      { headers: ghDiff }
    );
    if (!cmpDiffResp.ok) {
      console.error(`Failed to fetch incremental diff: ${cmpDiffResp.status} ${await cmpDiffResp.text()}`);
      process.exit(1);
    }
    diffData = await cmpDiffResp.text();
  } else {
    // Full PR diff (existing behavior / fallback).
    const diffResponse = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
      { headers: ghDiff }
    );
    if (!diffResponse.ok) {
      console.error(`Failed to fetch diff: ${diffResponse.status} ${await diffResponse.text()}`);
      process.exit(1);
    }
    diffData = await diffResponse.text();
  }

  if (!diffData || diffData.length < 10) {
    console.log('Diff too small or empty. Skipping review.');
    return;
  }

  // Send the WHOLE diff — planning docs included — so the model can judge
  // planned-vs-delivered. High cap is only a guard against a pathological mega-PR.
  const MAX_CHARS = 1_000_000;
  const payload =
    diffData.length > MAX_CHARS
      ? diffData.slice(0, MAX_CHARS) + '\n\n[diff truncated at 1,000,000 chars]'
      : diffData;

  // STEP D — Dual prompt paths.
  const fullSystemPrompt = `You are an elite Senior Software Engineer performing a code review.
Review the following git diff. Focus strictly on logical bugs, performance bottlenecks, security flaws, edge cases, or architectural issues.
Do not nitpick formatting, style, or missing syntax comments. Keep it constructive, concise, and professional.`;

  const incrementalSystemPrompt = `You are an elite Senior Software Engineer performing an INCREMENTAL code review.
You are given your PREVIOUS review of this PR followed by only the NEW diff since that review.
First, explicitly note which of your prior findings now appear ADDRESSED versus which are STILL OPEN. Then flag any NEW issues introduced in the incremental diff.
Focus strictly on logical bugs, performance bottlenecks, security flaws, edge cases, or architectural issues.
Do not nitpick formatting, style, or missing syntax comments. Keep it constructive, concise, and professional.`;

  const systemPrompt = isIncremental ? incrementalSystemPrompt : fullSystemPrompt;
  const userContent = isIncremental
    ? `Here is your previous review of this PR:\n\n${priorReviewBody}\n\nHere is the new diff since that review:\n\n\`\`\`diff\n${payload}\n\`\`\``
    : `Please review this PR diff:\n\n\`\`\`diff\n${payload}\n\`\`\``;

  console.log('Sending diff to OpenRouter...');
  const openRouterResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${openRouterKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': `https://github.com/${owner}/${repo}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      temperature: 0.2,
    }),
  });

  const aiData = await openRouterResponse.json();

  if (!aiData.choices || aiData.choices.length === 0) {
    console.error('Invalid response from OpenRouter:', JSON.stringify(aiData));
    process.exit(1);
  }

  const reviewMessage = aiData.choices[0].message.content;

  // STEP E — Post a NEW comment carrying the new marker. Never edit prior
  // comments, so the review history stays visible on the PR timeline.
  const header = `### 🤖 AI Code Review Summary — Round ${newRound}${isIncremental ? ' (incremental)' : ''}`;
  const marker = `<!-- ai-review: sha=${headSha} round=${newRound} -->`;
  const commentBody = `${header}\n\n${reviewMessage}\n\n${marker}`;

  console.log('Posting comment back to GitHub PR...');
  const postResp = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
      },
      body: JSON.stringify({ body: commentBody }),
    }
  );
  if (!postResp.ok) {
    console.error(`Failed to post comment: ${postResp.status} ${await postResp.text()}`);
    process.exit(1);
  }
  console.log('Review posted successfully.');
}

run().catch((err) => {
  console.error('Review system encountered an error:', err);
  process.exit(1);
});
