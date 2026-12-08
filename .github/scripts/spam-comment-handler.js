'use strict';

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

/**
 * Return true if the comment author is a bot or has a trusted repo association.
 */
function isTrustedAuthor(comment) {
  if (comment.user?.type === 'Bot') {
    return { trusted: true, reason: `bot account (${comment.user?.login || 'unknown'})` };
  }
  const association = comment.author_association || 'NONE';
  if (TRUSTED_ASSOCIATIONS.has(association)) {
    return { trusted: true, reason: `${comment.user?.login || 'unknown'} (${association})` };
  }
  return { trusted: false, reason: null };
}

/**
 * Strip invisible characters and common identifier obfuscation (PowerShell backticks, cmd carets).
 */
function normalizeBody(raw) {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g, '')
    .replace(/(?<=[a-zA-Z0-9-])`(?=[a-zA-Z0-9-])/g, '')
    .replace(/(?<=[a-zA-Z])\^(?=[a-zA-Z])/g, '');
}

/**
 * Inspect a comment body for malware spam indicators.
 * Returns a short reason string when detected, or null when clean.
 */
function detectMalwareSpam(rawBody) {
  if (!rawBody) {
    return null;
  }

  const body = normalizeBody(rawBody);

  // 1. Zip attachment/link malware spam
  const ZIP_URL = /https?:\/\/[^\s)\]"'<>]+\.zip\b/i;
  const ZIP_LINK_TEXT = /\[[^\]]*\.zip\b[^\]]*\]\([^)]+\)/i;
  if (
    ZIP_URL.test(rawBody) ||
    ZIP_LINK_TEXT.test(rawBody) ||
    ZIP_URL.test(body) ||
    ZIP_LINK_TEXT.test(body)
  ) {
    return 'zip attachment/link';
  }

  // 2. PowerShell remote download & execute (e.g. iex (irm ...), irm ... | iex, WebClient.DownloadString)
  const PS_EXEC = /\b(?:iex|Invoke-Expression)\b|\[scriptblock\]::Create\b|\.InvokeScript\b/i;
  const PS_FETCH_OR_OBFUSCATION =
    /\b(?:irm|Invoke-RestMethod|iwr|Invoke-WebRequest|DownloadString|DownloadData|DownloadFile|WebClient|HttpClient|Start-BitsTransfer|FromBase64String)\b|\b(?:curl|wget)\b|\[(?:char|text\.encoding|convert)\b|-join\b|-f\s*["'][^"']*["']|["'][^"']{1,20}["']\s*\+\s*["'][^"']{1,20}["']/i;
  if (PS_EXEC.test(body) && PS_FETCH_OR_OBFUSCATION.test(body)) {
    return 'PowerShell remote/obfuscated execution';
  }

  // 3. PowerShell encoded, hidden, or execution-policy-bypassed remote execution
  const PS_BIN = /\b(?:powershell|pwsh)(?:\.exe)?\b/i;
  const PS_ENCODED = /(?:^|\s)-(?:e|en|enc|enco|encod|encode|encoded|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i;
  const PS_HIDDEN = /(?:^|\s)-(?:w|win|window|windowstyle)\s+(?:hidden|1)\b/i;
  const PS_BYPASS = /(?:^|\s)-(?:ep|exec|executionpolicy)\s+bypass\b/i;
  if (
    PS_BIN.test(body) &&
    (PS_ENCODED.test(body) || PS_HIDDEN.test(body) || (PS_BYPASS.test(body) && PS_FETCH_OR_OBFUSCATION.test(body)))
  ) {
    return 'PowerShell encoded/hidden execution';
  }

  // 4. PowerShell web request with format-string obfuscation or piped/launched execution
  const PS_WEB_CMD = /\b(?:irm|Invoke-RestMethod|iwr|Invoke-WebRequest|DownloadFile|Start-BitsTransfer)\b/i;
  const FORMAT_STRING_URL = /["'][^"']*\{\d+\}[^"']*["']\s*-f\s*["']/i;
  const PIPE_OR_LAUNCH = /\|\s*(?:iex|Invoke-Expression|sh|bash|zsh|pwsh|powershell)\b|\b(?:saps|Start-Process)\b/i;
  if (PS_WEB_CMD.test(body) && (FORMAT_STRING_URL.test(body) || PIPE_OR_LAUNCH.test(body))) {
    return 'PowerShell obfuscated download/launch';
  }

  // 5. ClickFix social-engineering lure (Win+X / Win+R + PowerShell/Run/Terminal) paired with suspicious payload
  const CLICKFIX_LURE = /\bWin(?:dows)?\s*\+\s*[XR]\b/i;
  const CLICKFIX_TARGET = /\b(?:PowerShell|Terminal|Command Prompt|Run\b|paste)\b/i;
  const SUSPICIOUS_PAYLOAD =
    /\[(?:char|convert|text\.encoding|scriptblock)\b|\bFromBase64String\b|(?:^|\s)-(?:e|enc|encodedcommand)\b|\b(?:mshta|certutil|bitsadmin|rundll32|wscript|cscript)\b/i;
  if (
    CLICKFIX_LURE.test(body) &&
    CLICKFIX_TARGET.test(body) &&
    (FORMAT_STRING_URL.test(body) || SUSPICIOUS_PAYLOAD.test(body))
  ) {
    return 'ClickFix social-engineering command';
  }

  // 6. Unix/macOS pipe-to-shell (curl/wget/base64 | bash/sh)
  const PIPE_TO_SHELL =
    /\b(?:curl|wget)\b[^\n\r|]*\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|ksh|fish|python3?|perl|ruby|osascript)\b/i;
  const BASE64_TO_SHELL =
    /\bbase64\b[^\n\r|]*(?:-d|--decode)\b[^\n\r|]*\|\s*(?:sudo\s+)?(?:bash|sh|zsh|python3?|perl)\b/i;
  if (PIPE_TO_SHELL.test(body) || BASE64_TO_SHELL.test(body)) {
    return 'pipe-to-shell remote execution';
  }

  // 7. Windows LOLBin / cmd remote download & execute
  const MSHTA_EXEC = /\bmshta(?:\.exe)?\s+(?:["']?https?:\/\/|vbscript:|javascript:|about:)/i;
  const CERTUTIL_DL = /\bcertutil(?:\.exe)?\b[^\n\r]*-urlcache\b[^\n\r]*-f\b/i;
  const BITSADMIN_DL = /\bbitsadmin(?:\.exe)?\b[^\n\r]*\/transfer\b/i;
  const RUNDLL32_SCRIPT = /\brundll32(?:\.exe)?\b[^\n\r]*(?:javascript:|mshtml|RunHTMLApplication)/i;
  const CMD_REMOTE_DL =
    /\bcmd(?:\.exe)?\s+\/[ck]\s+[^\n\r]*(?:\b(?:curl|wget)\b[^\n\r]*https?:\/\/|\b(?:mshta|certutil|bitsadmin)\b)/i;
  if (
    MSHTA_EXEC.test(body) ||
    CERTUTIL_DL.test(body) ||
    BITSADMIN_DL.test(body) ||
    RUNDLL32_SCRIPT.test(body) ||
    CMD_REMOTE_DL.test(body)
  ) {
    return 'Windows LOLBin malware execution';
  }

  return null;
}

/**
 * Minimize a comment as SPAM and delete it from the issue/PR.
 */
async function removeSpamComment({ github, core, owner, repo, comment, reason, dryRun = false }) {
  const author = comment.user?.login || 'unknown';
  const association = comment.author_association || 'NONE';

  core.warning(
    `Malware spam (${reason}) from untrusted author ${author} (${association}) ` +
    `on ${comment.html_url} — ${dryRun ? 'dry-run match' : 'treating as malware spam'}.`
  );

  if (dryRun) {
    return true;
  }

  try {
    await github.graphql(
      `mutation($id: ID!) {
         minimizeComment(input: { classifier: SPAM, subjectId: $id }) {
           minimizedComment { isMinimized }
         }
       }`,
      { id: comment.node_id }
    );
    core.info(`Comment ${comment.id} minimized as SPAM.`);
  } catch (e) {
    core.warning(`Could not minimize comment ${comment.id}: ${e.message}`);
  }

  try {
    await github.rest.issues.deleteComment({ owner, repo, comment_id: comment.id });
    core.info(`Deleted comment ${comment.id} from ${author}.`);
    return true;
  } catch (e) {
    core.error(`Failed to delete comment ${comment.id}: ${e.message}`);
    return false;
  }
}

/**
 * Scan existing repository issue/PR comments and remove any matching malware spam.
 */
async function sweepRepoComments({ github, context, core, sinceDays = 0, dryRun = false }) {
  const { owner, repo } = context.repo;
  const params = {
    owner,
    repo,
    sort: 'created',
    direction: 'desc',
    per_page: 100,
  };

  if (sinceDays > 0) {
    const cutoff = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
    params.since = cutoff.toISOString();
    core.info(`Scanning comments updated/created since ${params.since} (dryRun=${dryRun}).`);
  } else {
    core.info(`Scanning all repository issue comments (dryRun=${dryRun}).`);
  }

  let scanned = 0;
  let skippedTrusted = 0;
  let matched = 0;
  let deleted = 0;
  let failed = 0;

  for await (const response of github.paginate.iterator(github.rest.issues.listCommentsForRepo, params)) {
    for (const comment of response.data) {
      scanned += 1;
      const trust = isTrustedAuthor(comment);
      if (trust.trusted) {
        skippedTrusted += 1;
        continue;
      }

      const reason = detectMalwareSpam(comment.body || '');
      if (!reason) {
        continue;
      }

      matched += 1;
      const ok = await removeSpamComment({ github, core, owner, repo, comment, reason, dryRun });
      if (ok) {
        deleted += 1;
      } else {
        failed += 1;
      }
    }
  }

  core.info(
    `Sweep complete: scanned=${scanned}, skipped_trusted=${skippedTrusted}, ` +
    `matched=${matched}, ${dryRun ? 'would_remove' : 'removed'}=${deleted}, failed=${failed}.`
  );

  if (failed > 0) {
    core.setFailed(`Failed to delete ${failed} spam comment(s).`);
  }
}

module.exports = {
  isTrustedAuthor,
  normalizeBody,
  detectMalwareSpam,
  removeSpamComment,
  sweepRepoComments,
};
