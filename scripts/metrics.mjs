// Best effort only. This also runs on imported records, so repeated application
// must be stable. Keep these rules identical across the two distributable projects.
const mask = '[redacted]';
const credentialPatterns = [
  [/(\b(?:Bearer|Basic)[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1'+mask],
  [/((?:api[_-]?key|(?:access|auth|refresh|id)[_-]?token|secret|password)["']?[ \t]*[:=][ \t]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|[^\s,;&"'}]+)/gi,
    (_,key,value)=>key+(value[0]==='"' || value[0]==="'" ? value[0]+mask+value[0] : mask)],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, mask],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, mask],
  [/(\bhttps?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,'$1'+mask+'@'],
];

function withoutKeyBlocks(input) {
  if (!input.includes('-----BEGIN ')) return input;
  const start=/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g;
  let result='', offset=0, match;
  while ((match=start.exec(input))) {
    result+=input.slice(offset,match.index)+mask;
    const end='-----END '+match[1]+'-----';
    const boundary=input.indexOf(end,start.lastIndex);
    if(boundary<0) return result;
    offset=start.lastIndex=boundary+end.length;
  }
  return result+input.slice(offset);
}

export function redact(text) {
  return credentialPatterns.reduce((value,[pattern,replacement])=>value.replace(pattern,replacement),withoutKeyBlocks(text));
}

// Keep this allowlist shared by the journal writer and reader.
export function resultMetrics(data) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const usage = {};
  const aliases = {
    inputTokens: ['input_tokens', 'inputTokenCount', 'promptTokenCount'],
    outputTokens: ['output_tokens', 'outputTokenCount', 'candidatesTokenCount'],
    reasoningTokens: ['reasoning_output_tokens', 'thoughtsTokenCount'],
    cacheReadTokens: ['cached_input_tokens', 'cachedContentTokenCount'],
  };
  for (const key of ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens']) {
    const value = [key, ...aliases[key]].map(k => data.usage?.[k]).find(count);
    if (value !== undefined) usage[key] = value;
  }
  return {
    modelSource: ['reported','requested'].includes(data.modelSource) ? data.modelSource : null,
    durationMs: count(data.durationMs) ? data.durationMs : null,
    failureKind: ['timeout','idle-timeout','interrupted','launch','limit','auth','balance','network','model','config'].includes(data.failureKind)
      ? data.failureKind : null,
    permissionMode: ['read-only','workspace-write','yolo', 'build', 'edit', 'plan', 'guarded', 'full-access', 'auto', 'accept-edits'].includes(data.permissionMode)
      ? data.permissionMode : null,
    usage: Object.keys(usage).length ? usage : null,
  };
}
