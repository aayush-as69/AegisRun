export function timeAgo(value) {
  if (!value) return "—";
  const date = new Date(value);
  const diff = Date.now() - date.getTime();
  if (Number.isNaN(diff)) return "—";
  const seconds = Math.max(1, Math.round(diff / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  return `${minutes}m ${Math.round((ms % 60000) / 1000)}s`;
}

export function formatDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatNumber(value) {
  if (value === null || value === undefined) return "—";
  return new Intl.NumberFormat().format(value);
}

export function percent(value, digits = 0) {
  if (value === null || value === undefined) return "—";
  return `${(Number(value) * 100).toFixed(digits)}%`;
}

export function statusTone(status) {
  switch (status) {
    case "COMPLETED":
      return "tone-green";
    case "FAILED":
      return "tone-red";
    case "BUDGET_EXCEEDED":
      return "tone-red";
    case "CANCELLED":
    case "PAUSED":
      return "tone-amber";
    case "WAITING_FOR_APPROVAL":
      return "tone-amber";
    case "RETRYING":
    case "DIAGNOSING":
    case "RECOVERING":
      return "tone-violet";
    case "QUEUED":
    case "PLANNING":
    case "VALIDATING_PLAN":
    case "RUNNING":
    case "VERIFYING":
    case "CHECKPOINTING":
    case "RESUMING":
      return "tone-blue";
    default:
      return "";
  }
}

export function riskTone(risk) {
  switch (risk) {
    case "LOW":
      return "tone-green";
    case "MEDIUM":
      return "tone-blue";
    case "HIGH":
      return "tone-amber";
    case "CRITICAL":
      return "tone-red";
    default:
      return "";
  }
}

export function truncateMiddle(text, max = 60) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  return `${value.slice(0, max - 20)}…${value.slice(-14)}`;
}
